import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createGuard,
  type DispatchContext,
  type Guard,
  type GuardDispatch,
  type GuardRequest,
  type GuardResult,
} from "../src/guard.js";
import { type Ledger, openLedger } from "../src/ledger.js";
import { argumentHash, newOperationId } from "../src/operation-id.js";
import { listScanStrategy, replayStrategy } from "../src/reconciler.js";
import {
  type Classification,
  type DispatchOutcome,
  type Receipt,
  RetrySafeError,
} from "../src/types.js";

const T0 = Date.parse("2026-10-11T12:00:00.000Z");
let now = T0;
const clock = () => new Date(now);

const base = {
  mutating: true,
  effectClass: "reversible",
  carrier: "none",
  source: "profile",
  trustLevel: "VERIFIED",
} as const;
const reuseKey: Classification = { ...base, policy: "reuse_key", carrier: "http_header" };
const reconcileFirst: Classification = { ...base, policy: "reconcile_first" };
const failClosed: Classification = { ...base, policy: "fail_closed", source: "default" };
const read: Classification = {
  ...base,
  mutating: false,
  effectClass: "read",
  policy: "bounded_retry",
};

const receipt = (value: string): Receipt => ({
  field: "id",
  value,
  observedAt: new Date(T0).toISOString(),
});
const success = (id: string): DispatchOutcome => ({
  kind: "success",
  result: { id },
  receipt: receipt(id),
});
const ambiguous: DispatchOutcome = { kind: "ambiguous", error: "response lost" };

/** A dispatcher that plays back outcomes in order and records every context it was given. */
function scripted(...outcomes: Array<DispatchOutcome | Error>) {
  const calls: DispatchContext[] = [];
  const queue = [...outcomes];
  const dispatch: GuardDispatch = async (ctx) => {
    calls.push(ctx);
    const next = queue.shift();
    if (next === undefined) return { kind: "rejected", error: "unscripted dispatch", result: null };
    if (next instanceof Error) throw next;
    return next;
  };
  return { dispatch, calls };
}

const DAY = 24 * 60 * 60 * 1000;
const ARGS = { amount: 500, currency: "usd" } as const;

let dir: string;
let ledger: Ledger;
let guard: Guard;

beforeEach(() => {
  now = T0;
  dir = mkdtempSync(join(tmpdir(), "retrysafe-guard-"));
  ledger = openLedger(join(dir, "ledger.db"));
  guard = createGuard({ ledger, serverId: "srv", clock });
});

afterEach(() => {
  ledger.close();
  rmSync(dir, { recursive: true, force: true });
});

function req(
  dispatch: GuardDispatch,
  overrides: Partial<GuardRequest> & { classification?: Classification } = {},
): GuardRequest {
  return {
    toolName: "create_charge",
    args: ARGS,
    classification: reuseKey,
    dispatch,
    ...overrides,
  };
}

function expectStatus<S extends GuardResult["status"]>(
  result: GuardResult,
  status: S,
): Extract<GuardResult, { status: S }> {
  expect(result.status).toBe(status);
  return result as Extract<GuardResult, { status: S }>;
}

async function rejection(promise: Promise<unknown>): Promise<RetrySafeError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RetrySafeError) return error;
    throw error;
  }
  throw new Error("expected a RetrySafeError");
}

const stateOf = (id: string) => ledger.get(id)?.state;

describe("dispatch metadata", () => {
  it("carries exactly the operation id, the attempt and idempotencyKey", async () => {
    const s = scripted(success("ch_1"));
    const id = newOperationId();
    await guard.execute(req(s.dispatch, { operationId: id }));
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]?.meta).toEqual({
      "com.retrysafe/operation": { id, attempt: 1 },
      idempotencyKey: id,
    });
    expect(s.calls[0]?.idempotencyKey).toBe(id);
  });

  it("increments the attempt on each real dispatch of one operation", async () => {
    const s = scripted({ kind: "not_sent", error: "down" }, success("ch_1"));
    const id = newOperationId();
    await guard.execute(req(s.dispatch, { operationId: id }));
    await guard.execute(req(s.dispatch, { operationId: id }));
    expect(s.calls.map((c) => c.attempt)).toEqual([1, 2]);
    expect(s.calls[1]?.meta["com.retrysafe/operation"]).toEqual({ id, attempt: 2 });
  });
});

describe("read-only tools", () => {
  it("dispatch directly, write no ledger rows, and return confirmed", async () => {
    const s = scripted(success("ch_1"));
    const result = expectStatus(
      await guard.execute(req(s.dispatch, { classification: read })),
      "confirmed",
    );
    expect(result.result).toEqual({ id: "ch_1" });
    expect(result.deduplicated).toBe(false);
    for (const state of ["PLANNED", "DISPATCHED", "CONFIRMED", "UNCERTAIN"] as const) {
      expect(ledger.listByState(state)).toEqual([]);
    }
  });

  it("retry up to readRetries times on ambiguous or not_sent, then stop", async () => {
    const s = scripted(ambiguous, { kind: "not_sent", error: "n" }, ambiguous, success("late"));
    const result = expectStatus(
      await guard.execute(req(s.dispatch, { classification: read })),
      "failed_safe",
    );
    expect(s.calls).toHaveLength(3);
    expect(result.error).toContain("3 attempts");
  });

  it("succeed on a retry", async () => {
    const s = scripted(ambiguous, success("ch_1"));
    expectStatus(await guard.execute(req(s.dispatch, { classification: read })), "confirmed");
    expect(s.calls.map((c) => c.attempt)).toEqual([1, 2]);
  });

  it("do not retry a rejection and honour readRetries", async () => {
    const rejected = scripted({ kind: "rejected", error: "404", result: null }, success("x"));
    expectStatus(
      await guard.execute(req(rejected.dispatch, { classification: read })),
      "failed_safe",
    );
    expect(rejected.calls).toHaveLength(1);

    const none = createGuard({ ledger, serverId: "srv", clock, readRetries: 0 });
    const s = scripted(ambiguous, success("x"));
    expectStatus(await none.execute(req(s.dispatch, { classification: read })), "failed_safe");
    expect(s.calls).toHaveLength(1);
  });
});

describe("mutating tools: simple outcomes", () => {
  it("plans before dispatch: the row exists, PLANNED, when the dispatcher runs", async () => {
    let seen: string | undefined;
    const id = newOperationId();
    const dispatch: GuardDispatch = async (ctx) => {
      seen = stateOf(ctx.operationId);
      return success("ch_1");
    };
    await guard.execute(req(dispatch, { operationId: id }));
    expect(seen).toBe("DISPATCHED");
    expect(ledger.events(id).map((e) => e.to)).toEqual(["PLANNED", "DISPATCHED", "CONFIRMED"]);
  });

  it("confirms on success and stores the receipt", async () => {
    const s = scripted(success("ch_1"));
    const id = newOperationId();
    const result = expectStatus(
      await guard.execute(req(s.dispatch, { operationId: id })),
      "confirmed",
    );
    expect(result).toMatchObject({
      operationId: id,
      deduplicated: false,
      receipt: receipt("ch_1"),
    });
    expect(ledger.get(id)).toMatchObject({ state: "CONFIRMED", receipt: receipt("ch_1") });
  });

  it("returns the stored receipt without dispatching for a confirmed operation", async () => {
    const s = scripted(success("ch_1"), success("ch_2"));
    const id = newOperationId();
    await guard.execute(req(s.dispatch, { operationId: id }));
    const again = expectStatus(
      await guard.execute(req(s.dispatch, { operationId: id })),
      "confirmed",
    );
    expect(again).toMatchObject({ deduplicated: true, receipt: receipt("ch_1") });
    expect(again.result).toBeUndefined();
    expect(s.calls).toHaveLength(1);
  });

  it("returns confirmed, deduplicated, for a compensated operation", async () => {
    const s = scripted(success("ch_1"));
    const id = newOperationId();
    await guard.execute(req(s.dispatch, { operationId: id }));
    const record = ledger.get(id);
    if (!record) throw new Error("missing");
    const { transition } = await import("../src/state-machine.js");
    ledger.apply(
      transition({
        operationId: id,
        from: "CONFIRMED",
        fromOutcome: null,
        to: "COMPENSATED",
        attempt: record.attempt,
        reason: "refunded",
      }),
    );
    const again = expectStatus(
      await guard.execute(req(s.dispatch, { operationId: id })),
      "confirmed",
    );
    expect(again.deduplicated).toBe(true);
    expect(s.calls).toHaveLength(1);
  });

  it("marks not_sent and rejected as FAILED_SAFE, and allows a retry of the same ID", async () => {
    const s = scripted(
      { kind: "not_sent", error: "connection refused" },
      { kind: "rejected", error: "card declined", result: null },
      success("ch_1"),
    );
    const id = newOperationId();
    const first = expectStatus(
      await guard.execute(req(s.dispatch, { operationId: id })),
      "failed_safe",
    );
    expect(first.error).toBe("connection refused");
    expect(stateOf(id)).toBe("FAILED_SAFE");
    expectStatus(await guard.execute(req(s.dispatch, { operationId: id })), "failed_safe");
    expect(stateOf(id)).toBe("FAILED_SAFE");
    expectStatus(await guard.execute(req(s.dispatch, { operationId: id })), "confirmed");
    expect(s.calls).toHaveLength(3);
  });

  it("marks key_mismatch FAILED_SAFE and throws idempotency_key_conflict", async () => {
    const s = scripted({ kind: "key_mismatch", error: "different params" });
    const id = newOperationId();
    const error = await rejection(guard.execute(req(s.dispatch, { operationId: id })));
    expect(error.code).toBe("idempotency_key_conflict");
    expect(stateOf(id)).toBe("FAILED_SAFE");
  });

  it("treats a dispatcher that throws as ambiguous, never as safe", async () => {
    const s = scripted(new Error("socket hang up"));
    const id = newOperationId();
    expectStatus(
      await guard.execute(req(s.dispatch, { operationId: id, classification: failClosed })),
      "uncertain",
    );
    expect(stateOf(id)).toBe("UNCERTAIN");
  });
});

describe("operation identity", () => {
  it("throws idempotency_key_conflict for the same ID with different arguments", async () => {
    const s = scripted(success("ch_1"));
    const id = newOperationId();
    await guard.execute(req(s.dispatch, { operationId: id }));
    const error = await rejection(
      guard.execute(req(s.dispatch, { operationId: id, args: { ...ARGS, amount: 1 } })),
    );
    expect(error.code).toBe("idempotency_key_conflict");
    expect(s.calls).toHaveLength(1);
  });

  it("throws idempotency_key_conflict for the same ID on a different tool or server", async () => {
    const s = scripted(success("ch_1"));
    const id = newOperationId();
    await guard.execute(req(s.dispatch, { operationId: id }));
    const otherTool = await rejection(
      guard.execute(req(s.dispatch, { operationId: id, toolName: "refund" })),
    );
    expect(otherTool.code).toBe("idempotency_key_conflict");
    const other = createGuard({ ledger, serverId: "other", clock });
    const otherServer = await rejection(other.execute(req(s.dispatch, { operationId: id })));
    expect(otherServer.code).toBe("idempotency_key_conflict");
    expect(s.calls).toHaveLength(1);
  });

  it("rejects an empty operation ID", async () => {
    await expect(guard.execute(req(scripted().dispatch, { operationId: "" }))).rejects.toThrow(
      TypeError,
    );
  });

  it("mints different IDs for identical calls once the first is confirmed", async () => {
    const s = scripted(success("ch_1"), success("ch_2"));
    const a = await guard.execute(req(s.dispatch));
    const b = await guard.execute(req(s.dispatch));
    expect(a.operationId).not.toBe(b.operationId);
    expect(s.calls).toHaveLength(2);
  });

  it("mints different IDs after a safe failure too", async () => {
    const s = scripted({ kind: "rejected", error: "no", result: null }, success("ch_2"));
    const a = await guard.execute(req(s.dispatch));
    const b = await guard.execute(req(s.dispatch));
    expect(a.operationId).not.toBe(b.operationId);
  });
});

describe("in progress", () => {
  it("throws idempotency_key_in_progress while DISPATCHED", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const id = newOperationId();
    const slow: GuardDispatch = async () => {
      await held;
      return success("ch_1");
    };
    const first = guard.execute(req(slow, { operationId: id }));
    const s = scripted(success("never"));
    const error = await rejection(guard.execute(req(s.dispatch, { operationId: id })));
    expect(error.code).toBe("idempotency_key_in_progress");
    expect(s.calls).toHaveLength(0);
    release();
    expectStatus(await first, "confirmed");
  });

  it("throws in_progress when the compare-and-set to DISPATCHED loses a race", async () => {
    const id = newOperationId();
    const racing: Ledger = {
      ...ledger,
      plan: (input) => ledger.plan(input),
      get: (opId) => ledger.get(opId),
      apply: (event, patch) => {
        if (event.to === "DISPATCHED") {
          // Another process wins the move first.
          ledger.apply(event);
        }
        return ledger.apply(event, patch);
      },
    };
    const g = createGuard({ ledger: racing, serverId: "srv", clock });
    const s = scripted(success("never"));
    const error = await rejection(g.execute(req(s.dispatch, { operationId: id })));
    expect(error.code).toBe("idempotency_key_in_progress");
    expect(s.calls).toHaveLength(0);
  });

  it("returns the confirmed result if the race winner already finished", async () => {
    const id = newOperationId();
    const racing: Ledger = {
      ...ledger,
      plan: (input) => ledger.plan(input),
      get: (opId) => ledger.get(opId),
      apply: (event, patch) => {
        if (event.to === "DISPATCHED") {
          ledger.apply(event);
          const record = ledger.get(id);
          if (!record) throw new Error("missing");
          ledger.apply(
            { ...event, from: "DISPATCHED", to: "CONFIRMED", attempt: record.attempt },
            { receipt: receipt("ch_win") },
          );
        }
        return ledger.apply(event, patch);
      },
    };
    const g = createGuard({ ledger: racing, serverId: "srv", clock });
    const s = scripted(success("never"));
    const result = expectStatus(await g.execute(req(s.dispatch, { operationId: id })), "confirmed");
    expect(result).toMatchObject({ deduplicated: true, receipt: receipt("ch_win") });
    expect(s.calls).toHaveLength(0);
  });

  it("throws in_progress when the move to RECONCILING loses a race to another process", async () => {
    const id = newOperationId();
    const racing: Ledger = {
      ...ledger,
      plan: (input) => ledger.plan(input),
      get: (opId) => ledger.get(opId),
      apply: (event, patch) => {
        if (event.to === "RECONCILING") {
          // Another process wins the move into RECONCILING first.
          ledger.apply(event);
        }
        return ledger.apply(event, patch);
      },
    };
    const g = createGuard({ ledger: racing, serverId: "srv", clock });
    const s = scripted(ambiguous, success("never"));
    const error = await rejection(
      g.execute(
        req(s.dispatch, {
          operationId: id,
          strategies: [replayStrategy()],
          keyTtlMs: DAY,
        }),
      ),
    );
    expect(error.code).toBe("idempotency_key_in_progress");
    expect(s.calls).toHaveLength(1);
    expect(stateOf(id)).toBe("RECONCILING");
  });

  it("throws in_progress for RECONCILING", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const id = newOperationId();
    const s = scripted(ambiguous);
    let entered: () => void = () => {};
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const slowReplay = {
      name: "replay_same_key" as const,
      reconcile: async () => {
        entered();
        await held;
        return { outcome: "not_executed" as const };
      },
    };
    const first = guard.execute(req(s.dispatch, { operationId: id, strategies: [slowReplay] }));
    await inside;
    expect(stateOf(id)).toBe("RECONCILING");
    const error = await rejection(guard.execute(req(scripted().dispatch, { operationId: id })));
    expect(error.code).toBe("idempotency_key_in_progress");
    release();
    await first;
  });
});

describe("ambiguity without a reconciliation path", () => {
  it("fail_closed stops in UNCERTAIN and never dispatches again", async () => {
    const s = scripted(ambiguous, success("dup"));
    const id = newOperationId();
    const strategies = [replayStrategy(), listScanStrategy(() => ({ kind: "no_match" }))];
    const first = expectStatus(
      await guard.execute(
        req(s.dispatch, { operationId: id, classification: failClosed, strategies }),
      ),
      "uncertain",
    );
    expect(first.code).toBe("retrysafe.uncertain");
    expect(first.nextActions.length).toBeGreaterThan(0);
    expect(stateOf(id)).toBe("UNCERTAIN");
    const retry = await guard.execute(
      req(s.dispatch, { operationId: id, classification: failClosed, strategies }),
    );
    expectStatus(retry, "uncertain");
    expect(s.calls).toHaveLength(1);
    expect(stateOf(id)).toBe("UNCERTAIN");
  });

  it("reuse_key with no strategies also stops in UNCERTAIN", async () => {
    const s = scripted(ambiguous, success("dup"));
    const id = newOperationId();
    expectStatus(await guard.execute(req(s.dispatch, { operationId: id })), "uncertain");
    expectStatus(await guard.execute(req(s.dispatch, { operationId: id })), "uncertain");
    expect(s.calls).toHaveLength(1);
  });

  it("never offers a replay strategy unless the policy is reuse_key", async () => {
    const s = scripted(ambiguous, success("dup"));
    const id = newOperationId();
    const result = await guard.execute(
      req(s.dispatch, {
        operationId: id,
        classification: reconcileFirst,
        strategies: [replayStrategy()],
      }),
    );
    expectStatus(result, "uncertain");
    expect(s.calls).toHaveLength(1);
    expect(stateOf(id)).toBe("UNCERTAIN");
  });

  it("turns a recovered DISPATCHED operation into UNCERTAIN and refuses a blind repeat", async () => {
    const id = newOperationId();
    ledger.plan({
      operationId: id,
      serverId: "srv",
      toolName: "create_charge",
      argumentHash: argumentHash(ARGS),
      classification: failClosed,
      checkDeadline: null,
    });
    const dispatchedOnly = scripted(ambiguous);
    // Simulate a process that died right after DISPATCHED: drive the ledger by hand.
    const { transition } = await import("../src/state-machine.js");
    ledger.apply(
      transition({
        operationId: id,
        from: "PLANNED",
        fromOutcome: null,
        to: "DISPATCHED",
        attempt: 0,
        reason: "t",
      }),
    );
    const tooEarly = await rejection(
      guard.execute(req(dispatchedOnly.dispatch, { operationId: id, classification: failClosed })),
    );
    expect(tooEarly.code).toBe("idempotency_key_in_progress");
    expect(ledger.recover()).toEqual([id]);
    expectStatus(
      await guard.execute(
        req(dispatchedOnly.dispatch, { operationId: id, classification: failClosed }),
      ),
      "uncertain",
    );
    expect(dispatchedOnly.calls).toHaveLength(0);
  });
});

describe("reconciliation", () => {
  it("confirms by replay on the same key and returns the original result", async () => {
    const s = scripted(ambiguous, success("ch_1"));
    const id = newOperationId();
    const result = expectStatus(
      await guard.execute(
        req(s.dispatch, { operationId: id, strategies: [replayStrategy()], keyTtlMs: DAY }),
      ),
      "confirmed",
    );
    expect(result).toMatchObject({
      receipt: receipt("ch_1"),
      result: { id: "ch_1" },
      deduplicated: false,
    });
    expect(stateOf(id)).toBe("RECONCILED");
    expect(ledger.get(id)?.outcome).toBe("confirmed");
    expect(s.calls.map((c) => c.idempotencyKey)).toEqual([id, id]);
    // The replay is its own attempt, numbered by the ledger's compare-and-set.
    expect(s.calls.map((c) => c.attempt)).toEqual([1, 2]);
    expect(ledger.attempts(id).map((a) => a.attempt)).toEqual([1, 2]);
    expect(ledger.get(id)?.attempt).toBe(2);
    expect(ledger.events(id).map((e) => e.to)).toEqual([
      "PLANNED",
      "DISPATCHED",
      "UNCERTAIN",
      "RECONCILING",
      "RECONCILED",
    ]);
  });

  it("reconciles key_in_progress straight away", async () => {
    const s = scripted({ kind: "key_in_progress", error: "busy" }, success("ch_1"));
    const result = await guard.execute(
      req(s.dispatch, { strategies: [replayStrategy()], keyTtlMs: DAY }),
    );
    expectStatus(result, "confirmed");
  });

  it("dispatches once more with the same key after positive evidence of not_executed", async () => {
    const s = scripted(ambiguous, success("ch_1"));
    const id = newOperationId();
    const scan = listScanStrategy(() => ({ kind: "no_match" }));
    const result = expectStatus(
      await guard.execute(
        req(s.dispatch, {
          operationId: id,
          classification: reuseKey,
          strategies: [scan],
          keyTtlMs: DAY,
        }),
      ),
      "confirmed",
    );
    expect(result.deduplicated).toBe(false);
    expect(s.calls.map((c) => [c.attempt, c.idempotencyKey])).toEqual([
      [1, id],
      [2, id],
    ]);
    expect(stateOf(id)).toBe("CONFIRMED");
  });

  it("never sends the extra time after not_executed without a key lifetime from the first send", async () => {
    const s = scripted(ambiguous, success("dup"));
    const id = newOperationId();
    const scan = listScanStrategy(() => ({ kind: "no_match" }));
    const base = { operationId: id, classification: reuseKey, strategies: [scan] };
    // The check might be wrong and RetrySafe did not trust it enough to send: uncertain.
    const result = expectStatus(await guard.execute(req(s.dispatch, base)), "uncertain");
    expect(result.reason).toBe("not_executed_unverified");
    expect(result.nextActions.join(" ")).toContain("provider shows no record");
    expect(result.nextActions.join(" ")).toContain(
      "no provider key lifetime was recorded at the first send",
    );
    expect(s.calls).toHaveLength(1);
    expect(ledger.get(id)).toMatchObject({ state: "RECONCILED", outcome: "not_executed" });
    // A later retry, even one that now offers a key lifetime, cannot create one after the fact.
    expectStatus(await guard.execute(req(s.dispatch, { ...base, keyTtlMs: DAY })), "uncertain");
    expect(s.calls).toHaveLength(1);
    expect(ledger.get(id)?.keyLifetimeEnd).toBeNull();
  });

  it("sends at most one extra time per call even if the second send is also lost", async () => {
    const s = scripted(ambiguous, ambiguous, success("dup"));
    const id = newOperationId();
    const scan = listScanStrategy(() => ({ kind: "no_match" }));
    const result = await guard.execute(
      req(s.dispatch, {
        operationId: id,
        classification: reuseKey,
        strategies: [scan],
        keyTtlMs: DAY,
      }),
    );
    // RetrySafe stopped sending after one extra time, so the finding is not acted on: uncertain.
    expect(expectStatus(result, "uncertain").reason).toBe("not_executed_unverified");
    expect(s.calls).toHaveLength(2);
    expect(ledger.get(id)).toMatchObject({ state: "RECONCILED", outcome: "not_executed" });
    // The person retrying later may send again, with the same key, inside the key lifetime.
    expectStatus(await guard.execute(req(s.dispatch, { operationId: id })), "confirmed");
  });

  it("stays UNCERTAIN when inconclusive before the deadline, and reconciles on a later retry", async () => {
    const s = scripted(ambiguous);
    const id = newOperationId();
    let known = false;
    const scan = listScanStrategy(() =>
      known
        ? { kind: "match", receipt: receipt("ch_1"), result: { id: "ch_1" } }
        : { kind: "unknown", reason: "index lag" },
    );
    const deadline = new Date(T0 + 3_600_000).toISOString();
    const base = {
      operationId: id,
      classification: reconcileFirst,
      strategies: [scan],
      reconcileDeadline: deadline,
    };
    expectStatus(await guard.execute(req(s.dispatch, base)), "uncertain");
    expect(stateOf(id)).toBe("UNCERTAIN");
    known = true;
    const later = expectStatus(await guard.execute(req(s.dispatch, base)), "confirmed");
    expect(later).toMatchObject({ deduplicated: true, receipt: receipt("ch_1") });
    expect(s.calls).toHaveLength(1);
    expect(ledger.get(id)).toMatchObject({ state: "RECONCILED", outcome: "confirmed" });
  });

  it("becomes unresolved after the deadline, and stays blocked", async () => {
    const s = scripted(ambiguous, success("dup"));
    const id = newOperationId();
    const scan = listScanStrategy(() => ({ kind: "unknown", reason: "lag" }));
    const base = {
      operationId: id,
      classification: reconcileFirst,
      strategies: [scan],
      reconcileDeadline: new Date(T0 + 1000).toISOString(),
    };
    expectStatus(await guard.execute(req(s.dispatch, base)), "uncertain");
    expect(stateOf(id)).toBe("UNCERTAIN");
    now = T0 + 2000;
    const unresolved = expectStatus(await guard.execute(req(s.dispatch, base)), "uncertain");
    expect(unresolved.nextActions.join(" ")).toContain("permanently unknown");
    expect(ledger.get(id)).toMatchObject({ state: "RECONCILED", outcome: "unresolved" });
    expectStatus(await guard.execute(req(s.dispatch, base)), "uncertain");
    expect(s.calls).toHaveLength(1);
  });

  it("becomes unresolved with no strategy at all once the deadline passes", async () => {
    const s = scripted(ambiguous);
    const id = newOperationId();
    const base = {
      operationId: id,
      reconcileDeadline: new Date(T0 + 1000).toISOString(),
    };
    expectStatus(await guard.execute(req(s.dispatch, base)), "uncertain");
    expect(stateOf(id)).toBe("UNCERTAIN");
    now = T0 + 5000;
    expectStatus(await guard.execute(req(s.dispatch, base)), "uncertain");
    expect(ledger.get(id)).toMatchObject({ state: "RECONCILED", outcome: "unresolved" });
  });

  it("starts the key lifetime at the first dispatch, not at planning", async () => {
    const id = newOperationId();
    ledger.plan({
      operationId: id,
      serverId: "srv",
      toolName: "create_charge",
      argumentHash: argumentHash(ARGS),
      classification: reuseKey,
      checkDeadline: null,
      at: new Date(T0).toISOString(),
    });
    now = T0 + 10_000;
    const s = scripted(success("ch_1"));
    await guard.execute(req(s.dispatch, { operationId: id, keyTtlMs: 60_000 }));
    expect(ledger.get(id)).toMatchObject({
      firstSentAt: new Date(T0 + 10_000).toISOString(),
      keyLifetimeEnd: new Date(T0 + 70_000).toISOString(),
      checkDeadline: null,
    });
  });

  it("keeps the checking deadline and the key lifetime apart, and never moves the lifetime", async () => {
    const early = new Date(T0 + 30_000).toISOString();
    const a = newOperationId();
    await guard.execute(
      req(scripted(success("ch_1")).dispatch, {
        operationId: a,
        reconcileDeadline: early,
        keyTtlMs: DAY,
      }),
    );
    expect(ledger.get(a)).toMatchObject({
      checkDeadline: early,
      keyLifetimeEnd: new Date(T0 + DAY).toISOString(),
    });

    const b = newOperationId();
    await guard.execute(
      req(scripted(ambiguous).dispatch, {
        operationId: b,
        keyTtlMs: 60_000,
        classification: failClosed,
      }),
    );
    const lifetime = new Date(T0 + 60_000).toISOString();
    expect(ledger.get(b)?.keyLifetimeEnd).toBe(lifetime);
    // A later request with a longer lifetime and a long deadline cannot stretch the lifetime.
    // The deadline only says how long to keep checking, and may outlast the lifetime.
    const week = new Date(T0 + 7 * DAY).toISOString();
    await guard.execute(
      req(scripted().dispatch, {
        operationId: b,
        keyTtlMs: DAY,
        reconcileDeadline: week,
        classification: failClosed,
      }),
    );
    expect(ledger.get(b)).toMatchObject({ keyLifetimeEnd: lifetime, checkDeadline: week });
  });

  it("a failure before sending does not start the key lifetime; the next real send does", async () => {
    const s = scripted({ kind: "not_sent", error: "down" }, ambiguous, success("ch_1"));
    const id = newOperationId();
    const base = { operationId: id, keyTtlMs: DAY };
    expectStatus(await guard.execute(req(s.dispatch, { ...base, strategies: [] })), "failed_safe");
    expect(ledger.get(id)).toMatchObject({ firstSentAt: null, keyLifetimeEnd: null });
    now = T0 + DAY + 60_000;
    expectStatus(await guard.execute(req(s.dispatch, { ...base, strategies: [] })), "uncertain");
    expect(ledger.get(id)).toMatchObject({
      firstSentAt: new Date(now).toISOString(),
      keyLifetimeEnd: new Date(now + DAY).toISOString(),
    });
    now += DAY / 2;
    expectStatus(
      await guard.execute(req(s.dispatch, { ...base, strategies: [replayStrategy()] })),
      "confirmed",
    );
    expect(s.calls.map((c) => c.attempt)).toEqual([1, 2, 3]);
  });

  it("with no keyTtlMs and no deadline never replays: an ambiguous reuse_key call ends uncertain", async () => {
    const s = scripted(ambiguous, success("dup"));
    const id = newOperationId();
    const result = await guard.execute(
      req(s.dispatch, { operationId: id, strategies: [replayStrategy()] }),
    );
    expectStatus(result, "uncertain");
    expect(s.calls).toHaveLength(1);
    expect(stateOf(id)).toBe("UNCERTAIN");
    expect(ledger.get(id)).toMatchObject({ keyLifetimeEnd: null, checkDeadline: null });
    // Retrying later still sends nothing, and never becomes unresolved without a deadline.
    now = T0 + 10 * DAY;
    expectStatus(
      await guard.execute(req(s.dispatch, { operationId: id, strategies: [replayStrategy()] })),
      "uncertain",
    );
    expect(s.calls).toHaveLength(1);
    expect(stateOf(id)).toBe("UNCERTAIN");
  });

  it("refuses a replay after the key lifetime and stays uncertain without sending", async () => {
    const s = scripted(ambiguous, success("dup"));
    const id = newOperationId();
    const base = { operationId: id, strategies: [replayStrategy()], keyTtlMs: DAY };
    // First call: the replay would be inside the lifetime, so stop it from running yet.
    expectStatus(await guard.execute(req(s.dispatch, { ...base, strategies: [] })), "uncertain");
    expect(stateOf(id)).toBe("UNCERTAIN");
    now = T0 + DAY + 1000;
    const result = expectStatus(await guard.execute(req(s.dispatch, base)), "uncertain");
    // No checking deadline, so never "permanently unknown": a later read-only check may still answer.
    expect(result.nextActions.join(" ")).not.toContain("permanently unknown");
    expect(s.calls).toHaveLength(1);
    expect(stateOf(id)).toBe("UNCERTAIN");
  });

  it("R4-9 after the key lifetime the answer says a person must check, not that RetrySafe will check again", async () => {
    const s = scripted(ambiguous, ambiguous);
    const id = newOperationId();
    const base = { operationId: id, strategies: [replayStrategy()], keyTtlMs: DAY };
    // Inside the key's life the replay ran and could not tell: asking again does check again.
    const inside = expectStatus(await guard.execute(req(s.dispatch, base)), "uncertain");
    expect(inside.reason).toBe("inconclusive");
    expect(inside.nextActions.join(" ")).toContain("RetrySafe will check with the provider again");
    expect(s.calls).toHaveLength(2);

    // After it, nothing can check any more.
    now = T0 + DAY + 1000;
    const after = expectStatus(await guard.execute(req(s.dispatch, base)), "uncertain");
    expect(after.reason).toBe("no_automatic_check");
    const actions = after.nextActions.join(" ");
    expect(actions).not.toContain("will check");
    expect(actions).toContain("cannot check this action with the provider any more");
    expect(actions).toContain("A person should check with the provider");
    expect(actions).toContain(`ops resolve for operation ${id}`);
    // The same plain refusal text, with the exact commands.
    expect(after.message).toContain(`retrysafe ops resolve ${id} --confirmed --note`);
    expect(after.message).toContain(`retrysafe ops resolve ${id} --not-executed --note`);
    expect(s.calls).toHaveLength(2);
  });

  it("R4-9 a read-only check that can still ask keeps the promise to check again, even after the key lifetime", async () => {
    const s = scripted(ambiguous);
    const id = newOperationId();
    const strategies = [
      replayStrategy(),
      listScanStrategy(() => ({ kind: "unknown", reason: "list is behind" })),
    ];
    const base = { operationId: id, strategies, keyTtlMs: DAY };
    expectStatus(await guard.execute(req(s.dispatch, { ...base, strategies: [] })), "uncertain");
    now = T0 + DAY + 1000;
    const result = expectStatus(await guard.execute(req(s.dispatch, base)), "uncertain");
    expect(result.reason).toBe("inconclusive");
    expect(result.nextActions.join(" ")).toContain("RetrySafe will check with the provider again");
  });

  it("refuses a replay after the key lifetime and ends unresolved once the checking deadline passed", async () => {
    const s = scripted(ambiguous, success("dup"));
    const id = newOperationId();
    const base = {
      operationId: id,
      strategies: [replayStrategy()],
      keyTtlMs: DAY,
      reconcileDeadline: new Date(T0 + DAY).toISOString(),
    };
    expectStatus(await guard.execute(req(s.dispatch, { ...base, strategies: [] })), "uncertain");
    now = T0 + DAY + 1000;
    const result = expectStatus(await guard.execute(req(s.dispatch, base)), "uncertain");
    expect(result.nextActions.join(" ")).toContain("permanently unknown");
    expect(s.calls).toHaveLength(1);
    expect(ledger.get(id)).toMatchObject({ state: "RECONCILED", outcome: "unresolved" });
  });

  it("refuses a replay inside the safety margin but keeps the operation recoverable", async () => {
    const s = scripted(ambiguous, success("ch_1"));
    const id = newOperationId();
    const base = { operationId: id, keyTtlMs: DAY };
    expectStatus(await guard.execute(req(s.dispatch, { ...base, strategies: [] })), "uncertain");
    now = T0 + DAY - 60_000;
    expectStatus(
      await guard.execute(req(s.dispatch, { ...base, strategies: [replayStrategy()] })),
      "uncertain",
    );
    expect(s.calls).toHaveLength(1);
    expect(stateOf(id)).toBe("UNCERTAIN");
  });

  it("replays inside the key lifetime and recovers the original result", async () => {
    const s = scripted(ambiguous, success("ch_1"));
    const id = newOperationId();
    const base = { operationId: id, keyTtlMs: DAY };
    expectStatus(await guard.execute(req(s.dispatch, { ...base, strategies: [] })), "uncertain");
    now = T0 + DAY / 2;
    const result = expectStatus(
      await guard.execute(req(s.dispatch, { ...base, strategies: [replayStrategy()] })),
      "confirmed",
    );
    expect(result.receipt).toEqual(receipt("ch_1"));
    expect(s.calls).toHaveLength(2);
  });

  it("records each reconciliation pass", async () => {
    const s = scripted(ambiguous);
    const id = newOperationId();
    const scan = listScanStrategy(() => ({ kind: "unknown", reason: "lag" }));
    await guard.execute(req(s.dispatch, { operationId: id, strategies: [scan] }));
    await guard.execute(req(s.dispatch, { operationId: id, strategies: [scan] }));
    const reconciling = ledger.events(id).filter((e) => e.to === "RECONCILING");
    expect(reconciling).toHaveLength(2);
  });
});

describe("guard.reconcile (manual resolution)", () => {
  async function uncertainOp(classification: Classification, keyTtlMs?: number) {
    const id = newOperationId();
    const s = scripted(ambiguous);
    await guard.execute(
      req(s.dispatch, {
        operationId: id,
        classification,
        ...(keyTtlMs === undefined ? {} : { keyTtlMs }),
      }),
    );
    expect(stateOf(id)).toBe("UNCERTAIN");
    return id;
  }

  it("confirms a fail-closed operation from a list scan without sending anything", async () => {
    const id = await uncertainOp(failClosed);
    const s = scripted(success("dup"));
    const result = expectStatus(
      await guard.reconcile(
        id,
        ARGS,
        [listScanStrategy(() => ({ kind: "match", receipt: receipt("ch_9") }))],
        s.dispatch,
      ),
      "confirmed",
    );
    expect(result).toMatchObject({ deduplicated: true, receipt: receipt("ch_9") });
    expect(s.calls).toHaveLength(0);
    expect(ledger.get(id)?.outcome).toBe("confirmed");
  });

  it("never re-dispatches a fail-closed operation, even on not_executed", async () => {
    const id = await uncertainOp(failClosed);
    const s = scripted(success("dup"));
    const result = await guard.reconcile(
      id,
      ARGS,
      [listScanStrategy(() => ({ kind: "no_match" }))],
      s.dispatch,
    );
    expect(expectStatus(result, "uncertain").reason).toBe("not_executed_unverified");
    expect(s.calls).toHaveLength(0);
    expect(ledger.get(id)).toMatchObject({ state: "RECONCILED", outcome: "not_executed" });
  });

  it("re-dispatches a reuse_key operation once on not_executed, inside the key lifetime", async () => {
    const id = await uncertainOp(reuseKey, DAY);
    const s = scripted(success("ch_2"));
    const result = expectStatus(
      await guard.reconcile(id, ARGS, [listScanStrategy(() => ({ kind: "no_match" }))], s.dispatch),
      "confirmed",
    );
    expect(result.deduplicated).toBe(false);
    expect(s.calls).toHaveLength(1);
  });

  it("never re-dispatches a reconcile_first operation on not_executed, even inside the key lifetime", async () => {
    const id = await uncertainOp(reconcileFirst, DAY);
    const s = scripted(success("dup"));
    const result = expectStatus(
      await guard.reconcile(id, ARGS, [listScanStrategy(() => ({ kind: "no_match" }))], s.dispatch),
      "uncertain",
    );
    expect(result.reason).toBe("not_executed_unverified");
    expect(s.calls).toHaveLength(0);
    // A same-ID retry inside the key lifetime does not send either.
    expectStatus(
      await guard.execute(req(s.dispatch, { operationId: id, classification: reconcileFirst })),
      "uncertain",
    );
    expect(s.calls).toHaveLength(0);
  });

  it("with no strategies leaves the operation UNCERTAIN", async () => {
    const id = await uncertainOp(failClosed);
    expectStatus(await guard.reconcile(id, ARGS, [], scripted().dispatch), "uncertain");
    expect(stateOf(id)).toBe("UNCERTAIN");
  });

  it("refuses different arguments and unknown IDs", async () => {
    const id = await uncertainOp(failClosed);
    const mismatch = await rejection(
      guard.reconcile(id, { ...ARGS, amount: 1 }, [], scripted().dispatch),
    );
    expect(mismatch.code).toBe("idempotency_key_conflict");
    const unknown = await rejection(
      guard.reconcile(newOperationId(), ARGS, [], scripted().dispatch),
    );
    expect(unknown.code).toBe("retrysafe.illegal_transition");
  });

  it("reports an already-resolved operation without acting", async () => {
    const s = scripted(success("ch_1"));
    const id = newOperationId();
    await guard.execute(req(s.dispatch, { operationId: id }));
    const result = expectStatus(
      await guard.reconcile(id, ARGS, [], scripted().dispatch),
      "confirmed",
    );
    expect(result.deduplicated).toBe(true);

    const failed = scripted({ kind: "rejected", error: "no", result: null });
    const failedId = newOperationId();
    await guard.execute(req(failed.dispatch, { operationId: failedId }));
    expectStatus(await guard.reconcile(failedId, ARGS, [], scripted().dispatch), "failed_safe");
  });

  it("throws in_progress for a DISPATCHED operation", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const id = newOperationId();
    const first = guard.execute(
      req(
        async () => {
          await held;
          return success("ch_1");
        },
        { operationId: id },
      ),
    );
    const error = await rejection(guard.reconcile(id, ARGS, [], scripted().dispatch));
    expect(error.code).toBe("idempotency_key_in_progress");
    release();
    await first;
  });
});

describe("re-issue detection (no operation ID)", () => {
  it("reuses an open operation with the same server, tool and arguments", async () => {
    const s = scripted(ambiguous, success("dup"));
    const first = await guard.execute(req(s.dispatch, { classification: failClosed }));
    const again = await guard.execute(req(s.dispatch, { classification: failClosed }));
    expect(again.operationId).toBe(first.operationId);
    expectStatus(again, "uncertain");
    expect(s.calls).toHaveLength(1);
  });

  it("reuses an operation that is still DISPATCHED by throwing in_progress", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = guard.execute(
      req(async () => {
        await held;
        return success("ch_1");
      }),
    );
    const s = scripted(success("dup"));
    const error = await rejection(guard.execute(req(s.dispatch)));
    expect(error.code).toBe("idempotency_key_in_progress");
    expect(s.calls).toHaveLength(0);
    release();
    await first;
  });

  it("honours a custom window", async () => {
    const short = createGuard({ ledger, serverId: "srv", clock, reissueWindowMs: 1000 });
    const s = scripted(ambiguous, success("ch_2"));
    const first = await short.execute(req(s.dispatch, { classification: failClosed }));
    now = T0 + 1001;
    const later = await short.execute(req(s.dispatch, { classification: failClosed }));
    expect(later.operationId).not.toBe(first.operationId);
  });

  it("does not match other tools, other arguments or other servers", async () => {
    const s = scripted(ambiguous, ambiguous, ambiguous, ambiguous);
    const a = await guard.execute(req(s.dispatch, { classification: failClosed }));
    const otherTool = await guard.execute(
      req(s.dispatch, { classification: failClosed, toolName: "refund" }),
    );
    const otherArgs = await guard.execute(
      req(s.dispatch, { classification: failClosed, args: { ...ARGS, amount: 1 } }),
    );
    const otherServer = await createGuard({ ledger, serverId: "other", clock }).execute(
      req(s.dispatch, { classification: failClosed }),
    );
    const ids = new Set([a, otherTool, otherArgs, otherServer].map((r) => r.operationId));
    expect(ids.size).toBe(4);
  });

  it("does not match a finished operation, so a deliberate repeat is a new action", async () => {
    const s = scripted(success("ch_1"), success("ch_2"));
    const a = await guard.execute(req(s.dispatch));
    const b = await guard.execute(req(s.dispatch));
    expect(a.operationId).not.toBe(b.operationId);
  });

  it("an explicit operation ID is never redirected to another operation", async () => {
    const s = scripted(ambiguous, success("ch_2"));
    const open = await guard.execute(req(s.dispatch, { classification: failClosed }));
    const explicit = await guard.execute(
      req(s.dispatch, { classification: failClosed, operationId: newOperationId() }),
    );
    expect(explicit.operationId).not.toBe(open.operationId);
    expectStatus(explicit, "confirmed");
  });
});

describe("re-issue without an operation ID", () => {
  it("keeps blocking an identical no-ID call while the first is uncertain, at any age", async () => {
    const s = scripted(ambiguous, success("dup"));
    const first = expectStatus(
      await guard.execute(req(s.dispatch, { classification: failClosed })),
      "uncertain",
    );
    now = T0 + 30 * 24 * 60 * 60 * 1000;
    const again = expectStatus(
      await guard.execute(req(s.dispatch, { classification: failClosed })),
      "uncertain",
    );
    expect(again.operationId).toBe(first.operationId);
    expect(s.calls).toHaveLength(1);
  });

  it("keeps blocking an identical no-ID call after the first is reconciled as unresolved", async () => {
    const s = scripted(ambiguous, success("dup"));
    const deadline = new Date(T0 + 1000).toISOString();
    const first = expectStatus(
      await guard.execute(req(s.dispatch, { reconcileDeadline: deadline })),
      "uncertain",
    );
    now = T0 + 5000;
    expectStatus(
      await guard.execute(req(s.dispatch, { operationId: first.operationId })),
      "uncertain",
    );
    expect(ledger.get(first.operationId)).toMatchObject({
      state: "RECONCILED",
      outcome: "unresolved",
    });
    const again = expectStatus(await guard.execute(req(s.dispatch)), "uncertain");
    expect(again.operationId).toBe(first.operationId);
    expect(s.calls).toHaveLength(1);
  });

  it("lets a caller opt into a finite window, after which a no-ID call is a new operation", async () => {
    const windowed = createGuard({ ledger, serverId: "srv", clock, reissueWindowMs: 60_000 });
    const s = scripted(ambiguous, success("ch_2"));
    const first = expectStatus(
      await windowed.execute(req(s.dispatch, { classification: failClosed })),
      "uncertain",
    );
    now = T0 + 120_000;
    const second = expectStatus(
      await windowed.execute(req(s.dispatch, { classification: failClosed })),
      "confirmed",
    );
    expect(second.operationId).not.toBe(first.operationId);
  });

  it("still lets an explicit new operation ID through while another is uncertain", async () => {
    const s = scripted(ambiguous, success("ch_2"));
    expectStatus(await guard.execute(req(s.dispatch, { classification: failClosed })), "uncertain");
    const explicit = newOperationId();
    expectStatus(
      await guard.execute(req(s.dispatch, { operationId: explicit, classification: failClosed })),
      "confirmed",
    );
  });
});
