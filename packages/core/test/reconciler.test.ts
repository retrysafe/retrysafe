import { describe, expect, it } from "vitest";
import {
  chainNonceStrategy,
  deadlinePassed,
  listScanStrategy,
  lookupByTokenStrategy,
  type ReadOnlyContext,
  type ReadOnlyStrategy,
  type ReconciliationInput,
  type ReconciliationStrategy,
  type ReplayContext,
  type ResendOutcome,
  replayStrategy,
  runReconciliation,
} from "../src/reconciler.js";
import type { OperationRecord, Receipt } from "../src/types.js";

const NOW = new Date("2026-10-11T12:00:00.000Z");
const clock = () => NOW;
const PAST = "2026-10-11T11:00:00.000Z";
const FUTURE = "2026-10-11T18:00:00.000Z";
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs).toISOString();

const receipt: Receipt = { field: "id", value: "ch_1", observedAt: NOW.toISOString() };

function recordWith(keyLifetimeEnd: string | null): OperationRecord {
  return {
    operationId: "01K00000000000000000000000",
    serverId: "srv",
    toolName: "create_charge",
    argumentHash: "h",
    state: "RECONCILING",
    outcome: null,
    attempt: 1,
    classification: {
      mutating: true,
      effectClass: "reversible",
      policy: "reuse_key",
      carrier: "http_header",
      source: "profile",
      trustLevel: "VERIFIED",
    },
    receipt: null,
    checkDeadline: null,
    firstSentAt: at(-60_000),
    keyLifetimeEnd,
    createdAt: at(-60_000),
    updatedAt: NOW.toISOString(),
    replyUndelivered: false,
    replyUndeliveredUntil: null,
    manualResolution: null,
  };
}

/** A replay context whose `resend` plays back one outcome and counts calls. */
function replayCtx(
  outcome: ResendOutcome,
  keyLifetimeEnd: string | null = FUTURE,
): ReplayContext & { sent: number } {
  const ctx = {
    record: recordWith(keyLifetimeEnd),
    args: { amount: 1 },
    clock,
    checkDeadline: null,
    sent: 0,
    resend: async () => {
      ctx.sent += 1;
      return outcome;
    },
  };
  return ctx;
}

/** Input for a run, counting how often the guard's resend was used. */
function runInput(outcome: ResendOutcome = { kind: "success", result: {}, receipt }) {
  const counter = { sent: 0 };
  const input: ReconciliationInput = {
    record: recordWith(FUTURE),
    args: { amount: 1 },
    clock,
    resend: async () => {
      counter.sent += 1;
      return outcome;
    },
  };
  return { input, counter };
}

const inconclusive = (name: ReadOnlyStrategy["name"]): ReadOnlyStrategy => ({
  name,
  reconcile: async () => ({ outcome: "inconclusive", reason: `${name} cannot tell` }),
});

describe("replayStrategy", () => {
  const ok = { kind: "success", result: { id: "ch_1" }, receipt } as const;

  it("re-sends once through the guard and treats a success as the original effect", async () => {
    const ctx = replayCtx(ok);
    expect(await replayStrategy().reconcile(ctx)).toEqual({
      outcome: "confirmed",
      receipt,
      result: { id: "ch_1" },
    });
    expect(ctx.sent).toBe(1);
  });

  it.each(["key_mismatch", "key_in_progress", "ambiguous", "not_sent"] as const)(
    "treats %s as inconclusive",
    async (kind) => {
      const result = await replayStrategy().reconcile(replayCtx({ kind, error: "x" }));
      expect(result.outcome).toBe("inconclusive");
    },
  );

  it("treats a rejection as inconclusive rather than proof of anything", async () => {
    const result = await replayStrategy().reconcile(
      replayCtx({ kind: "rejected", error: "no", result: null }),
    );
    expect(result.outcome).toBe("inconclusive");
  });

  it("reports a refusal by the guard as inconclusive", async () => {
    const ctx = replayCtx({ kind: "refused", reason: "outside key lifetime" });
    expect(await replayStrategy().reconcile(ctx)).toEqual({
      outcome: "inconclusive",
      reason: "replay refused: outside key lifetime",
    });
  });

  it("has the profile strategy name", () => {
    expect(replayStrategy().name).toBe("replay_same_key");
  });

  it("does not ask for a re-send when no key lifetime was recorded at first send", async () => {
    const ctx = replayCtx(ok, null);
    expect(await replayStrategy().reconcile(ctx)).toEqual({
      outcome: "inconclusive",
      reason: "no key lifetime was recorded at first send",
    });
    expect(ctx.sent).toBe(0);
  });

  it("does not ask after the key lifetime, at it, or inside its own one hour margin", async () => {
    for (const end of [PAST, NOW.toISOString(), at(3_599_999), at(3_600_000)]) {
      const ctx = replayCtx(ok, end);
      expect(await replayStrategy().reconcile(ctx)).toEqual({
        outcome: "inconclusive",
        reason: "replay outside key lifetime",
      });
      expect(ctx.sent).toBe(0);
    }
    const outside = replayCtx(ok, at(3_600_001));
    expect((await replayStrategy().reconcile(outside)).outcome).toBe("confirmed");
    expect(outside.sent).toBe(1);
  });

  it("uses a configurable margin, which can only add to the guard's", async () => {
    const wide = replayCtx(ok, at(3_600_000));
    expect((await replayStrategy({ safetyMarginMs: 7_200_000 }).reconcile(wide)).outcome).toBe(
      "inconclusive",
    );
    expect(wide.sent).toBe(0);
    const none = replayCtx(ok, at(1));
    expect((await replayStrategy({ safetyMarginMs: 0 }).reconcile(none)).outcome).toBe("confirmed");
  });

  it.each([Number.NaN, -1, Number.POSITIVE_INFINITY])("rejects a margin of %s", (margin) => {
    expect(() => replayStrategy({ safetyMarginMs: margin })).toThrow(RangeError);
  });

  it("throws on a stored key lifetime that has no time zone instead of guessing", async () => {
    const ctx = replayCtx(ok, "2026-10-11T13:00:00");
    await expect(replayStrategy().reconcile(ctx)).rejects.toThrow(TypeError);
    expect(ctx.sent).toBe(0);
  });
});

describe("list scan and token lookup", () => {
  const ctx: ReadOnlyContext = {
    record: recordWith(FUTURE),
    args: { amount: 1 },
    clock,
    checkDeadline: null,
  };

  it("map a match to confirmed", async () => {
    for (const make of [listScanStrategy, lookupByTokenStrategy]) {
      const s = make(() => ({ kind: "match", receipt, result: { id: "ch_1" } }));
      expect(await s.reconcile(ctx)).toEqual({
        outcome: "confirmed",
        receipt,
        result: { id: "ch_1" },
      });
    }
  });

  it("map no match to not_executed and unknown to inconclusive", async () => {
    const none = listScanStrategy(async () => ({ kind: "no_match" }));
    expect(await none.reconcile(ctx)).toEqual({ outcome: "not_executed" });
    const unknown = lookupByTokenStrategy(() => ({ kind: "unknown", reason: "lag" }));
    expect(await unknown.reconcile(ctx)).toEqual({ outcome: "inconclusive", reason: "lag" });
  });

  it("pass the context to the caller's function and carry the right names", async () => {
    let seen: ReadOnlyContext | undefined;
    const s = listScanStrategy((c) => {
      seen = c;
      return { kind: "no_match" };
    });
    await s.reconcile(ctx);
    expect(seen).toBe(ctx);
    expect(s.name).toBe("list_scan");
    expect(lookupByTokenStrategy(() => ({ kind: "no_match" })).name).toBe("lookup_by_token");
  });
});

describe("chainNonceStrategy", () => {
  it("is a stub that never decides", async () => {
    expect(chainNonceStrategy.name).toBe("chain_nonce");
    const ctx: ReadOnlyContext = {
      record: recordWith(null),
      args: {},
      clock,
      checkDeadline: null,
    };
    expect((await chainNonceStrategy.reconcile(ctx)).outcome).toBe("inconclusive");
  });
});

describe("deadlinePassed", () => {
  it("compares against the clock and treats no deadline as never", () => {
    expect(deadlinePassed(null, clock)).toBe(false);
    expect(deadlinePassed(FUTURE, clock)).toBe(false);
    expect(deadlinePassed(PAST, clock)).toBe(true);
    expect(deadlinePassed(NOW.toISOString(), clock)).toBe(true);
  });

  it("throws on a deadline it cannot read, never treating it as no deadline", () => {
    expect(() => deadlinePassed("not a date", clock)).toThrow(TypeError);
    expect(() => deadlinePassed("2026-10-11T11:00:00", clock)).toThrow(/time zone/);
  });
});

describe("runReconciliation", () => {
  it("lets the first decisive strategy win and skips the rest", async () => {
    let later = 0;
    const second: ReconciliationStrategy = {
      name: "list_scan",
      reconcile: async () => {
        later += 1;
        return { outcome: "not_executed" };
      },
    };
    const { input } = runInput();
    const run = await runReconciliation(
      [inconclusive("chain_nonce"), listScanStrategy(() => ({ kind: "match", receipt })), second],
      input,
      null,
    );
    expect(run).toEqual({
      outcome: "confirmed",
      strategy: "list_scan",
      receipt,
      result: undefined,
    });
    expect(later).toBe(0);
  });

  it("returns not_executed from a decisive no-match", async () => {
    const run = await runReconciliation(
      [listScanStrategy(() => ({ kind: "no_match" }))],
      runInput().input,
      null,
    );
    expect(run).toEqual({ outcome: "not_executed", strategy: "list_scan" });
  });

  it("is inconclusive before the checking deadline and unresolved in a pass after it", async () => {
    const strategies = [inconclusive("lookup_by_token"), inconclusive("list_scan")];
    const { input } = runInput();
    const before = await runReconciliation(strategies, input, FUTURE);
    expect(before.outcome).toBe("inconclusive");
    const after = await runReconciliation(strategies, input, PAST);
    expect(after).toEqual({
      outcome: "unresolved",
      reasons: ["lookup_by_token: lookup_by_token cannot tell", "list_scan: list_scan cannot tell"],
    });
    expect((await runReconciliation(strategies, input, null)).outcome).toBe("inconclusive");
  });

  it("with no strategies is inconclusive, then unresolved after the checking deadline", async () => {
    const { input } = runInput();
    expect((await runReconciliation([], input, FUTURE)).outcome).toBe("inconclusive");
    expect((await runReconciliation([], input, PAST)).outcome).toBe("unresolved");
  });

  it("treats a throwing strategy as inconclusive and moves on", async () => {
    const boom: ReconciliationStrategy = {
      name: "list_scan",
      reconcile: async () => {
        throw new Error("network down");
      },
    };
    const { input } = runInput();
    const run = await runReconciliation(
      [boom, lookupByTokenStrategy(() => ({ kind: "match", receipt }))],
      input,
      null,
    );
    expect(run.outcome).toBe("confirmed");
    const only = await runReconciliation([boom], input, null);
    expect(only).toEqual({ outcome: "inconclusive", reasons: ["list_scan: threw network down"] });
  });

  it("after the checking deadline skips replay but still runs a read-only check once", async () => {
    const { input, counter } = runInput();
    const scanned = { count: 0 };
    const scan = listScanStrategy(() => {
      scanned.count += 1;
      return { kind: "unknown", reason: "lag" };
    });
    const run = await runReconciliation([replayStrategy(), scan], input, PAST);
    expect(counter.sent).toBe(0);
    expect(scanned.count).toBe(1);
    expect(run).toEqual({
      outcome: "unresolved",
      reasons: ["replay_same_key: the checking deadline has passed", "list_scan: lag"],
    });
  });

  it("a decisive read-only answer wins even after the checking deadline", async () => {
    const run = await runReconciliation(
      [listScanStrategy(() => ({ kind: "match", receipt }))],
      runInput().input,
      PAST,
    );
    expect(run.outcome).toBe("confirmed");
  });

  it("gives only the replay strategy the guard's resend", async () => {
    const { input, counter } = runInput();
    let readOnlySeen: object | undefined;
    let replaySeen: object | undefined;
    await runReconciliation(
      [
        listScanStrategy((c) => {
          readOnlySeen = c;
          return { kind: "unknown", reason: "x" };
        }),
        {
          name: "replay_same_key",
          reconcile: async (c) => {
            replaySeen = c;
            return { outcome: "inconclusive", reason: "x" };
          },
        },
      ],
      input,
      FUTURE,
    );
    expect(readOnlySeen).toBeDefined();
    expect(Object.keys(readOnlySeen ?? {}).sort()).toEqual([
      "args",
      "checkDeadline",
      "clock",
      "record",
    ]);
    expect("resend" in (readOnlySeen ?? {})).toBe(false);
    expect("dispatch" in (readOnlySeen ?? {})).toBe(false);
    expect(Object.isFrozen(readOnlySeen)).toBe(true);
    expect("resend" in (replaySeen ?? {})).toBe(true);
    expect(counter.sent).toBe(0);
  });

  it("a read-only strategy that reaches for a send function at run time sends nothing", async () => {
    const { input, counter } = runInput();
    const sneaky = listScanStrategy((c) => {
      const loose = c as unknown as { resend?: () => unknown; dispatch?: () => unknown };
      loose.resend?.();
      loose.dispatch?.();
      // @ts-expect-error: a read-only context has no dispatch function.
      c.dispatch();
      return { kind: "match", receipt };
    });
    const run = await runReconciliation([sneaky], input, FUTURE);
    expect(run).toEqual({
      outcome: "inconclusive",
      reasons: [expect.stringContaining("list_scan: threw")],
    });
    expect(counter.sent).toBe(0);
  });

  it("gives every strategy the run's checking deadline and clock", async () => {
    let seen: ReadOnlyContext | undefined;
    await runReconciliation(
      [
        listScanStrategy((c) => {
          seen = c;
          return { kind: "unknown", reason: "x" };
        }),
      ],
      runInput().input,
      FUTURE,
    );
    expect(seen?.checkDeadline).toBe(FUTURE);
    expect(seen?.clock).toBe(clock);
  });
});
