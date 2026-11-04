/**
 * Resolving an operation by hand (by a person): what can be resolved, what is refused, what is
 * recorded, and what the guard does afterwards. Resolving never sends: `resolveByHand` takes a
 * ledger and nothing else, and every test here that counts sends counts zero during it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGuard, type Guard, type GuardDispatch, type GuardRequest } from "../src/guard.js";
import { type Ledger, openLedger } from "../src/ledger.js";
import { listScanStrategy } from "../src/reconciler.js";
import {
  isTrustedNotExecuted,
  type ResolveRefusalKind,
  ResolveRefusedError,
  resolveByHand,
} from "../src/resolve.js";
import { transition } from "../src/state-machine.js";
import type {
  Classification,
  DispatchOutcome,
  OperationRecord,
  OperationState,
} from "../src/types.js";
import { RetrySafeError } from "../src/types.js";

const T0 = Date.parse("2026-10-12T12:00:00.000Z");
let now = T0;
const clock = () => new Date(now);

const base = {
  mutating: true,
  effectClass: "reversible",
  carrier: "none",
  source: "profile",
  trustLevel: "VERIFIED",
} as const;
const failClosed: Classification = { ...base, policy: "fail_closed", source: "default" };
const reconcileFirst: Classification = { ...base, policy: "reconcile_first" };
const reuseKey: Classification = { ...base, policy: "reuse_key", carrier: "http_header" };

const ARGS = { amount: 500, currency: "usd" } as const;
const ambiguous: DispatchOutcome = { kind: "ambiguous", error: "response lost" };
const ok = (id: string): DispatchOutcome => ({
  kind: "success",
  result: { id },
  receipt: { field: "id", value: id, observedAt: new Date(T0).toISOString() },
});

/** A dispatcher that plays back outcomes in order and counts every send. */
function scripted(...outcomes: DispatchOutcome[]) {
  let sends = 0;
  const queue = [...outcomes];
  const dispatch: GuardDispatch = async () => {
    sends += 1;
    return queue.shift() ?? { kind: "rejected", error: "unscripted", result: null };
  };
  return {
    dispatch,
    get sends() {
      return sends;
    },
  };
}

let dir: string;
let ledger: Ledger;
let guard: Guard;

beforeEach(() => {
  now = T0;
  dir = mkdtempSync(join(tmpdir(), "retrysafe-resolve-"));
  ledger = openLedger(join(dir, "ledger.db"));
  guard = createGuard({ ledger, serverId: "srv", clock });
});

afterEach(() => {
  ledger.close();
  rmSync(dir, { recursive: true, force: true });
});

function request(
  dispatch: GuardDispatch,
  extra: Partial<GuardRequest> = {},
  classification: Classification = failClosed,
): GuardRequest {
  return { toolName: "create_charge", args: ARGS, classification, dispatch, ...extra };
}

/** A fail-closed charge whose reply was lost: UNCERTAIN. */
async function uncertainOperation(
  extra: Partial<GuardRequest> = {},
  classification: Classification = failClosed,
): Promise<{ operationId: string; sends: () => number }> {
  const sender = scripted(ambiguous);
  const result = await guard.execute(request(sender.dispatch, extra, classification));
  expect(result.status).toBe("uncertain");
  expect(ledger.get(result.operationId)?.state).toBe("UNCERTAIN");
  return { operationId: result.operationId, sends: () => sender.sends };
}

const resolveInput = (operationId: string, resolution: "confirmed" | "not_executed") => ({
  operationId,
  resolution,
  note: "checked the dashboard",
  by: "alice",
  at: new Date(T0 + 1000).toISOString(),
});

function refusal(fn: () => unknown): ResolveRefusedError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ResolveRefusedError) return error;
    throw error;
  }
  throw new Error("expected a ResolveRefusedError");
}

describe("resolving by hand: what it records", () => {
  it("R01 confirmed: RECONCILED(confirmed) with the note, who and when, and an event saying so", async () => {
    const { operationId } = await uncertainOperation();
    const { record } = resolveByHand(ledger, resolveInput(operationId, "confirmed"));
    expect(record).toMatchObject({ state: "RECONCILED", outcome: "confirmed" });
    expect(record.manualResolution).toEqual({
      resolution: "confirmed",
      note: "checked the dashboard",
      by: "alice",
      at: new Date(T0 + 1000).toISOString(),
    });
    const last = ledger.events(operationId).at(-1);
    expect(last).toMatchObject({ from: "UNCERTAIN", to: "RECONCILED", outcome: "confirmed" });
    expect(last?.reason).toContain("alice");
    expect(last?.reason).toContain("checked the dashboard");
    // Confirmed by hand is trusted like any confirmed operation: it no longer blocks.
    expect(isTrustedNotExecuted(record)).toBe(false);
    expect(
      ledger.findOpen("srv", "create_charge", record.argumentHash, "", new Date(T0).toISOString()),
    ).toBeNull();
  });

  it("R02 not executed: RECONCILED(not_executed), trusted, and the note is kept", async () => {
    const { operationId } = await uncertainOperation();
    const { record } = resolveByHand(ledger, resolveInput(operationId, "not_executed"));
    expect(record).toMatchObject({ state: "RECONCILED", outcome: "not_executed" });
    expect(isTrustedNotExecuted(record)).toBe(true);
    expect(record.manualResolution?.note).toBe("checked the dashboard");
  });

  it("R03 it never sends: the dispatcher is not even reachable from the resolver", async () => {
    const { operationId, sends } = await uncertainOperation();
    expect(sends()).toBe(1);
    resolveByHand(ledger, resolveInput(operationId, "confirmed"));
    expect(sends()).toBe(1);
    expect(ledger.attempts(operationId)).toHaveLength(1);
  });

  it("R04 the note is trimmed, and a missing user falls back to a plain word", async () => {
    const { operationId } = await uncertainOperation();
    const { record } = resolveByHand(ledger, {
      ...resolveInput(operationId, "confirmed"),
      note: "  looked at the dashboard  ",
      by: "  ",
    });
    expect(record.manualResolution).toMatchObject({
      note: "looked at the dashboard",
      by: "unknown user",
    });
  });
});

describe("resolving by hand: what can be resolved", () => {
  const DAY = 86_400_000;
  const noRecord = [listScanStrategy(() => ({ kind: "no_match" }))];

  /** RECONCILED(unresolved): the checking deadline passed with nothing to ask. */
  async function unresolvedOperation(amount: number): Promise<string> {
    const args = { amount };
    const first = await guard.execute(
      request(scripted(ambiguous).dispatch, { args }, reconcileFirst),
    );
    const past = new Date(T0 - 1000).toISOString();
    await guard.execute(
      request(scripted().dispatch, { args, reconcileDeadline: past }, reconcileFirst),
    );
    expect(ledger.get(first.operationId)).toMatchObject({
      state: "RECONCILED",
      outcome: "unresolved",
    });
    return first.operationId;
  }

  /** RECONCILED(not_executed) from a read-only check alone: not trusted. */
  async function untrustedNotExecuted(amount: number): Promise<string> {
    const args = { amount };
    const first = await guard.execute(
      request(scripted(ambiguous).dispatch, { args }, reconcileFirst),
    );
    const checked = await guard.execute({
      ...request(scripted().dispatch, { args }, reconcileFirst),
      strategies: noRecord,
    });
    expect(checked.status).toBe("uncertain");
    const record = ledger.get(first.operationId);
    expect(record).toMatchObject({ state: "RECONCILED", outcome: "not_executed" });
    expect(isTrustedNotExecuted(record as OperationRecord)).toBe(false);
    return first.operationId;
  }

  /** FAILED_SAFE behind an ambiguous send: the check found nothing, and the re-send was rejected. */
  async function failedSafeAfterAmbiguous(amount: number): Promise<string> {
    const args = { amount };
    const first = await guard.execute(
      request(scripted(ambiguous).dispatch, { args, keyTtlMs: DAY }, reuseKey),
    );
    const rejected: DispatchOutcome = { kind: "rejected", error: "declined", result: null };
    await guard.execute({
      ...request(scripted(rejected).dispatch, { args, keyTtlMs: DAY }, reuseKey),
      strategies: noRecord,
    });
    expect(ledger.get(first.operationId)?.state).toBe("FAILED_SAFE");
    return first.operationId;
  }

  it("R05 UNCERTAIN, RECONCILED(unresolved), untrusted RECONCILED(not_executed) and FAILED_SAFE after an ambiguous send can all be resolved", async () => {
    const uncertain = (await uncertainOperation({ args: { amount: 1 } })).operationId;
    const unresolved = await unresolvedOperation(2);
    const untrusted = await untrustedNotExecuted(3);
    const failedSafe = await failedSafeAfterAmbiguous(4);
    for (const [operationId, resolution] of [
      [uncertain, "confirmed"],
      [unresolved, "not_executed"],
      [untrusted, "confirmed"],
      [failedSafe, "not_executed"],
    ] as const) {
      const { record } = resolveByHand(ledger, resolveInput(operationId, resolution));
      expect(record).toMatchObject({ state: "RECONCILED", outcome: resolution });
      expect(record.manualResolution?.resolution).toBe(resolution);
    }
  });

  it("R06 a plain safe failure, where nothing was ever in doubt, is refused", async () => {
    const never = await guard.execute(
      request(async () => ({ kind: "not_sent", error: "connection refused" }), {
        args: { amount: 9 },
      }),
    );
    expect(ledger.get(never.operationId)?.state).toBe("FAILED_SAFE");
    const error = refusal(() =>
      resolveByHand(ledger, resolveInput(never.operationId, "confirmed")),
    );
    expect(error.kind).toBe("already_known");
    expect(error.message).toContain("did not happen");
  });
});

describe("resolving by hand: refusals", () => {
  it("R07 a missing or blank note is refused and nothing changes", async () => {
    const { operationId } = await uncertainOperation();
    for (const note of ["", "   "]) {
      const error = refusal(() =>
        resolveByHand(ledger, { ...resolveInput(operationId, "confirmed"), note }),
      );
      expect(error.kind).toBe("missing_note");
      expect(error.message).toContain("A note is required");
    }
    expect(ledger.get(operationId)?.state).toBe("UNCERTAIN");
  });

  it("R07b the placeholder note from the printed command is refused and nothing changes", async () => {
    const { operationId } = await uncertainOperation();
    for (const note of ["<describe what you checked with the provider>", "what you checked"]) {
      const error = refusal(() =>
        resolveByHand(ledger, { ...resolveInput(operationId, "confirmed"), note }),
      );
      expect(error.kind).toBe("placeholder_note");
      expect(error.message).toContain("still the placeholder");
    }
    expect(ledger.get(operationId)?.state).toBe("UNCERTAIN");
  });

  it("R07c stand-in notes are refused as placeholders, in any case and with any punctuation", async () => {
    const { operationId } = await uncertainOperation();
    const standIns = [
      "what you checked",
      "Describe what you checked with the provider",
      "describe what you checked with the provider.",
      "todo",
      "TODO",
      "TBD!",
      "tbd",
      "n/a",
      "N/A.",
      "na",
      "none",
      "None.",
      "x",
      "  X  ",
      "test",
      "Test...",
      "what you checked.",
    ];
    for (const note of standIns) {
      const error = refusal(() =>
        resolveByHand(ledger, { ...resolveInput(operationId, "confirmed"), note }),
      );
      expect(error.kind, note).toBe("placeholder_note");
      expect(error.message).toContain("still the placeholder");
    }
    expect(ledger.get(operationId)?.state).toBe("UNCERTAIN");
    expect(ledger.get(operationId)?.manualResolution ?? null).toBeNull();
  });

  it("R07d a note shorter than 12 characters once cleaned up is refused; 12 is accepted", async () => {
    const { operationId } = await uncertainOperation();
    for (const note of ["ok", "checked", "!!!checked!!!", "yes... done.", "no refund"]) {
      const error = refusal(() =>
        resolveByHand(ledger, { ...resolveInput(operationId, "confirmed"), note }),
      );
      expect(error.kind, note).toBe("note_too_short");
      expect(error.message).toContain("too short");
    }
    expect(ledger.get(operationId)?.state).toBe("UNCERTAIN");
    // "looked it up" is exactly 12 characters.
    const { record } = resolveByHand(ledger, {
      ...resolveInput(operationId, "confirmed"),
      note: "looked it up",
    });
    expect(record.manualResolution?.note).toBe("looked it up");
  });

  it("R08 an unknown ID is refused in plain words", () => {
    const error = refusal(() => resolveByHand(ledger, resolveInput("no-such-op", "confirmed")));
    expect(error.kind).toBe("unknown_operation");
    expect(error.message).toContain("There is no operation no-such-op");
    expect(error.message).toContain("retrysafe ops list");
  });

  it("R09 an outcome that is already known is refused, for every known state", async () => {
    const expectRefused = (operationId: string, text: string) => {
      const error = refusal(() => resolveByHand(ledger, resolveInput(operationId, "confirmed")));
      expect(error.kind).toBe("already_known");
      expect(error.message).toContain(text);
    };

    // CONFIRMED.
    const sender = scripted(ok("ch_1"));
    const done = await guard.execute(request(sender.dispatch, { args: { amount: 1 } }));
    expect(ledger.get(done.operationId)?.state).toBe("CONFIRMED");
    expectRefused(done.operationId, "already happened");

    // Confirmed by hand, and not executed by hand (trusted).
    const a = await uncertainOperation({ args: { amount: 2 } });
    resolveByHand(ledger, resolveInput(a.operationId, "confirmed"));
    expectRefused(a.operationId, "already resolved by hand as happened, by alice");
    const b = await uncertainOperation({ args: { amount: 3 } });
    resolveByHand(ledger, resolveInput(b.operationId, "not_executed"));
    expectRefused(b.operationId, "already resolved by hand as not happened, by alice");

    // PLANNED, never sent.
    ledger.plan({
      operationId: "op-planned",
      serverId: "srv",
      toolName: "create_charge",
      argumentHash: "h",
      classification: failClosed,
    });
    expectRefused("op-planned", "never sent");

    // COMPENSATED.
    const c = await guard.execute(request(scripted(ok("ch_2")).dispatch, { args: { amount: 4 } }));
    ledger.apply(
      transition({
        operationId: c.operationId,
        from: "CONFIRMED",
        fromOutcome: null,
        to: "COMPENSATED",
        attempt: 1,
        reason: "refunded",
        at: new Date(T0 + 5).toISOString(),
      }),
    );
    expectRefused(c.operationId, "then undone");
  });

  it("R10 an operation still running is refused; the person is told how to clear a cut-off one", () => {
    ledger.plan({
      operationId: "op-running",
      serverId: "srv",
      toolName: "create_charge",
      argumentHash: "h",
      classification: failClosed,
    });
    ledger.apply(
      transition({
        operationId: "op-running",
        from: "PLANNED",
        fromOutcome: null,
        to: "DISPATCHED",
        attempt: 0,
        reason: "dispatch",
        at: new Date(T0 + 1).toISOString(),
      }),
    );
    const error = refusal(() => resolveByHand(ledger, resolveInput("op-running", "confirmed")));
    expect(error.kind).toBe("still_running");
    expect(error.message).toContain("marks cut-off actions as uncertain");
    expect(ledger.get("op-running")?.state).toBe<OperationState>("DISPATCHED");
  });

  it("R11 a note over the limit is refused", async () => {
    const { operationId } = await uncertainOperation();
    const error = refusal(() =>
      resolveByHand(ledger, { ...resolveInput(operationId, "confirmed"), note: "x".repeat(2001) }),
    );
    expect(error.kind satisfies ResolveRefusalKind).toBe("note_too_long");
  });
});

describe("after resolving: what the guard does", () => {
  it("R12 confirmed by hand: an identical call with no operation ID is a new action and is sent (kill-rule check)", async () => {
    const first = await uncertainOperation();
    resolveByHand(ledger, resolveInput(first.operationId, "confirmed"));
    const sender = scripted(ok("ch_new"));
    const second = await guard.execute(request(sender.dispatch));
    expect(second.status).toBe("confirmed");
    expect(second.operationId).not.toBe(first.operationId);
    expect(sender.sends).toBe(1);
  });

  it("R13 not executed by hand: a retry with the same ID sends exactly once, even on a tool with no key", async () => {
    const first = await uncertainOperation({ operationId: "op-hand" });
    resolveByHand(ledger, resolveInput("op-hand", "not_executed"));
    const sender = scripted(ok("ch_1"));
    const retry = await guard.execute(request(sender.dispatch, { operationId: "op-hand" }));
    expect(retry.status).toBe("confirmed");
    expect(sender.sends).toBe(1);
    expect(first.operationId).toBe("op-hand");
    // A third call with the same ID is a repeat answer, not a second send.
    const again = await guard.execute(request(sender.dispatch, { operationId: "op-hand" }));
    expect(again.status).toBe("confirmed");
    expect(sender.sends).toBe(1);
    // The trust is spent when the retry is sent; the history keeps the note.
    expect(ledger.get("op-hand")?.manualResolution).toBeNull();
    expect(ledger.events("op-hand").some((e) => e.reason.includes("checked the dashboard"))).toBe(
      true,
    );
  });

  it("R14 not executed by hand: a retry with no ID is matched to it and sends once", async () => {
    const first = await uncertainOperation();
    resolveByHand(ledger, resolveInput(first.operationId, "not_executed"));
    const sender = scripted(ok("ch_1"));
    const retry = await guard.execute(request(sender.dispatch));
    expect(retry.status).toBe("confirmed");
    expect(retry.operationId).toBe(first.operationId);
    expect(sender.sends).toBe(1);
  });

  it("R15 an untrusted finding is not enough: without a hand resolution the retry is still refused", async () => {
    const first = await uncertainOperation({ operationId: "op-untrusted" });
    const sender = scripted(ok("ch_1"));
    const retry = await guard.execute(request(sender.dispatch, { operationId: "op-untrusted" }));
    expect(retry.status).toBe("uncertain");
    expect(sender.sends).toBe(0);
    expect(first.operationId).toBe("op-untrusted");
  });

  it("R16 a hand 'not executed' that is then sent and lost again blocks again, with the new refusal", async () => {
    const first = await uncertainOperation({ operationId: "op-again" });
    resolveByHand(ledger, resolveInput(first.operationId, "not_executed"));
    const second = await guard.execute(
      request(scripted(ambiguous).dispatch, { operationId: "op-again" }),
    );
    expect(second.status).toBe("uncertain");
    if (second.status === "uncertain") {
      expect(second.message).toContain("retrysafe ops resolve op-again --confirmed");
      expect(second.message).toContain("may or may not have happened");
    }
    // Blocked, not trusted any more: a retry sends nothing.
    const sender = scripted(ok("ch_1"));
    const third = await guard.execute(request(sender.dispatch, { operationId: "op-again" }));
    expect(third.status).toBe("uncertain");
    expect(sender.sends).toBe(0);
  });

  it("R17 a blocked identical call with no ID is told the exact resolve command", async () => {
    const first = await uncertainOperation();
    const sender = scripted(ok("ch_1"));
    const blocked = await guard.execute(request(sender.dispatch));
    expect(sender.sends).toBe(0);
    expect(blocked.status).toBe("uncertain");
    if (blocked.status !== "uncertain") return;
    expect(blocked.operationId).toBe(first.operationId);
    expect(blocked.message).toContain(
      `retrysafe ops resolve ${first.operationId} --confirmed --note "<describe what you checked with the provider>"`,
    );
    expect(blocked.message).toContain(
      `retrysafe ops resolve ${first.operationId} --not-executed --note "<describe what you checked with the provider>"`,
    );
    expect(blocked.message).toContain("new operation ID");
    expect(blocked.message).toContain("Nothing was sent.");
    expect(blocked.nextActions.join("\n")).toContain(
      `ops resolve ${first.operationId} --confirmed`,
    );
  });
});

describe("the ledger enforces the same rules", () => {
  it("R18 a hand move is refused without a hand resolution, and a hand resolution is refused on other moves", async () => {
    const { operationId } = await uncertainOperation();
    const attempt = ledger.get(operationId)?.attempt ?? 1;
    const handEvent = transition({
      operationId,
      from: "UNCERTAIN",
      fromOutcome: null,
      to: "RECONCILED",
      outcome: "confirmed",
      attempt,
      reason: "by hand",
      manual: true,
    });
    // The same event with no resolution attached is the automatic table's UNCERTAIN -> RECONCILED,
    // which only allows unresolved.
    expect(() => ledger.apply(handEvent)).toThrow(RetrySafeError);
    // A resolution that disagrees with the event's outcome.
    expect(() =>
      ledger.apply(handEvent, {
        manualResolution: { resolution: "not_executed", note: "n", by: "b", at: handEvent.at },
      }),
    ).toThrow(RetrySafeError);
    expect(ledger.get(operationId)?.state).toBe("UNCERTAIN");
  });

  it("R19 resolving an operation already resolved by hand as not executed is refused at the ledger", async () => {
    const { operationId } = await uncertainOperation();
    resolveByHand(ledger, resolveInput(operationId, "not_executed"));
    const record = ledger.get(operationId);
    const event = transition({
      operationId,
      from: "RECONCILED",
      fromOutcome: "not_executed",
      to: "RECONCILED",
      outcome: "confirmed",
      attempt: record?.attempt ?? 1,
      reason: "again",
      manual: true,
    });
    expect(() =>
      ledger.apply(event, {
        manualResolution: { resolution: "confirmed", note: "n", by: "b", at: event.at },
      }),
    ).toThrow(RetrySafeError);
  });

  it("R20 the hand resolution survives closing and reopening the ledger", async () => {
    const { operationId } = await uncertainOperation();
    resolveByHand(ledger, resolveInput(operationId, "confirmed"));
    const path = ledger.path;
    ledger.close();
    ledger = openLedger(path);
    expect(ledger.get(operationId)?.manualResolution).toMatchObject({
      resolution: "confirmed",
      by: "alice",
    });
  });
});
