import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LEDGER_SCHEMA_VERSION,
  type Ledger,
  LedgerSchemaError,
  MAX_UNDELIVERED_RESULT_CHARS,
  openLedger,
  type PlanInput,
  PreReleaseLedgerError,
  UNDELIVERED_FLAG_MIN_LIFE_MS,
} from "../src/ledger.js";
import { argumentHash, newOperationId } from "../src/operation-id.js";
import { transition } from "../src/state-machine.js";
import {
  type Classification,
  type OperationState,
  RetrySafeError,
  type TransitionEvent,
} from "../src/types.js";

const classification: Classification = {
  mutating: true,
  effectClass: "irreversible",
  policy: "fail_closed",
  carrier: "none",
  source: "default",
  trustLevel: "UNKNOWN",
};

let dir: string;
let dbPath: string;
const open: Ledger[] = [];

function ledger(path = dbPath): Ledger {
  const l = openLedger(path);
  open.push(l);
  return l;
}

function planInput(overrides: Partial<PlanInput> = {}): PlanInput {
  return {
    operationId: newOperationId(),
    serverId: "srv",
    toolName: "charge",
    argumentHash: argumentHash({ amount: 100 }),
    classification,
    checkDeadline: null,
    ...overrides,
  };
}

/** Moves an operation through the machine using real transition events. */
function step(
  l: Ledger,
  operationId: string,
  to: OperationState,
  extra: { outcome?: "confirmed" | "not_executed" | "unresolved"; reason?: string } = {},
  patch?: Parameters<Ledger["apply"]>[1],
) {
  const record = l.get(operationId);
  if (!record) throw new Error("missing");
  const event = transition({
    operationId,
    from: record.state,
    fromOutcome: record.outcome,
    to,
    ...(extra.outcome ? { outcome: extra.outcome } : {}),
    attempt: record.attempt,
    reason: extra.reason ?? `to ${to}`,
  });
  return l.apply(event, patch);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "retrysafe-ledger-"));
  dbPath = join(dir, "ledger.db");
});

afterEach(() => {
  for (const l of open.splice(0)) {
    try {
      l.close();
    } catch {
      // already closed by the test
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("ledger setup", () => {
  it("uses WAL, synchronous=FULL and stores a schema version", async () => {
    const l = ledger();
    l.plan(planInput());
    const Database = (await import("better-sqlite3")).default;
    const raw = new Database(dbPath, { readonly: true });
    expect(raw.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(raw.pragma("user_version", { simple: true })).toBe(LEDGER_SCHEMA_VERSION);
    const tables = raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => (r as { name: string }).name);
    for (const t of ["operations", "attempts", "receipts", "reconciliations", "transitions"]) {
      expect(tables).toContain(t);
    }
    raw.close();
  });

  it("turns on full fsync for macOS and reads every durability setting back", () => {
    expect(ledger().durabilitySettings()).toEqual({
      journalMode: "wal",
      synchronous: 2,
      fullfsync: true,
      checkpointFullfsync: true,
    });
  });

  it("reopens an existing ledger without losing rows", () => {
    const input = planInput();
    ledger().plan(input);
    const again = ledger();
    expect(again.get(input.operationId)?.state).toBe("PLANNED");
  });

  it("refuses a ledger written by a newer schema", async () => {
    ledger().close();
    const Database = (await import("better-sqlite3")).default;
    const raw = new Database(dbPath);
    raw.pragma("user_version = 99");
    raw.close();
    expect(() => openLedger(dbPath)).toThrow(/newer RetrySafe \(format 99\)/);
  });
});

describe("ledger.plan", () => {
  it("creates a PLANNED row with a creation event", () => {
    const l = ledger();
    const input = planInput({ checkDeadline: "2026-10-12T00:00:00.000Z" });
    const { record, created } = l.plan(input);
    expect(created).toBe(true);
    expect(record).toMatchObject({
      operationId: input.operationId,
      serverId: "srv",
      toolName: "charge",
      argumentHash: input.argumentHash,
      state: "PLANNED",
      outcome: null,
      attempt: 0,
      classification,
      receipt: null,
      checkDeadline: "2026-10-12T00:00:00.000Z",
      firstSentAt: null,
      keyLifetimeEnd: null,
    });
    const events = l.events(input.operationId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ from: null, to: "PLANNED", attempt: 0 });
  });

  it("is idempotent: the same ID and hash returns the existing row with created=false", () => {
    const l = ledger();
    const input = planInput();
    const first = l.plan(input);
    step(l, input.operationId, "DISPATCHED");
    const second = l.plan(input);
    expect(second.created).toBe(false);
    expect(second.record.state).toBe("DISPATCHED");
    expect(second.record.createdAt).toBe(first.record.createdAt);
    expect(l.events(input.operationId)).toHaveLength(2);
  });

  it("throws idempotency_key_conflict when the ID exists with a different hash", () => {
    const l = ledger();
    const input = planInput();
    l.plan(input);
    const attempt = () => l.plan({ ...input, argumentHash: argumentHash({ amount: 999 }) });
    expect(attempt).toThrow(RetrySafeError);
    try {
      attempt();
    } catch (error) {
      expect((error as RetrySafeError).code).toBe("idempotency_key_conflict");
      expect((error as RetrySafeError).operationId).toBe(input.operationId);
    }
    expect(l.get(input.operationId)?.argumentHash).toBe(input.argumentHash);
  });

  it("keeps separate operation IDs with identical arguments as separate rows (EG-003)", () => {
    const l = ledger();
    const a = planInput();
    const b = planInput();
    l.plan(a);
    expect(l.plan(b).created).toBe(true);
    expect(l.listByState("PLANNED")).toHaveLength(2);
  });

  it("is durable before it returns: another connection sees the row immediately", () => {
    const input = planInput();
    ledger().plan(input);
    // A brand new connection, with the first still open and nothing flushed by close().
    expect(ledger().get(input.operationId)?.state).toBe("PLANNED");
  });
});

describe("ledger.apply", () => {
  it("returns the new record and records every transition as an event", () => {
    const l = ledger();
    const { operationId } = planInput();
    l.plan(planInput({ operationId }));
    step(l, operationId, "DISPATCHED");
    step(l, operationId, "UNCERTAIN");
    step(l, operationId, "RECONCILING");
    const done = step(l, operationId, "RECONCILED", { outcome: "not_executed" });
    expect(done).toMatchObject({ state: "RECONCILED", outcome: "not_executed", attempt: 1 });
    step(l, operationId, "DISPATCHED");
    const confirmed = step(l, operationId, "CONFIRMED");
    expect(confirmed).toMatchObject({ state: "CONFIRMED", outcome: null, attempt: 2 });

    expect(l.events(operationId).map((e) => [e.from, e.to, e.outcome, e.attempt])).toEqual([
      [null, "PLANNED", null, 0],
      ["PLANNED", "DISPATCHED", null, 1],
      ["DISPATCHED", "UNCERTAIN", null, 1],
      ["UNCERTAIN", "RECONCILING", null, 1],
      ["RECONCILING", "RECONCILED", "not_executed", 1],
      ["RECONCILED", "DISPATCHED", null, 2],
      ["DISPATCHED", "CONFIRMED", null, 2],
    ]);
  });

  it("rejects a stale transition and leaves the row untouched", () => {
    const l = ledger();
    const input = planInput();
    l.plan(input);
    const stale = transition({
      operationId: input.operationId,
      from: "PLANNED",
      fromOutcome: null,
      to: "DISPATCHED",
      attempt: 0,
      reason: "first",
    });
    l.apply(stale);
    const eventsBefore = l.events(input.operationId).length;
    expect(() => l.apply(stale)).toThrow(RetrySafeError);
    try {
      l.apply(stale);
    } catch (error) {
      expect((error as RetrySafeError).code).toBe("retrysafe.illegal_transition");
    }
    expect(l.get(input.operationId)?.attempt).toBe(1);
    expect(l.events(input.operationId)).toHaveLength(eventsBefore);
  });

  it("rejects a move that is not in the state machine, even with a matching from", () => {
    const l = ledger();
    const input = planInput();
    l.plan(input);
    const bogus: TransitionEvent = {
      operationId: input.operationId,
      from: "PLANNED",
      to: "CONFIRMED",
      outcome: null,
      attempt: 0,
      at: new Date().toISOString(),
      reason: "hand made",
    };
    expect(() => l.apply(bogus)).toThrow(/Illegal transition/);
    expect(l.get(input.operationId)?.state).toBe("PLANNED");
  });

  it("rejects a wrong attempt number", () => {
    const l = ledger();
    const input = planInput();
    l.plan(input);
    const event: TransitionEvent = {
      operationId: input.operationId,
      from: "PLANNED",
      to: "DISPATCHED",
      outcome: null,
      attempt: 7,
      at: new Date().toISOString(),
      reason: "wrong attempt",
    };
    expect(() => l.apply(event)).toThrow(/attempt/);
  });

  it("rejects a transition for an unknown operation", () => {
    const l = ledger();
    const event = transition({
      operationId: newOperationId(),
      from: "PLANNED",
      fromOutcome: null,
      to: "DISPATCHED",
      attempt: 0,
      reason: "ghost",
    });
    expect(() => l.apply(event)).toThrow(/Unknown operation/);
  });

  it("rejects RECONCILED(unresolved) -> DISPATCHED using the stored outcome", () => {
    const l = ledger();
    const input = planInput();
    l.plan(input);
    step(l, input.operationId, "DISPATCHED");
    step(l, input.operationId, "UNCERTAIN");
    step(l, input.operationId, "RECONCILED", { outcome: "unresolved" });
    const event: TransitionEvent = {
      operationId: input.operationId,
      from: "RECONCILED",
      to: "DISPATCHED",
      outcome: null,
      attempt: 2,
      at: new Date().toISOString(),
      reason: "naive retry",
    };
    expect(() => l.apply(event)).toThrow(/Illegal transition/);
    expect(l.get(input.operationId)?.state).toBe("RECONCILED");
  });

  it("stores the receipt from the patch", () => {
    const l = ledger();
    const input = planInput();
    l.plan(input);
    step(l, input.operationId, "DISPATCHED");
    const receipt = { field: "id", value: "re_123", observedAt: "2026-10-11T00:00:00.000Z" };
    const done = step(l, input.operationId, "CONFIRMED", {}, { receipt });
    expect(done.receipt).toEqual(receipt);
    expect(l.get(input.operationId)?.receipt).toEqual(receipt);
  });

  it("leaves everything unchanged when the patch fails, since the write is atomic", () => {
    const l = ledger();
    const input = planInput();
    l.plan(input);
    const bad = { field: "id", value: null as unknown as string, observedAt: "x" };
    expect(() => step(l, input.operationId, "DISPATCHED", {}, { receipt: bad })).toThrow();
    expect(l.get(input.operationId)?.state).toBe("PLANNED");
    expect(l.events(input.operationId)).toHaveLength(1);
  });

  it("writes attempt and reconciliation rows", async () => {
    const l = ledger();
    const input = planInput();
    l.plan(input);
    step(l, input.operationId, "DISPATCHED");
    step(l, input.operationId, "UNCERTAIN", { reason: "timeout" });
    step(l, input.operationId, "RECONCILING");
    step(l, input.operationId, "UNCERTAIN", { reason: "inconclusive" });
    step(l, input.operationId, "RECONCILING");
    step(l, input.operationId, "RECONCILED", { outcome: "confirmed" });

    const Database = (await import("better-sqlite3")).default;
    const raw = new Database(dbPath, { readonly: true });
    expect(raw.prepare("SELECT * FROM attempts").all()).toMatchObject([
      { attempt: 1, end_state: "UNCERTAIN", end_reason: "timeout" },
    ]);
    expect(raw.prepare("SELECT outcome FROM reconciliations ORDER BY id").all()).toEqual([
      { outcome: "inconclusive" },
      { outcome: "confirmed" },
    ]);
    raw.close();
  });
});

describe("ledger.onTransition", () => {
  it("notifies after commit for plan, apply and recover, and stops after unsubscribe", () => {
    const l = ledger();
    const seen: string[] = [];
    const off = l.onTransition((e) => seen.push(`${e.from}>${e.to}`));
    const input = planInput();
    l.plan(input);
    l.plan(input); // not created, no event
    step(l, input.operationId, "DISPATCHED");
    l.recover();
    expect(seen).toEqual(["null>PLANNED", "PLANNED>DISPATCHED", "DISPATCHED>UNCERTAIN"]);
    off();
    step(l, input.operationId, "RECONCILING");
    expect(seen).toHaveLength(3);
  });

  it("does not fire for a rejected transition, and a throwing listener cannot break a write", () => {
    const l = ledger();
    const input = planInput();
    l.plan(input);
    let calls = 0;
    l.onTransition(() => {
      calls++;
      throw new Error("observer bug");
    });
    expect(() => step(l, input.operationId, "DISPATCHED")).not.toThrow();
    expect(l.get(input.operationId)?.state).toBe("DISPATCHED");
    const before = calls;
    expect(() => step(l, input.operationId, "PLANNED" as OperationState)).toThrow();
    expect(calls).toBe(before);
  });
});

describe("ledger.listByState and recover", () => {
  it("lists operations by state", () => {
    const l = ledger();
    const a = planInput();
    const b = planInput();
    l.plan(a);
    l.plan(b);
    step(l, b.operationId, "DISPATCHED");
    expect(l.listByState("PLANNED").map((r) => r.operationId)).toEqual([a.operationId]);
    expect(l.listByState("DISPATCHED").map((r) => r.operationId)).toEqual([b.operationId]);
    expect(l.listByState("CONFIRMED")).toEqual([]);
  });

  it("moves DISPATCHED to UNCERTAIN after close and reopen, with reason process restart", () => {
    const first = ledger();
    const input = planInput();
    first.plan(input);
    step(first, input.operationId, "DISPATCHED");
    first.close();

    const second = ledger();
    expect(second.get(input.operationId)?.state).toBe("DISPATCHED");
    expect(second.recover()).toEqual([input.operationId]);
    const record = second.get(input.operationId);
    expect(record).toMatchObject({ state: "UNCERTAIN", attempt: 1 });
    const last = second.events(input.operationId).at(-1);
    expect(last).toMatchObject({ from: "DISPATCHED", to: "UNCERTAIN", reason: "process restart" });
  });

  it("moves RECONCILING to UNCERTAIN and touches nothing else", () => {
    const l = ledger();
    const planned = planInput();
    const confirmed = planInput();
    const reconciling = planInput();
    const dispatched = planInput();
    for (const i of [planned, confirmed, reconciling, dispatched]) l.plan(i);
    step(l, confirmed.operationId, "DISPATCHED");
    step(l, confirmed.operationId, "CONFIRMED");
    step(l, reconciling.operationId, "DISPATCHED");
    step(l, reconciling.operationId, "UNCERTAIN");
    step(l, reconciling.operationId, "RECONCILING");
    step(l, dispatched.operationId, "DISPATCHED");

    const affected = l.recover();
    expect(new Set(affected)).toEqual(new Set([reconciling.operationId, dispatched.operationId]));
    expect(l.get(reconciling.operationId)?.state).toBe("UNCERTAIN");
    expect(l.get(dispatched.operationId)?.state).toBe("UNCERTAIN");
    expect(l.get(planned.operationId)?.state).toBe("PLANNED");
    expect(l.get(confirmed.operationId)?.state).toBe("CONFIRMED");
  });

  it("never dispatches: after recovery nothing is DISPATCHED and a second recover is a no-op", () => {
    const l = ledger();
    const input = planInput();
    l.plan(input);
    step(l, input.operationId, "DISPATCHED");
    l.recover();
    expect(l.listByState("DISPATCHED")).toEqual([]);
    expect(l.recover()).toEqual([]);
    // A naive repeat is refused: UNCERTAIN cannot go straight back to DISPATCHED.
    const naive: TransitionEvent = {
      operationId: input.operationId,
      from: "UNCERTAIN",
      to: "DISPATCHED",
      outcome: null,
      attempt: 2,
      at: new Date().toISOString(),
      reason: "naive retry",
    };
    expect(() => l.apply(naive)).toThrow(RetrySafeError);
  });
});

describe("ledger first send and key lifetime", () => {
  const T = "2026-10-11T12:00:00.000Z";
  const END = "2026-10-12T12:00:00.000Z";

  function dispatchEvent(l: Ledger, operationId: string, at = T): TransitionEvent {
    const record = l.get(operationId);
    if (!record) throw new Error("missing");
    return transition({
      operationId,
      from: record.state,
      fromOutcome: record.outcome,
      to: "DISPATCHED",
      attempt: record.attempt,
      reason: "dispatch",
      at,
    });
  }

  it("records the first send and its key lifetime at the first dispatch", () => {
    const l = ledger();
    const input = planInput();
    l.plan(input);
    const record = l.apply(dispatchEvent(l, input.operationId), {
      firstSend: { keyLifetimeEnd: END },
    });
    expect(record).toMatchObject({ firstSentAt: T, keyLifetimeEnd: END, checkDeadline: null });
  });

  it("records the first send even when the caller passes no patch, with no key lifetime", () => {
    const l = ledger();
    const input = planInput();
    l.plan(input);
    const record = l.apply(dispatchEvent(l, input.operationId));
    expect(record).toMatchObject({ firstSentAt: T, keyLifetimeEnd: null });
  });

  it("never sets, moves or extends a recorded first send on a later dispatch", () => {
    const l = ledger();
    const input = planInput();
    l.plan(input);
    l.apply(dispatchEvent(l, input.operationId));
    step(l, input.operationId, "FAILED_SAFE", { reason: "rejected" });
    const later = dispatchEvent(l, input.operationId, "2026-10-13T12:00:00.000Z");
    expect(() =>
      l.apply(later, { firstSend: { keyLifetimeEnd: "2026-10-14T12:00:00.000Z" } }),
    ).toThrow(/never moved or extended/);
    expect(l.get(input.operationId)).toMatchObject({
      state: "FAILED_SAFE",
      firstSentAt: T,
      keyLifetimeEnd: null,
    });
    const again = l.apply(later);
    expect(again).toMatchObject({ state: "DISPATCHED", firstSentAt: T, keyLifetimeEnd: null });
  });

  it("refuses a key lifetime that ends before the first send", () => {
    const l = ledger();
    const input = planInput();
    l.plan(input);
    expect(() =>
      l.apply(dispatchEvent(l, input.operationId), {
        firstSend: { keyLifetimeEnd: "2026-10-11T11:00:00.000Z" },
      }),
    ).toThrow(/cannot end before/);
  });

  it("lets only the attempt that recorded the first send clear it, on a failure before sending", () => {
    const l = ledger();
    const input = planInput();
    l.plan(input);
    l.apply(dispatchEvent(l, input.operationId), { firstSend: { keyLifetimeEnd: END } });
    const cleared = step(
      l,
      input.operationId,
      "FAILED_SAFE",
      { reason: "not_sent" },
      { clearFirstSend: true },
    );
    expect(cleared).toMatchObject({ firstSentAt: null, keyLifetimeEnd: null });
    const later = "2026-10-13T12:00:00.000Z";
    const end2 = "2026-10-14T12:00:00.000Z";
    const resent = l.apply(dispatchEvent(l, input.operationId, later), {
      firstSend: { keyLifetimeEnd: end2 },
    });
    expect(resent).toMatchObject({ attempt: 2, firstSentAt: later, keyLifetimeEnd: end2 });
    step(l, input.operationId, "UNCERTAIN");
    step(l, input.operationId, "RECONCILING");
    step(l, input.operationId, "RECONCILED", { outcome: "not_executed" });
    l.apply(dispatchEvent(l, input.operationId, "2026-10-13T13:00:00.000Z"));
    // Attempt 3 did not record the first send, so it cannot clear it.
    expect(() =>
      step(l, input.operationId, "FAILED_SAFE", { reason: "not_sent" }, { clearFirstSend: true }),
    ).toThrow(/Only the attempt that recorded the first send/);
    expect(l.get(input.operationId)).toMatchObject({
      state: "DISPATCHED",
      firstSentAt: later,
      keyLifetimeEnd: end2,
    });
  });

  it("sets the checking deadline without touching the key lifetime", () => {
    const l = ledger();
    const input = planInput();
    l.plan(input);
    l.apply(dispatchEvent(l, input.operationId), { firstSend: { keyLifetimeEnd: END } });
    const week = "2026-10-18T12:00:00.000Z";
    const record = l.setCheckDeadline(input.operationId, week);
    expect(record).toMatchObject({ checkDeadline: week, firstSentAt: T, keyLifetimeEnd: END });
    expect(l.events(input.operationId)).toHaveLength(2);
    expect(() => l.setCheckDeadline(input.operationId, "2026-10-18T12:00:00")).toThrow(TypeError);
    expect(() => l.setCheckDeadline(newOperationId(), week)).toThrow(RetrySafeError);
  });

  it("rejects dates without a time zone in a plan or a transition", () => {
    const l = ledger();
    expect(() => l.plan(planInput({ checkDeadline: "2026-10-12T00:00:00" }))).toThrow(/time zone/);
    expect(() => l.plan(planInput({ at: "2026-10-12T00:00:00" }))).toThrow(/time zone/);
    const input = planInput();
    l.plan(input);
    expect(() => l.apply(dispatchEvent(l, input.operationId, "2026-10-12T00:00:00"))).toThrow(
      /time zone/,
    );
    expect(l.get(input.operationId)?.state).toBe("PLANNED");
  });
});

describe("ledger re-send attempts", () => {
  function toReconciling(l: Ledger) {
    const input = planInput();
    l.plan(input);
    step(l, input.operationId, "DISPATCHED");
    step(l, input.operationId, "UNCERTAIN");
    step(l, input.operationId, "RECONCILING");
    return input.operationId;
  }

  it("records a re-send as its own numbered attempt, by compare-and-set", () => {
    const l = ledger();
    const id = toReconciling(l);
    const at = "2026-10-11T12:00:00.000Z";
    const record = l.beginResend(id, 1, at);
    expect(record).toMatchObject({ state: "RECONCILING", attempt: 2 });
    expect(() => l.beginResend(id, 1, at)).toThrow(/Stale re-send/);
    l.endResend(id, 2, at, "replay success");
    const done = step(l, id, "RECONCILED", { outcome: "confirmed" });
    expect(done.attempt).toBe(2);
    expect(l.attempts(id)).toMatchObject([
      { attempt: 1, endState: "UNCERTAIN" },
      { attempt: 2, dispatchedAt: at, endState: "RECONCILING", endReason: "replay success" },
    ]);
    expect(l.events(id).at(-1)).toMatchObject({ to: "RECONCILED", attempt: 2 });
  });

  it("refuses a re-send unless the operation is RECONCILING", () => {
    const l = ledger();
    const input = planInput();
    l.plan(input);
    expect(() => l.beginResend(input.operationId, 0, "2026-10-11T12:00:00.000Z")).toThrow(
      RetrySafeError,
    );
    expect(l.attempts(input.operationId)).toEqual([]);
  });

  it("closes a re-send left open by a process that died mid-check when it recovers", () => {
    const l = ledger();
    const id = toReconciling(l);
    l.beginResend(id, 1, "2026-10-11T12:00:00.000Z");
    expect(l.recover()).toEqual([id]);
    expect(l.get(id)).toMatchObject({ state: "UNCERTAIN", attempt: 2 });
    expect(l.attempts(id)).toMatchObject([
      { attempt: 1, endState: "UNCERTAIN" },
      { attempt: 2, endState: "UNCERTAIN", endReason: "process restart" },
    ]);
  });
});

describe("ledgers from pre-release development builds are refused (format 8 is the first release format)", () => {
  function sha256(path: string): string {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  }

  /** A ledger file as a development build would have left it: one unsettled call, format `format`. */
  async function preRelease(format: number): Promise<string> {
    const l = ledger();
    const input = planInput();
    l.plan(input);
    step(l, input.operationId, "DISPATCHED");
    step(l, input.operationId, "UNCERTAIN");
    l.close();
    const Database = (await import("better-sqlite3")).default;
    const raw = new Database(dbPath);
    raw.pragma(`user_version = ${format}`);
    raw.close();
    return dbPath;
  }

  it.each([1, 2, 3, 4, 5, 6, 7])(
    "PR-%i a ledger of that format is refused for writing and for reading, in plain words, and the file is byte for byte unchanged",
    async (format) => {
      const path = await preRelease(format);
      const before = sha256(path);
      const walBefore = existsSync(`${path}-wal`) ? sha256(`${path}-wal`) : null;

      for (const options of [{}, { readOnly: true }]) {
        let error: unknown;
        try {
          openLedger(path, options);
        } catch (caught) {
          error = caught;
        }
        expect(error).toBeInstanceOf(PreReleaseLedgerError);
        expect(error).toBeInstanceOf(LedgerSchemaError);
        expect((error as PreReleaseLedgerError).found).toBe(format);
        expect((error as Error).message).toBe(
          [
            `The ledger at ${path} was written by a pre-release development build of RetrySafe (format ${format}). This version cannot read it safely, and it has not been changed.`,
            // The refusal's own look at the file creates an empty -wal and -shm beside it, so
            // the command moves them too.
            `Move it aside or delete it, then start again with a new ledger. Move its -wal and -shm files along with it, or the old records can be lost. For example: mv ${path} ${path}.old && mv ${path}-wal ${path}.old-wal && mv ${path}-shm ${path}.old-shm`,
            "RetrySafe then no longer protects the operations in the old file: a retry of one of them can run again.",
          ].join("\n"),
        );
        expect(sha256(path)).toBe(before);
      }
      if (walBefore !== null) expect(sha256(`${path}-wal`)).toBe(walBefore);
      const Database = (await import("better-sqlite3")).default;
      const check = new Database(path, { readonly: true });
      expect(check.pragma("user_version", { simple: true })).toBe(format);
      check.close();
    },
  );

  it("PR-7 a format 7 ledger, as the last development builds wrote it, is refused and the file is unchanged", async () => {
    const path = await preRelease(7);
    const before = sha256(path);
    expect(LEDGER_SCHEMA_VERSION).toBe(8);
    for (const options of [{}, { readOnly: true }]) {
      expect(() => openLedger(path, options)).toThrow(PreReleaseLedgerError);
      expect(() => openLedger(path, options)).toThrow("(format 7)");
    }
    expect(sha256(path)).toBe(before);
  });

  it("PR-0 a format 6 ledger with nothing in it is refused too: there is no upgrade at all", async () => {
    const l = ledger();
    l.close();
    const Database = (await import("better-sqlite3")).default;
    const raw = new Database(dbPath);
    raw.pragma("user_version = 6");
    raw.close();
    const before = sha256(dbPath);
    expect(() => openLedger(dbPath)).toThrow(PreReleaseLedgerError);
    expect(sha256(dbPath)).toBe(before);
  });

  it("PR-W a write-ahead log left beside a pre-release ledger is not checkpointed into it", async () => {
    const Database = (await import("better-sqlite3")).default;
    // A connection held open keeps its write-ahead log; the refused open must not fold it in.
    const holder = new Database(dbPath);
    holder.pragma("journal_mode = WAL");
    holder.pragma("wal_autocheckpoint = 0");
    holder.exec(
      "CREATE TABLE operations (operation_id TEXT); INSERT INTO operations VALUES ('x');",
    );
    holder.pragma("user_version = 6");
    const before = sha256(dbPath);
    expect(() => openLedger(dbPath)).toThrow(PreReleaseLedgerError);
    expect(() => openLedger(dbPath, { readOnly: true })).toThrow(PreReleaseLedgerError);
    expect(sha256(dbPath)).toBe(before);
    expect(holder.pragma("user_version", { simple: true })).toBe(6);
    holder.close();
  });

  it("PR-M the move-aside command moves the -wal and -shm files too, so a new ledger cannot drop the old records", () => {
    // A development build that died without closing leaves unsaved changes in its -wal file. This
    // child writes some and kills itself, the way that build would have been left.
    const script = [
      'import Database from "better-sqlite3";',
      "const db = new Database(process.argv[1]);",
      'db.pragma("journal_mode = WAL");',
      'db.pragma("wal_autocheckpoint = 0");',
      'db.exec("CREATE TABLE operations (operation_id TEXT)");',
      'db.pragma("user_version = 7");',
      'for (const id of ["OP-A", "OP-B", "OP-C"]) db.prepare("INSERT INTO operations VALUES (?)").run(id);',
      'process.kill(process.pid, "SIGKILL");',
    ].join("\n");
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, dbPath], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
    });
    expect(child.signal).toBe("SIGKILL");
    expect(existsSync(`${dbPath}-wal`)).toBe(true);

    let message = "";
    try {
      openLedger(dbPath);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("(format 7)");
    // Run the command the message gives, exactly as written.
    const command = message.split("For example: ")[1]?.split("\n")[0] ?? "";
    expect(command).toContain(`${dbPath}-wal`);
    expect(command).toContain(`${dbPath}-shm`);
    const moved = spawnSync("sh", ["-c", command], { encoding: "utf8" });
    expect(moved.status).toBe(0);
    expect(existsSync(dbPath)).toBe(false);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);

    // Start again: a new ledger is created where the old one was.
    openLedger(dbPath).close();

    // The old file still holds what the dead build had not saved to the main file.
    return import("better-sqlite3").then(({ default: Database }) => {
      const old = new Database(`${dbPath}.old`, { readonly: true });
      const ids = (
        old.prepare("SELECT operation_id AS id FROM operations ORDER BY id").all() as Array<{
          id: string;
        }>
      ).map((row) => row.id);
      old.close();
      expect(ids).toEqual(["OP-A", "OP-B", "OP-C"]);
    });
  });

  it("PR-N a newer format and a file that is not a ledger keep their own messages", async () => {
    const Database = (await import("better-sqlite3")).default;
    const raw = new Database(dbPath);
    raw.exec("CREATE TABLE t (a)");
    raw.close();
    expect(() => openLedger(dbPath, { readOnly: true })).toThrow("is not a RetrySafe ledger");
    const newer = new Database(dbPath);
    newer.pragma("user_version = 99");
    newer.close();
    expect(() => openLedger(dbPath)).toThrow("written by a newer RetrySafe (format 99)");
    expect(() => openLedger(dbPath, { readOnly: true })).toThrow("written by a newer RetrySafe");
  });
});

describe("ledger schema 4: reply not delivered", () => {
  function confirmed(l: Ledger) {
    const input = planInput();
    l.plan(input);
    step(l, input.operationId, "DISPATCHED");
    step(l, input.operationId, "CONFIRMED");
    return input;
  }

  it("U16 flags an undelivered reply, keeps its result, and the re-issue match finds it", () => {
    const l = ledger();
    const input = confirmed(l);
    expect(l.get(input.operationId)?.replyUndelivered).toBe(false);
    expect(l.findOpen("srv", "charge", input.argumentHash, "")).toBeNull();

    l.markReplyUndelivered(input.operationId, '{"id":"ch_1"}');
    expect(l.get(input.operationId)?.replyUndelivered).toBe(true);
    expect(l.undeliveredResult(input.operationId)).toBe('{"id":"ch_1"}');
    expect(l.findOpen("srv", "charge", input.argumentHash, "")?.operationId).toBe(
      input.operationId,
    );
    // null keeps the stored result.
    l.markReplyUndelivered(input.operationId, null);
    expect(l.undeliveredResult(input.operationId)).toBe('{"id":"ch_1"}');

    // It is durable.
    l.close();
    const again = ledger();
    expect(again.get(input.operationId)?.replyUndelivered).toBe(true);

    again.markReplyDelivered(input.operationId);
    expect(again.get(input.operationId)?.replyUndelivered).toBe(false);
    expect(again.undeliveredResult(input.operationId)).toBeNull();
    expect(again.findOpen("srv", "charge", input.argumentHash, "")).toBeNull();
    expect(() => again.markReplyUndelivered("no-such-op", null)).toThrow(RetrySafeError);
  });

  it("U17 does not keep a result larger than the limit, but still flags the reply", () => {
    const l = ledger();
    const input = confirmed(l);
    l.markReplyUndelivered(input.operationId, "x".repeat(MAX_UNDELIVERED_RESULT_CHARS + 1));
    expect(l.get(input.operationId)?.replyUndelivered).toBe(true);
    expect(l.undeliveredResult(input.operationId)).toBeNull();
  });
});

describe("ledger schema 5: the reply-not-delivered flag has a bounded life", () => {
  const HOUR = 3_600_000;
  const T = Date.parse("2026-10-12T12:00:00.000Z");
  const iso = (ms: number) => new Date(ms).toISOString();

  function confirmedWithLifetime(l: Ledger, keyLifetimeEnd: string | null) {
    const input = planInput();
    l.plan(input);
    step(l, input.operationId, "DISPATCHED", {}, { firstSend: { keyLifetimeEnd } });
    step(l, input.operationId, "CONFIRMED");
    return input;
  }

  it("U27 no key lifetime: the flag counts for one hour after it was set, then an identical call is new", () => {
    expect(UNDELIVERED_FLAG_MIN_LIFE_MS).toBe(HOUR);
    const l = ledger();
    const input = confirmedWithLifetime(l, null);
    l.markReplyUndelivered(input.operationId, '{"id":"ch_1"}', iso(T));
    expect(l.get(input.operationId)?.replyUndeliveredUntil).toBe(iso(T + HOUR));
    const find = (now: number) =>
      l.findOpen("srv", "charge", input.argumentHash, "", iso(now))?.operationId ?? null;
    expect(find(T + HOUR - 1)).toBe(input.operationId);
    expect(find(T + HOUR)).toBeNull();
    // Set again (a re-issue's reply was lost too): the hour starts again.
    l.markReplyUndelivered(input.operationId, null, iso(T + 2 * HOUR));
    expect(find(T + 2 * HOUR + 1)).toBe(input.operationId);
    // Cleared: no expiry is kept.
    l.markReplyDelivered(input.operationId);
    expect(l.get(input.operationId)?.replyUndeliveredUntil).toBeNull();
  });

  it("U28 with a key lifetime: the flag counts until it ends, but never less than an hour after it was set", () => {
    const l = ledger();
    // Sends happen at the real time now; the flag times are chosen relative to that.
    const sent = Date.now();
    const long = confirmedWithLifetime(l, iso(sent + 24 * HOUR));
    l.markReplyUndelivered(long.operationId, "{}", iso(sent + 1000));
    expect(l.get(long.operationId)?.replyUndeliveredUntil).toBe(iso(sent + 24 * HOUR));
    // The key lifetime ends in a minute, or ended before the flag was set: one hour still.
    const short = confirmedWithLifetime(l, iso(sent + 60_000));
    l.markReplyUndelivered(short.operationId, "{}", iso(sent + 1000));
    expect(l.get(short.operationId)?.replyUndeliveredUntil).toBe(iso(sent + 1000 + HOUR));
    l.markReplyUndelivered(short.operationId, null, iso(sent + 2 * HOUR));
    expect(l.get(short.operationId)?.replyUndeliveredUntil).toBe(iso(sent + 3 * HOUR));
  });
});

describe("identity rules (format 7)", () => {
  it("IR-1 freezes a tool's rule once: a later freeze returns the stored rule unchanged", () => {
    const l = ledger();
    expect(l.identityRule("srv", "pay")).toBeNull();
    const first = l.freezeIdentityRule(
      "srv",
      "pay",
      { kind: "arg", name: "operation_id" },
      "listing",
    );
    expect(first).toMatchObject({
      serverId: "srv",
      toolName: "pay",
      rule: { kind: "arg", name: "operation_id" },
      source: "listing",
    });
    const again = l.freezeIdentityRule("srv", "pay", { kind: "none" }, "first_call");
    expect(again.rule).toEqual({ kind: "arg", name: "operation_id" });
    expect(again.source).toBe("listing");
    // Per server and tool.
    expect(l.identityRule("other", "pay")).toBeNull();
    expect(l.freezeIdentityRule("srv", "refund", { kind: "none" }, "first_call").rule).toEqual({
      kind: "none",
    });
  });

  it("IR-2 the operator's setting replaces a frozen rule and returns the one before", () => {
    const l = ledger();
    expect(l.setIdentityRule("srv", "pay", { kind: "none" }, "operator")).toBeNull();
    const before = l.setIdentityRule("srv", "pay", { kind: "arg", name: "k" }, "operator");
    expect(before?.rule).toEqual({ kind: "none" });
    expect(l.identityRule("srv", "pay")?.rule).toEqual({ kind: "arg", name: "k" });
  });

  it("IR-3 a frozen rule survives a restart, and a read-only open can read it", () => {
    ledger().freezeIdentityRule("srv", "pay", { kind: "arg", name: "memo" }, "listing");
    for (const l of open.splice(0)) l.close();
    expect(ledger().identityRule("srv", "pay")?.rule).toEqual({ kind: "arg", name: "memo" });
    for (const l of open.splice(0)) l.close();
    const ro = openLedger(dbPath, { readOnly: true });
    try {
      expect(ro.identityRule("srv", "pay")?.source).toBe("listing");
      expect(() => ro.freezeIdentityRule("srv", "x", { kind: "none" }, "first_call")).toThrow();
    } finally {
      ro.close();
    }
  });

  it("IR-4 refuses a nameless argument rule", () => {
    expect(() =>
      ledger().freezeIdentityRule("srv", "pay", { kind: "arg", name: "" }, "listing"),
    ).toThrow();
  });

  it("IR-6 setting the same rule again keeps when the reading was frozen; another rule moves it", () => {
    const l = ledger();
    const first = l.freezeIdentityRule(
      "srv",
      "pay",
      { kind: "none" },
      "first_call",
      "2026-10-13T10:00:00.000Z",
    );
    expect(first.frozenAt).toBe("2026-10-13T10:00:00.000Z");
    l.setIdentityRule("srv", "pay", { kind: "none" }, "listing", "2026-10-13T11:00:00.000Z");
    expect(l.identityRule("srv", "pay")).toMatchObject({
      source: "listing",
      frozenAt: "2026-10-13T10:00:00.000Z",
    });
    l.setIdentityRule(
      "srv",
      "pay",
      { kind: "arg", name: "k" },
      "operator",
      "2026-10-13T12:00:00.000Z",
    );
    expect(l.identityRule("srv", "pay")?.frozenAt).toBe("2026-10-13T12:00:00.000Z");
  });

  it("IR-7 lists a tool's unsettled operations: open, unresolved, not executed, ambiguous safe failures and undelivered replies; never PLANNED or settled ones", () => {
    const l = ledger();
    const make = (tool = "charge") => {
      const input = { ...planInput(), toolName: tool };
      l.plan(input);
      return input.operationId;
    };
    const planned = make();
    const dispatched = make();
    step(l, dispatched, "DISPATCHED");
    const uncertain = make();
    step(l, uncertain, "DISPATCHED");
    step(l, uncertain, "UNCERTAIN");
    const confirmed = make();
    step(l, confirmed, "DISPATCHED");
    step(l, confirmed, "CONFIRMED");
    const undelivered = make();
    step(l, undelivered, "DISPATCHED");
    step(l, undelivered, "CONFIRMED");
    l.markReplyUndelivered(undelivered, "{}");
    const otherTool = make("refund");
    step(l, otherTool, "DISPATCHED");
    const ids = l.unsettledOperations("srv", "charge").map((r) => r.operationId);
    expect(ids.sort()).toEqual([dispatched, uncertain, undelivered].sort());
    expect(ids).not.toContain(planned);
    expect(ids).not.toContain(confirmed);
    expect(l.unsettledOperations("srv", "refund").map((r) => r.operationId)).toEqual([otherTool]);
    expect(l.unsettledOperations("other", "charge")).toEqual([]);
    // The flag stops counting after its life.
    const later = new Date(Date.now() + 2 * 3_600_000).toISOString();
    expect(l.unsettledOperations("srv", "charge", later).map((r) => r.operationId)).not.toContain(
      undelivered,
    );
    // No rule is frozen for either tool here, so both count as unsettled without a rule.
    expect(l.unsettledWithoutRule("srv")).toEqual([
      { toolName: "charge", count: 3 },
      { toolName: "refund", count: 1 },
    ]);
    l.freezeIdentityRule("srv", "charge", { kind: "none" }, "first_call");
    expect(l.unsettledWithoutRule("srv")).toEqual([{ toolName: "refund", count: 1 }]);
  });
});

describe("ledger opened read-only", () => {
  it("U19 reads a current ledger and refuses every write", () => {
    const l = ledger();
    const input = planInput();
    l.plan(input);
    l.close();
    const before = statSync(dbPath).mtimeMs;
    const ro = openLedger(dbPath, { readOnly: true });
    try {
      expect(ro.readOnly).toBe(true);
      expect(ro.get(input.operationId)?.state).toBe("PLANNED");
      expect(ro.listByState("PLANNED")).toHaveLength(1);
      expect(() => ro.plan(planInput())).toThrow();
      expect(() => ro.recover()).toThrow();
    } finally {
      ro.close();
    }
    expect(statSync(dbPath).mtimeMs).toBe(before);
  });

  it("U20 refuses a pre-release ledger in plain words and leaves the file as it was", async () => {
    const l = ledger();
    l.plan(planInput());
    l.close();
    const Database = (await import("better-sqlite3")).default;
    const raw = new Database(dbPath);
    raw.pragma("user_version = 3");
    raw.close();
    const before = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
    let error: unknown;
    try {
      openLedger(dbPath, { readOnly: true });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(LedgerSchemaError);
    expect((error as LedgerSchemaError).found).toBe(3);
    expect((error as Error).message).toContain("pre-release development build");
    expect(createHash("sha256").update(readFileSync(dbPath)).digest("hex")).toBe(before);
    const check = new Database(dbPath, { readonly: true });
    expect(check.pragma("user_version", { simple: true })).toBe(3);
    check.close();
  });

  it("refuses a missing file instead of creating one", () => {
    expect(() => openLedger(join(dir, "missing.db"), { readOnly: true })).toThrow();
    expect(existsSync(join(dir, "missing.db"))).toBe(false);
  });
});

const here = fileURLToPath(new URL(".", import.meta.url));
const registerHook = join(here, "helpers", "register.mjs");
const childScript = join(here, "helpers", "child.mjs");

interface ChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function spawnChild(args: string[]) {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", "--import", registerHook, childScript, ...args],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => {
    stdout += String(d);
  });
  child.stderr.on("data", (d) => {
    stderr += String(d);
  });
  const exited = new Promise<ChildResult>((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  const ready = () =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`child never ready: ${stderr}`)), 30000);
      const check = () => {
        if (stdout.includes("READY")) {
          clearTimeout(timer);
          resolve();
        }
      };
      child.stdout.on("data", check);
      child.on("exit", () => {
        clearTimeout(timer);
        reject(new Error(`child exited early: ${stderr}`));
      });
      check();
    });
  return { child, exited, ready };
}

describe("ledger across processes", () => {
  it("survives a real process kill: SIGKILL while DISPATCHED, restart finds UNCERTAIN", async () => {
    const operationId = newOperationId();
    ledger().close(); // create the file and schema first
    const { child, exited, ready } = spawnChild(["hold", dbPath, operationId]);
    await ready();
    child.kill("SIGKILL");
    const result = await exited;
    expect(result.signal).toBe("SIGKILL");

    const l = ledger();
    expect(l.get(operationId)?.state).toBe("DISPATCHED");
    expect(l.recover()).toEqual([operationId]);
    expect(l.get(operationId)?.state).toBe("UNCERTAIN");
    expect(l.events(operationId).map((e) => e.to)).toEqual(["PLANNED", "DISPATCHED", "UNCERTAIN"]);
  }, 60000);

  it("lets exactly one of several processes win PLANNED -> DISPATCHED", async () => {
    const input = planInput();
    ledger().plan(input);
    const startAt = Date.now() + 4000;
    const children = Array.from({ length: 4 }, () =>
      spawnChild(["race", dbPath, input.operationId, String(startAt)]),
    );
    const results = await Promise.all(children.map((c) => c.exited));
    for (const r of results) expect(r.code, r.stderr).toBe(0);
    const winners = results.filter((r) => r.stdout.startsWith("WON"));
    const losers = results.filter((r) => r.stdout.startsWith("LOST retrysafe.illegal_transition"));
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(3);
    const l = ledger();
    expect(l.get(input.operationId)).toMatchObject({ state: "DISPATCHED", attempt: 1 });
    expect(l.events(input.operationId).filter((e) => e.to === "DISPATCHED")).toHaveLength(1);
  }, 60000);
});

describe("ledger with two handles on one file", () => {
  it("lets exactly one handle win a PLANNED -> DISPATCHED race", async () => {
    const a = ledger();
    const b = ledger();
    const input = planInput();
    a.plan(input);
    const event = transition({
      operationId: input.operationId,
      from: "PLANNED",
      fromOutcome: null,
      to: "DISPATCHED",
      attempt: 0,
      reason: "race",
    });
    const attempts = [a, b, a, b, a, b, a, b, a, b].map(
      (l) =>
        new Promise<"won" | "lost">((resolve) => {
          queueMicrotask(() => {
            try {
              l.apply(event);
              resolve("won");
            } catch (error) {
              expect((error as RetrySafeError).code).toBe("retrysafe.illegal_transition");
              resolve("lost");
            }
          });
        }),
    );
    const outcomes = await Promise.all(attempts);
    expect(outcomes.filter((o) => o === "won")).toHaveLength(1);
    expect(a.get(input.operationId)?.attempt).toBe(1);
    expect(b.events(input.operationId).filter((e) => e.to === "DISPATCHED")).toHaveLength(1);
  });

  it("one handle sees a plan made by the other as a continuation, not a new operation", () => {
    const a = ledger();
    const b = ledger();
    const input = planInput();
    expect(a.plan(input).created).toBe(true);
    expect(b.plan(input).created).toBe(false);
  });
});
