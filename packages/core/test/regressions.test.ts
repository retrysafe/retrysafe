/**
 * Milestone one regression tests, unit level. Each test failed before its
 * fix. They use only names that exist in both the old and the new code, so this file
 * runs unchanged against the old code to prove it. The cross-component probes against a
 * provider that forgets keys after 24 hours are in tests/acceptance/milestone-one-regressions.ts.
 * The second describe block holds the unit-level reproductions of a later review; each failed
 * before its fix. The third holds those of the next review; U21 to U24 failed before theirs. U25
 * and U26 document behaviour that was already right (the in-process monotonic catch, and the
 * safe accepted limit of a future-dated write), so they pass on both. The fourth holds
 * those of the review after that; U30 to U33 failed before their fix.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createGuard,
  type DispatchContext,
  type Guard,
  type GuardDispatch,
  type GuardOptions,
} from "../src/guard.js";
import { type Ledger, openLedger, type PlanInput } from "../src/ledger.js";
import { argumentHash, newOperationId } from "../src/operation-id.js";
import { listScanStrategy, replayStrategy } from "../src/reconciler.js";
import { resendDecision } from "../src/resend.js";
import { parseInstant } from "../src/time.js";
import type { Classification, DispatchOutcome } from "../src/types.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-10-11T12:00:00.000Z");
const ARGS = { amount: 500, currency: "usd" } as const;
const NO_ZONE = "2026-10-12T12:00:00";

const reuseKey: Classification = {
  mutating: true,
  effectClass: "reversible",
  policy: "reuse_key",
  carrier: "http_header",
  source: "profile",
  trustLevel: "VERIFIED",
};

let now = T0;
let dir: string;
let ledger: Ledger;
let guard: Guard;

beforeEach(() => {
  now = T0;
  dir = mkdtempSync(join(tmpdir(), "retrysafe-regressions-"));
  ledger = openLedger(join(dir, "ledger.db"));
  guard = createGuard({ ledger, serverId: "srv", clock: () => new Date(now) });
});

afterEach(() => {
  ledger.close();
  rmSync(dir, { recursive: true, force: true });
});

/** First send: committed, reply lost. Every later send: success. Counts every send. */
function lostThenOk() {
  const calls: DispatchContext[] = [];
  const dispatch: GuardDispatch = async (ctx): Promise<DispatchOutcome> => {
    calls.push(ctx);
    return calls.length === 1
      ? { kind: "ambiguous", error: "response lost" }
      : { kind: "success", result: { id: "ch_x" }, receipt: null };
  };
  return { dispatch, calls };
}

function makeGuard(extra: Record<string, unknown>): Guard {
  return createGuard({
    ledger,
    serverId: "srv",
    clock: () => new Date(now),
    ...extra,
  } as GuardOptions);
}

describe("milestone one regressions, unit level: each failed before its fix", () => {
  it("U01 the guard rejects a not-a-number re-send margin", () => {
    expect(() => makeGuard({ resendMarginMs: Number.NaN })).toThrow(RangeError);
    expect(() => replayStrategy({ safetyMarginMs: Number.NaN })).toThrow(RangeError);
  });

  it("U02 the guard rejects a negative re-send margin", () => {
    expect(() => makeGuard({ resendMarginMs: -1 })).toThrow(RangeError);
    expect(() => replayStrategy({ safetyMarginMs: -1 })).toThrow(RangeError);
  });

  it("U03 a not-a-number or negative key lifetime is rejected, never silently ignored", async () => {
    for (const keyTtlMs of [Number.NaN, -DAY, Number.POSITIVE_INFINITY]) {
      const s = lostThenOk();
      await expect(
        guard.execute({
          operationId: newOperationId(),
          toolName: "create_charge",
          args: ARGS,
          classification: reuseKey,
          dispatch: s.dispatch,
          keyTtlMs,
        }),
      ).rejects.toThrow(RangeError);
      expect(s.calls).toHaveLength(0);
    }
  });

  it("U04 execute rejects a reconcile deadline with no time zone", async () => {
    const s = lostThenOk();
    await expect(
      guard.execute({
        operationId: newOperationId(),
        toolName: "create_charge",
        args: ARGS,
        classification: reuseKey,
        dispatch: s.dispatch,
        reconcileDeadline: NO_ZONE,
      }),
    ).rejects.toThrow(/time zone/);
    expect(s.calls).toHaveLength(0);
  });

  it("U05 a manual reconcile rejects a deadline with no time zone", async () => {
    const id = newOperationId();
    const s = lostThenOk();
    await guard.execute({
      operationId: id,
      toolName: "create_charge",
      args: ARGS,
      classification: reuseKey,
      dispatch: s.dispatch,
    });
    await expect(
      guard.reconcile(id, ARGS, [replayStrategy()], s.dispatch, { reconcileDeadline: NO_ZONE }),
    ).rejects.toThrow(/time zone/);
    expect(s.calls).toHaveLength(1);
    expect(ledger.get(id)?.state).toBe("UNCERTAIN");
  });

  it("U06 the ledger rejects a plan whose deadline has no time zone", () => {
    const input = {
      operationId: newOperationId(),
      serverId: "srv",
      toolName: "create_charge",
      argumentHash: argumentHash(ARGS),
      classification: reuseKey,
      // The new and the old name for the same input, so this runs against either.
      checkDeadline: NO_ZONE,
      reconcileDeadline: NO_ZONE,
    } as unknown as PlanInput;
    expect(() => ledger.plan(input)).toThrow(/time zone/);
    expect(ledger.get(input.operationId)).toBeNull();
  });

  it("U07 the clock reading earlier than the first send refuses a re-send", async () => {
    const id = newOperationId();
    const s = lostThenOk();
    const base = {
      operationId: id,
      toolName: "create_charge",
      args: ARGS,
      classification: reuseKey,
      dispatch: s.dispatch,
      keyTtlMs: DAY,
    };
    expect((await guard.execute({ ...base, strategies: [] })).status).toBe("uncertain");
    // The wall clock steps back an hour before the first send.
    now = T0 - HOUR;
    const result = await guard.execute({ ...base, strategies: [replayStrategy()] });
    expect(s.calls).toHaveLength(1);
    expect(result.status).toBe("uncertain");
    const last = ledger.events(id).at(-1);
    expect(last?.reason).toContain("earlier than the first send");
  });

  it("U08 the clock reading earlier than the ledger's last write refuses a re-send", async () => {
    const id = newOperationId();
    const s = lostThenOk();
    const base = {
      operationId: id,
      toolName: "create_charge",
      args: ARGS,
      classification: reuseKey,
      dispatch: s.dispatch,
      keyTtlMs: DAY,
    };
    expect((await guard.execute({ ...base, strategies: [] })).status).toBe("uncertain");
    now = T0 + 10 * HOUR;
    const lagging = listScanStrategy(() => ({ kind: "unknown", reason: "list lags" }));
    expect((await guard.execute({ ...base, strategies: [lagging] })).status).toBe("uncertain");
    // The wall clock steps back two hours: it now reads earlier than the last write.
    now = T0 + 8 * HOUR;
    const result = await guard.execute({ ...base, strategies: [replayStrategy()] });
    expect(s.calls).toHaveLength(1);
    expect(result.status).toBe("uncertain");
    expect(ledger.events(id).at(-1)?.reason).toContain("earlier than the last ledger write");
  });

  it("U09 a list-scan lookup has no dispatch function, in the types and at run time", async () => {
    const id = newOperationId();
    const s = lostThenOk();
    const base = {
      operationId: id,
      toolName: "create_charge",
      args: ARGS,
      classification: reuseKey,
      dispatch: s.dispatch,
      keyTtlMs: DAY,
    };
    await guard.execute({ ...base, strategies: [] });
    now = T0 + 3 * DAY;
    const sneaky = listScanStrategy(async (ctx) => {
      // @ts-expect-error: a read-only lookup has no dispatch function to call.
      await ctx.dispatch();
      return { kind: "match", receipt: null };
    });
    const result = await guard.execute({ ...base, strategies: [sneaky] });
    expect(s.calls).toHaveLength(1);
    expect(result.status).toBe("uncertain");
    expect(ledger.get(id)?.state).toBe("UNCERTAIN");
  });
});

describe("third review regressions, unit level: each failed on f8b0ffb", () => {
  it("U10 impossible dates are rejected, not rolled over into the next day or month", () => {
    for (const bad of [
      "2026-02-30T00:00:00Z",
      "2026-02-29T00:00:00Z",
      "2026-04-31T12:00:00Z",
      "2026-13-01T00:00:00Z",
      "2026-00-10T00:00:00Z",
      "2026-10-00T00:00:00Z",
      "2026-10-12T24:00:00Z",
      "2026-10-12T23:60:00Z",
      "2026-10-12T23:59:60Z",
      "2026-10-12T12:00:00+24:00",
      "2026-10-12T12:00:00+05:60",
    ]) {
      expect(() => parseInstant(bad, "deadline"), bad).toThrow(TypeError);
    }
    for (const good of [
      "2028-02-29T00:00:00Z",
      "2026-10-12T23:59:59.999Z",
      "2026-10-12T00:00Z",
      "2026-10-12T12:00:00+14:00",
      "2026-10-12T12:00:00.000-09:30",
    ]) {
      expect(parseInstant(good, "deadline"), good).toBe(Date.parse(good));
    }
  });

  it("U11 an impossible checking deadline is refused before anything is sent", async () => {
    const s = lostThenOk();
    await expect(
      guard.execute({
        operationId: newOperationId(),
        toolName: "create_charge",
        args: ARGS,
        classification: reuseKey,
        dispatch: s.dispatch,
        reconcileDeadline: "2026-02-30T00:00:00Z",
      }),
    ).rejects.toThrow(TypeError);
    expect(s.calls).toHaveLength(0);
  });

  it("U12 a clock earlier than the newest time written anywhere in the ledger refuses a re-send", () => {
    const record = {
      firstSentAt: new Date(T0).toISOString(),
      keyLifetimeEnd: new Date(T0 + DAY).toISOString(),
      updatedAt: new Date(T0).toISOString(),
    };
    const input = {
      record,
      nowMs: T0 + 2 * HOUR,
      marginMs: HOUR,
      ledgerHighWater: new Date(T0 + 3 * HOUR).toISOString(),
    };
    const decision = resendDecision(input);
    expect(decision.allowed).toBe(false);
    expect(decision.allowed ? "" : decision.reason).toContain("time already written in the ledger");
    expect(resendDecision({ ...input, nowMs: T0 + 3 * HOUR }).allowed).toBe(true);
  });

  it("U13 the ledger's high-water mark spans operations, never moves back and survives a reopen", () => {
    const plan = (id: string, at: number) =>
      ledger.plan({
        operationId: id,
        serverId: "srv",
        toolName: "create_charge",
        argumentHash: argumentHash({ id }),
        classification: reuseKey,
        at: new Date(at).toISOString(),
      });
    plan(newOperationId(), T0 + 5 * HOUR);
    plan(newOperationId(), T0 + HOUR);
    expect(ledger.highWaterMark()).toBe(new Date(T0 + 5 * HOUR).toISOString());
    ledger.recover(new Date(T0 + 6 * HOUR).toISOString());
    const path = ledger.path;
    ledger.close();
    ledger = openLedger(path);
    // recover() with nothing to recover writes no time.
    expect(ledger.highWaterMark()).toBe(new Date(T0 + 5 * HOUR).toISOString());
  });

  it("U14 the default re-send margin is one hour", async () => {
    const id = newOperationId();
    const s = lostThenOk();
    const base = {
      operationId: id,
      toolName: "create_charge",
      args: ARGS,
      classification: reuseKey,
      dispatch: s.dispatch,
      keyTtlMs: DAY,
    };
    expect((await guard.execute({ ...base, strategies: [] })).status).toBe("uncertain");
    // 30 minutes before the key lifetime ends: inside a one-hour margin, outside a 5-minute one.
    now = T0 + DAY - 30 * 60 * 1000;
    // A replay strategy with no margin of its own leaves the decision to the guard.
    const result = await guard.execute({
      ...base,
      strategies: [replayStrategy({ safetyMarginMs: 0 })],
    });
    expect(s.calls).toHaveLength(1);
    expect(result.status).toBe("uncertain");
  });

  it("U15 a no-ID repeat after a re-send that failed to leave is matched to the original operation", async () => {
    const id = newOperationId();
    const calls: DispatchContext[] = [];
    const outcomes: DispatchOutcome[] = [
      { kind: "ambiguous", error: "response lost" },
      { kind: "not_sent", error: "connection refused" },
      { kind: "success", result: { id: "ch_x" }, receipt: null },
    ];
    const dispatch: GuardDispatch = async (ctx) => {
      calls.push(ctx);
      return outcomes[calls.length - 1] ?? { kind: "rejected", error: "unscripted", result: null };
    };
    const base = {
      toolName: "create_charge",
      args: ARGS,
      classification: reuseKey,
      dispatch,
      keyTtlMs: DAY,
    };
    const scan = listScanStrategy(() => ({ kind: "no_match" }));
    // Lost reply, a check finds nothing, the extra send with the same key never leaves.
    const first = await guard.execute({ ...base, operationId: id, strategies: [scan] });
    // That failure does not disprove the first, ambiguous send: not a safe failure.
    expect(first.status).toBe("uncertain");
    expect(ledger.get(id)?.state).toBe("FAILED_SAFE");
    now = T0 + HOUR;
    const repeat = await guard.execute({ ...base, strategies: [] });
    expect(repeat.operationId).toBe(id);
    expect(calls.map((c) => c.idempotencyKey)).toEqual([id, id, id]);
  });
});

describe("fourth review regressions, unit level: U21 to U24 failed before the fix, U25 and U26 pass on both", () => {
  const base = { toolName: "create_charge", args: ARGS, classification: reuseKey, keyTtlMs: DAY };

  /** Every send succeeds and creates a new charge. Counts every send. */
  function charges() {
    const calls: DispatchContext[] = [];
    const dispatch: GuardDispatch = async (ctx) => {
      calls.push(ctx);
      return {
        kind: "success",
        result: { id: `ch_${calls.length}` },
        receipt: {
          field: "id",
          value: `ch_${calls.length}`,
          observedAt: new Date(now).toISOString(),
        },
      };
    };
    return { dispatch, calls };
  }

  it("U21 a no-ID re-issue after a success the client never received gets the original result, once", async () => {
    const s = charges();
    const gone = new AbortController();
    gone.abort();
    const first = await guard.execute({ ...base, dispatch: s.dispatch, replySignal: gone.signal });
    expect(first).toMatchObject({ status: "confirmed", deduplicated: false });
    expect(ledger.get(first.operationId)?.replyUndelivered).toBe(true);

    now = T0 + HOUR;
    const reissue = await guard.execute({ ...base, dispatch: s.dispatch });
    expect(reissue).toMatchObject({
      status: "confirmed",
      operationId: first.operationId,
      deduplicated: true,
      result: { id: "ch_1" },
    });
    expect(s.calls).toHaveLength(1);
    // The flag stays until the runtime has written that answer; then it reports delivery.
    expect(ledger.get(first.operationId)?.replyUndelivered).toBe(true);
    guard.markReplyDelivered(first.operationId);
    expect(ledger.get(first.operationId)?.replyUndelivered).toBe(false);

    // The reply is delivered now, so a later identical call is a new intent (EG-003, EG-040).
    const deliberate = await guard.execute({ ...base, dispatch: s.dispatch });
    expect(deliberate).toMatchObject({ status: "confirmed", deduplicated: false });
    expect(deliberate.operationId).not.toBe(first.operationId);
    expect(s.calls).toHaveLength(2);
  });

  it("U22 a client that hangs up while the call is in flight: re-issue is in progress, then gets the result", async () => {
    let release: () => void = () => {};
    const calls: DispatchContext[] = [];
    const dispatch: GuardDispatch = async (ctx) => {
      calls.push(ctx);
      await new Promise<void>((ok) => {
        release = ok;
      });
      return { kind: "success", result: { id: "ch_1" }, receipt: null };
    };
    const hangUp = new AbortController();
    const first = guard.execute({ ...base, dispatch, replySignal: hangUp.signal });
    await new Promise((ok) => setTimeout(ok, 10));
    hangUp.abort();
    await expect(guard.execute({ ...base, dispatch })).rejects.toMatchObject({
      code: "idempotency_key_in_progress",
    });
    release();
    const done = await first;
    expect(done.status).toBe("confirmed");
    const reissue = await guard.execute({ ...base, dispatch });
    expect(reissue).toMatchObject({
      operationId: done.operationId,
      deduplicated: true,
      result: { id: "ch_1" },
    });
    expect(calls).toHaveLength(1);
  });

  it("U23 a reply lost after the fact is flagged by markReplyUndelivered, and a lost re-issue reply is flagged again", async () => {
    const s = charges();
    const first = await guard.execute({ ...base, dispatch: s.dispatch });
    expect(ledger.get(first.operationId)?.replyUndelivered).toBe(false);
    guard.markReplyUndelivered(
      first.operationId,
      first.status === "confirmed" ? first.result : null,
    );
    guard.markReplyUndelivered("not-an-operation");

    const gone = new AbortController();
    gone.abort();
    const reissue = await guard.execute({
      ...base,
      dispatch: s.dispatch,
      replySignal: gone.signal,
    });
    expect(reissue).toMatchObject({ operationId: first.operationId, deduplicated: true });
    // This reply was lost too, so the next re-issue still gets the result.
    expect(ledger.get(first.operationId)?.replyUndelivered).toBe(true);
    const again = await guard.execute({ ...base, dispatch: s.dispatch });
    expect(again).toMatchObject({
      operationId: first.operationId,
      deduplicated: true,
      result: { id: "ch_1" },
    });
    expect(s.calls).toHaveLength(1);
  });

  it("U24 a huge key lifetime is refused in plain words before anything is planned or sent", async () => {
    const s = charges();
    const id = newOperationId();
    for (const keyTtlMs of [Number.MAX_SAFE_INTEGER, 1e300, 101 * 365.25 * DAY]) {
      await expect(
        guard.execute({ ...base, operationId: id, dispatch: s.dispatch, keyTtlMs }),
      ).rejects.toThrow(/more than 100 years/);
    }
    expect(s.calls).toHaveLength(0);
    expect(ledger.get(id)).toBeNull();
    // A long but real lifetime is fine.
    expect(
      (await guard.execute({ ...base, dispatch: s.dispatch, keyTtlMs: 365 * DAY })).status,
    ).toBe("confirmed");
  });

  it("U25 a clock fast at the first send and corrected later is caught inside one process", async () => {
    let skew = 2 * HOUR;
    let mono = 0;
    const g = makeGuard({ clock: () => new Date(now + skew), monotonic: () => mono });
    const s = lostThenOk();
    const id = newOperationId();
    const call = { ...base, operationId: id, dispatch: s.dispatch, strategies: [replayStrategy()] };
    expect((await g.execute({ ...call, strategies: [] })).status).toBe("uncertain");
    // True time 24h30m later, clock corrected, provider forgot the key 30 minutes ago. The wall
    // clock says only 22h30m have passed, but the monotonic clock says 24h30m.
    now += DAY + 30 * 60 * 1000;
    mono += DAY + 30 * 60 * 1000;
    skew = 0;
    const result = await g.execute(call);
    expect(result).toMatchObject({ status: "uncertain" });
    expect(s.calls).toHaveLength(1);
  });

  it("U26 one future-dated write refuses every re-send until real time catches up (accepted, safe)", async () => {
    const s = lostThenOk();
    const id = newOperationId();
    const call = { ...base, operationId: id, dispatch: s.dispatch };
    expect((await guard.execute({ ...call, strategies: [] })).status).toBe("uncertain");
    // Another operation is written while the clock briefly reads a year ahead.
    now = T0 + 365 * DAY;
    await guard.execute({ ...base, args: { other: true }, dispatch: lostThenOk().dispatch });
    now = T0 + HOUR;
    expect(ledger.highWaterMark()).toBe(new Date(T0 + 365 * DAY).toISOString());
    const blocked = await guard.execute({ ...call, strategies: [replayStrategy()] });
    expect(blocked.status).toBe("uncertain");
    expect(s.calls).toHaveLength(1);
  });
});

describe("fifth review regressions, unit level: each failed on 1d96271", () => {
  const noTtl = { toolName: "create_charge", args: ARGS, classification: reuseKey };
  const base = { ...noTtl, keyTtlMs: DAY };

  function charges() {
    const calls: DispatchContext[] = [];
    const dispatch: GuardDispatch = async (ctx) => {
      calls.push(ctx);
      return { kind: "success", result: { id: `ch_${calls.length}` }, receipt: null };
    };
    return { dispatch, calls };
  }

  /** A charge that succeeds while the client has already hung up. */
  function lostReply(dispatch: GuardDispatch, call: typeof noTtl = base) {
    const gone = new AbortController();
    gone.abort();
    return guard.execute({ ...call, dispatch, replySignal: gone.signal });
  }

  it("U30 a crash after the stored result is handed out and before it is written: the next re-issue gets it again, no second charge", async () => {
    const s = charges();
    const first = await lostReply(s.dispatch);
    const handedOut = await guard.execute({ ...base, dispatch: s.dispatch });
    expect(handedOut).toMatchObject({ deduplicated: true, result: { id: "ch_1" } });
    // The process dies before the reply leaves, so the runtime never reports delivery.
    ledger.close();
    ledger = openLedger(join(dir, "ledger.db"));
    ledger.recover();
    guard = createGuard({ ledger, serverId: "srv", clock: () => new Date(now) });
    const again = await guard.execute({ ...base, dispatch: s.dispatch });
    expect(again).toMatchObject({
      status: "confirmed",
      operationId: first.operationId,
      deduplicated: true,
      result: { id: "ch_1" },
    });
    expect(s.calls).toHaveLength(1);
  });

  it("U31 two identical re-issues at once both get the stored result, and neither sends", async () => {
    const s = charges();
    const first = await lostReply(s.dispatch);
    const [a, b] = await Promise.all([
      guard.execute({ ...base, dispatch: s.dispatch }),
      guard.execute({ ...base, dispatch: s.dispatch }),
    ]);
    for (const answer of [a, b]) {
      expect(answer).toMatchObject({
        status: "confirmed",
        operationId: first.operationId,
        deduplicated: true,
        result: { id: "ch_1" },
      });
    }
    expect(s.calls).toHaveLength(1);
    // Both answers written: the runtime reports it (twice is harmless), and a deliberate
    // identical call after that is a new action.
    guard.markReplyDelivered(first.operationId);
    guard.markReplyDelivered(first.operationId);
    const deliberate = await guard.execute({ ...base, dispatch: s.dispatch });
    expect(deliberate).toMatchObject({ status: "confirmed", deduplicated: false });
    expect(s.calls).toHaveLength(2);
  });

  it("U32 the flag ends with the key lifetime, so a deliberate identical call days later is a new action", async () => {
    const s = charges();
    const first = await lostReply(s.dispatch);
    // The client hung up and never came back. Three days later, an intentional identical charge.
    now = T0 + 3 * DAY;
    const later = await guard.execute({ ...base, dispatch: s.dispatch });
    expect(later).toMatchObject({ status: "confirmed", deduplicated: false });
    expect(later.operationId).not.toBe(first.operationId);
    expect(s.calls).toHaveLength(2);
  });

  it("U33 with no key lifetime, the flag lasts one hour after it was set", async () => {
    const s = charges();
    const first = await lostReply(s.dispatch, noTtl);
    expect(ledger.get(first.operationId)?.keyLifetimeEnd).toBeNull();
    expect(ledger.get(first.operationId)?.replyUndeliveredUntil).toBe(
      new Date(T0 + HOUR).toISOString(),
    );
    // The client never came back. An hour later an identical call is a new action.
    now = T0 + HOUR;
    const later = await guard.execute({ ...noTtl, dispatch: s.dispatch });
    expect(later).toMatchObject({ status: "confirmed", deduplicated: false });
    expect(later.operationId).not.toBe(first.operationId);
    expect(s.calls).toHaveLength(2);
  });
});
