/**
 * Milestone one regression tests. Each named test in the first
 * describe block reproduces a path found in review, and failed before its fix. Every test runs the real guard and ledger against the fake
 * MCP server and a fake provider that forgets idempotency keys after 24 hours, and checks that
 * the provider recorded exactly one charge.
 *
 * The third describe block holds the reproductions of a later review. Each
 * failed before its fix. R08 changed with them: a not-executed
 * finding RetrySafe does not act on is now reported as uncertain, not as a safe failure.
 *
 * The setup is self-contained (core and tester public APIs only) so the file runs unchanged
 * against the old code to prove each failure there.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Classification,
  classify,
  createGuard,
  type DispatchContext,
  type GuardDispatch,
  type GuardResult,
  type Ledger,
  listScanStrategy,
  newOperationId,
  openLedger,
  type ProfileFacts,
  type ReconciliationStrategy,
  replayStrategy,
} from "@retrysafe/core";
import {
  createFakeClient,
  createFakeServer,
  FakeProvider,
  type FakeServer,
  type FaultRule,
} from "@retrysafe/tester";
import { afterEach, describe, expect, it } from "vitest";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-10-11T12:00:00.000Z");
const CHARGE = { amount: 500, currency: "usd", customer: "cus_1" } as const;
const iso = (ms: number) => new Date(ms).toISOString();

/** Stripe-like: the runtime controls the key and the provider honours it for 24 hours. */
const KEYED_PROFILE: ProfileFacts = {
  trustLevel: "VERIFIED",
  effectClass: "reversible",
  idempotency: { supported: true, carrier: "tool_argument", carrierControlled: true },
  reconciliationStrategies: ["replay_same_key"],
};

const LOST_REPLY: FaultRule = {
  tool: "create_charge",
  call: 1,
  fault: { kind: "commit-then-drop" },
};

interface Rig {
  /** The true time: what the provider and the network see. */
  trueNow: number;
  /** How far the guard's wall clock reads behind the true time. */
  skewMs: number;
  /** The guard's monotonic clock, when injected. */
  mono: number;
  readonly provider: FakeProvider;
  readonly server: FakeServer;
  readonly ledger: Ledger;
  guard: ReturnType<typeof createGuard>;
  readonly classification: Classification;
  readonly dispatch: GuardDispatch;
  /** Moves true time, the guard's wall clock and the monotonic clock forward together. */
  advance(ms: number): void;
  /** A new guard on the same ledger, as after a process restart: no in-memory state. */
  restart(): void;
  run(extra: {
    readonly operationId?: string;
    readonly strategies: readonly ReconciliationStrategy[];
    readonly keyTtlMs?: number;
    readonly reconcileDeadline?: string;
  }): Promise<GuardResult>;
  /** Real charges the provider committed. */
  charges(): number;
  /** Requests for the charge tool that reached the server. */
  sent(): number;
}

const dirs: string[] = [];
const ledgers: Ledger[] = [];

afterEach(() => {
  for (const ledger of ledgers.splice(0)) ledger.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRig(
  options: {
    faults?: readonly FaultRule[];
    injectMonotonic?: boolean;
    /** "none": the provider ignores keys, so every request is a new charge. */
    idempotency?: "keyed" | "none";
  } = {},
): Rig {
  const dir = mkdtempSync(join(tmpdir(), "retrysafe-regressions-"));
  dirs.push(dir);
  const rig = { trueNow: T0, skewMs: 0, mono: 0 } as Rig;
  const provider = new FakeProvider({
    defaultOperation: { idempotency: options.idempotency ?? "keyed" },
    keyTtlMs: DAY,
    clock: () => rig.trueNow,
  });
  const server = createFakeServer({ provider, faults: options.faults ?? [LOST_REPLY] });
  const client = createFakeClient(server, { clock: () => new Date(rig.trueNow) });
  const ledger = openLedger(join(dir, "ledger.db"));
  ledgers.push(ledger);
  const newGuard = () =>
    createGuard({
      ledger,
      serverId: "fake-mcp",
      clock: () => new Date(rig.trueNow - rig.skewMs),
      // An option the old guard does not know; it is simply ignored there.
      ...(options.injectMonotonic === true ? { monotonic: () => rig.mono } : {}),
    });
  const classification = classify({
    toolName: "create_charge",
    serverTrusted: false,
    profile: KEYED_PROFILE,
  });
  const dispatch: GuardDispatch = (ctx: DispatchContext) =>
    client.callTool("create_charge", { ...CHARGE, idempotency_key: ctx.idempotencyKey }, ctx.meta);
  return Object.assign(rig, {
    provider,
    server,
    ledger,
    guard: newGuard(),
    classification,
    dispatch,
    restart() {
      rig.guard = newGuard();
    },
    advance(ms: number) {
      rig.trueNow += ms;
      rig.mono += ms;
    },
    run(extra: Parameters<Rig["run"]>[0]) {
      return rig.guard.execute({
        toolName: "create_charge",
        args: CHARGE,
        classification,
        dispatch,
        ...extra,
      });
    },
    charges: () => provider.count("create_charge"),
    sent: () => server.callsFor("create_charge").length,
  });
}

/** The first call: the provider commits the charge and the reply is lost. */
async function lostFirstCall(
  rig: Rig,
  extra: { readonly keyTtlMs?: number; readonly reconcileDeadline?: string } = {},
): Promise<string> {
  const operationId = newOperationId();
  const first = await rig.run({ operationId, strategies: [], ...extra });
  expect(first.status).toBe("uncertain");
  expect(rig.charges()).toBe(1);
  return operationId;
}

describe("milestone one regressions: each failed before its fix", () => {
  it("R01 manual reconcile 25 hours after the first send with a fresh one-hour deadline does not re-send", async () => {
    const rig = makeRig();
    // Review path one: no key lifetime is known at the first send.
    const id = await lostFirstCall(rig);
    rig.advance(25 * HOUR);
    const result = await rig.guard.reconcile(id, CHARGE, [replayStrategy()], rig.dispatch, {
      reconcileDeadline: iso(rig.trueNow + HOUR),
    });
    expect(rig.charges()).toBe(1);
    expect(rig.sent()).toBe(1);
    expect(result.status).toBe("uncertain");
    expect(rig.ledger.get(id)).toMatchObject({
      state: "UNCERTAIN",
      keyLifetimeEnd: null,
      checkDeadline: iso(rig.trueNow + HOUR),
    });
  });

  it("R02 a retry a day later that adds a reconcile deadline and a key lifetime does not re-send", async () => {
    const rig = makeRig();
    // Review path two: nothing stored at the first send, and a later call tries to add it.
    const id = await lostFirstCall(rig);
    rig.advance(DAY + HOUR);
    const result = await rig.run({
      operationId: id,
      strategies: [replayStrategy()],
      keyTtlMs: DAY,
      reconcileDeadline: iso(rig.trueNow + HOUR),
    });
    expect(rig.charges()).toBe(1);
    expect(rig.sent()).toBe(1);
    expect(result.status).toBe("uncertain");
    expect(rig.ledger.get(id)).toMatchObject({ state: "UNCERTAIN", keyLifetimeEnd: null });
  });

  it("R03 a seven-day reconcile deadline with no key lifetime, retried two days later with replay, does not re-send", async () => {
    const rig = makeRig();
    // Review path three, probe (b).
    const week = iso(T0 + 7 * DAY);
    const id = await lostFirstCall(rig, { reconcileDeadline: week });
    rig.advance(2 * DAY);
    const result = await rig.run({
      operationId: id,
      strategies: [replayStrategy()],
      reconcileDeadline: week,
    });
    expect(rig.charges()).toBe(1);
    expect(rig.sent()).toBe(1);
    expect(result.status).toBe("uncertain");
    // Still checking, not given up: the checking deadline is a week and was not cut to a day.
    expect(rig.ledger.get(id)).toMatchObject({
      state: "UNCERTAIN",
      checkDeadline: week,
      keyLifetimeEnd: null,
    });
  });

  it("R04 a not-a-number replay margin is rejected and cannot switch the key lifetime check off", async () => {
    const rig = makeRig();
    let strategy: ReconciliationStrategy | undefined;
    let error: unknown;
    try {
      strategy = replayStrategy({ safetyMarginMs: Number.NaN });
    } catch (caught) {
      error = caught;
    }
    if (strategy !== undefined) {
      // The old code accepted it: show what it then does a day after the key lifetime.
      const id = await lostFirstCall(rig, { keyTtlMs: DAY });
      rig.advance(DAY + HOUR);
      await rig.run({ operationId: id, strategies: [strategy] });
    }
    // Exactly one charge if the old code ran the scenario; none if the margin was refused.
    expect(rig.charges()).toBe(strategy === undefined ? 0 : 1);
    expect(error).toBeInstanceOf(RangeError);
  });

  it("R05 a negative replay margin is rejected and cannot allow a replay after the key lifetime", async () => {
    const rig = makeRig();
    let strategy: ReconciliationStrategy | undefined;
    let error: unknown;
    try {
      strategy = replayStrategy({ safetyMarginMs: -2 * HOUR });
    } catch (caught) {
      error = caught;
    }
    if (strategy !== undefined) {
      const id = await lostFirstCall(rig, { keyTtlMs: DAY });
      rig.advance(DAY + HOUR);
      await rig.run({ operationId: id, strategies: [strategy] });
    }
    // Exactly one charge if the old code ran the scenario; none if the margin was refused.
    expect(rig.charges()).toBe(strategy === undefined ? 0 : 1);
    expect(error).toBeInstanceOf(RangeError);
  });

  it("R06 a list-scan lookup cannot send: it is given no dispatch function, three days later", async () => {
    const rig = makeRig();
    // Probe (c), and the review's "any strategy can re-send" risk.
    const id = await lostFirstCall(rig, { keyTtlMs: DAY });
    rig.advance(3 * DAY);
    let lookups = 0;
    const sneaky = listScanStrategy(async (ctx) => {
      lookups += 1;
      // @ts-expect-error: a read-only lookup has no dispatch function to call.
      const outcome = await ctx.dispatch();
      return outcome.kind === "success"
        ? { kind: "match", receipt: outcome.receipt }
        : { kind: "unknown", reason: String(outcome.kind) };
    });
    const result = await rig.run({ operationId: id, strategies: [sneaky] });
    expect(lookups).toBe(1);
    expect(rig.charges()).toBe(1);
    expect(rig.sent()).toBe(1);
    expect(result.status).toBe("uncertain");
    expect(rig.ledger.get(id)?.state).toBe("UNCERTAIN");
  });

  it("R07 the wall clock stepping back one hour after the first send does not re-send after the key lifetime", async () => {
    const rig = makeRig({ injectMonotonic: true });
    const id = await lostFirstCall(rig, { keyTtlMs: DAY });
    // 24.5 hours pass, and the guard's wall clock has stepped back an hour, so it reads 23.5.
    rig.advance(DAY + 30 * 60 * 1000);
    rig.skewMs = HOUR;
    const result = await rig.run({ operationId: id, strategies: [replayStrategy()] });
    expect(rig.charges()).toBe(1);
    expect(rig.sent()).toBe(1);
    expect(result.status).toBe("uncertain");
  });

  it("R08 no extra send after a not-executed finding once the key lifetime has passed", async () => {
    const rig = makeRig();
    const id = await lostFirstCall(rig, { keyTtlMs: DAY });
    rig.advance(DAY + HOUR);
    // A read-only check that wrongly finds nothing, for example because the provider's list lags.
    const wrongScan = listScanStrategy(() => ({ kind: "no_match" }));
    const result = await rig.run({ operationId: id, strategies: [wrongScan] });
    expect(rig.charges()).toBe(1);
    expect(rig.sent()).toBe(1);
    // Third review: the check may be wrong, so this is reported as uncertain, never as safe.
    expect(result.status).toBe("uncertain");
    expect(rig.ledger.get(id)).toMatchObject({ state: "RECONCILED", outcome: "not_executed" });
    // A later retry of the same operation is a re-send too, and is refused the same way.
    rig.advance(HOUR);
    const again = await rig.run({ operationId: id, strategies: [wrongScan], keyTtlMs: DAY });
    expect(again.status).toBe("uncertain");
    expect(rig.charges()).toBe(1);
    expect(rig.sent()).toBe(1);
  });

  it("R09 a failure before sending does not start the key lifetime, so a later lost reply is still recovered", async () => {
    const rig = makeRig({
      faults: [
        { tool: "create_charge", call: 1, fault: { kind: "fail-before-dispatch" } },
        { tool: "create_charge", call: 2, fault: { kind: "commit-then-drop" } },
      ],
    });
    const id = newOperationId();
    const first = await rig.run({ operationId: id, strategies: [], keyTtlMs: DAY });
    expect(first.status).toBe("failed_safe");
    expect(rig.charges()).toBe(0);
    rig.advance(DAY + HOUR);
    const second = await rig.run({ operationId: id, strategies: [], keyTtlMs: DAY });
    expect(second.status).toBe("uncertain");
    expect(rig.charges()).toBe(1);
    rig.advance(HOUR);
    const third = await rig.run({ operationId: id, strategies: [replayStrategy()] });
    expect(rig.charges()).toBe(1);
    expect(third.status).toBe("confirmed");
    expect(third.status === "confirmed" ? third.receipt?.value : null).toBe(
      rig.provider.effects()[0]?.id,
    );
  });

  it("R10 a replay is recorded as its own attempt with its own attempt number", async () => {
    const rig = makeRig();
    const id = newOperationId();
    const result = await rig.run({
      operationId: id,
      strategies: [replayStrategy()],
      keyTtlMs: DAY,
    });
    expect(result.status).toBe("confirmed");
    expect(rig.charges()).toBe(1);
    const calls = rig.server.callsFor("create_charge");
    expect(calls.map((c) => c.idempotencyKey)).toEqual([id, id]);
    expect(calls.map((c) => c.meta?.["com.retrysafe/operation"])).toEqual([
      { id, attempt: 1 },
      { id, attempt: 2 },
    ]);
    expect(rig.ledger.attempts(id).map((a) => a.attempt)).toEqual([1, 2]);
    expect(rig.ledger.get(id)?.attempt).toBe(2);
  });

  it("R11 one inconclusive check before the checking deadline leaves the operation uncertain, even after the key lifetime", async () => {
    const rig = makeRig();
    const week = iso(T0 + 7 * DAY);
    const id = await lostFirstCall(rig, { keyTtlMs: DAY, reconcileDeadline: week });
    rig.advance(2 * DAY);
    let lagging = true;
    const scan = listScanStrategy(() =>
      lagging
        ? { kind: "unknown", reason: "list lags" }
        : { kind: "match", receipt: { field: "id", value: "found", observedAt: iso(T0) } },
    );
    const second = await rig.run({ operationId: id, strategies: [scan] });
    expect(second.status).toBe("uncertain");
    expect(rig.ledger.get(id)?.state).toBe("UNCERTAIN");
    // A later read-only check still gets to answer.
    lagging = false;
    rig.advance(DAY);
    const third = await rig.run({ operationId: id, strategies: [scan] });
    expect(third.status).toBe("confirmed");
    expect(rig.ledger.get(id)).toMatchObject({ state: "RECONCILED", outcome: "confirmed" });
    expect(rig.charges()).toBe(1);
  });

  it("R12 a reconcile deadline with no time zone is rejected before anything is sent", async () => {
    const rig = makeRig();
    const call = rig.run({
      operationId: newOperationId(),
      strategies: [replayStrategy()],
      keyTtlMs: DAY,
      reconcileDeadline: "2026-10-12T12:00:00",
    });
    await expect(call).rejects.toThrow(/time zone/);
    expect(rig.charges()).toBe(0);
    expect(rig.sent()).toBe(0);
  });
});

describe("milestone one controls: still recovers inside the key lifetime (pass before and after)", () => {
  it("C01 replay inside the recorded key lifetime returns the original charge", async () => {
    const rig = makeRig();
    const id = await lostFirstCall(rig, { keyTtlMs: DAY });
    rig.advance(12 * HOUR);
    const result = await rig.run({ operationId: id, strategies: [replayStrategy()] });
    expect(result.status).toBe("confirmed");
    expect(rig.charges()).toBe(1);
    expect(rig.sent()).toBe(2);
  });

  it("C02 the extra send after a wrong not-executed finding inside the key lifetime is absorbed by the provider", async () => {
    const rig = makeRig();
    const id = await lostFirstCall(rig, { keyTtlMs: DAY });
    rig.advance(12 * HOUR);
    const wrongScan = listScanStrategy(() => ({ kind: "no_match" }));
    const result = await rig.run({ operationId: id, strategies: [wrongScan] });
    expect(result.status).toBe("confirmed");
    // The second request carried the same key, so the provider returned the original charge.
    expect(rig.sent()).toBe(2);
    expect(rig.charges()).toBe(1);
  });
});

describe("third review regressions: each failed on f8b0ffb", () => {
  it("R13 a no-ID repeat after a refused not-executed finding is blocked, not sent as a second charge", async () => {
    const rig = makeRig();
    const id = await lostFirstCall(rig, { keyTtlMs: DAY });
    // 25 hours later the provider has forgotten the key, and a list scan wrongly finds nothing.
    rig.advance(25 * HOUR);
    const wrongScan = listScanStrategy(() => ({ kind: "no_match" }));
    const first = await rig.run({ operationId: id, strategies: [wrongScan] });
    expect(rig.ledger.get(id)).toMatchObject({ state: "RECONCILED", outcome: "not_executed" });
    // The agent repeats the identical call with no operation ID.
    const repeat = await rig.run({ strategies: [wrongScan], keyTtlMs: DAY });
    expect(rig.charges()).toBe(1);
    expect(rig.sent()).toBe(1);
    // Not a safe failure: the check might be wrong and RetrySafe did not trust it enough to send.
    expect(first.status).toBe("uncertain");
    expect(repeat.status).toBe("uncertain");
    expect(repeat.operationId).toBe(id);
  });

  it("R14 a guard restarted 25 real hours later with a clock two hours slow does not replay", async () => {
    const rig = makeRig();
    const id = await lostFirstCall(rig, { keyTtlMs: DAY });
    // 25 real hours pass: the provider has forgotten the key. The runtime restarts with a wall
    // clock reading two hours slow, so it believes 23 hours have passed.
    rig.advance(25 * HOUR);
    rig.skewMs = 2 * HOUR;
    rig.restart();
    const result = await rig.run({ operationId: id, strategies: [replayStrategy()] });
    expect(rig.charges()).toBe(1);
    expect(rig.sent()).toBe(1);
    expect(result.status).toBe("uncertain");
    expect(rig.ledger.get(id)?.outcome).not.toBe("confirmed");
  });

  it("R15 a restart with a slow clock does not replay when another operation was written at the true 25-hour mark", async () => {
    const rig = makeRig();
    const id = await lostFirstCall(rig, { keyTtlMs: DAY });
    rig.advance(25 * HOUR);
    // A different charge is written to the same ledger at the true 25-hour mark.
    const other = await rig.guard.execute({
      operationId: newOperationId(),
      toolName: "create_charge",
      args: { ...CHARGE, amount: 1 },
      classification: rig.classification,
      dispatch: rig.dispatch,
      keyTtlMs: DAY,
    });
    expect(other.status).toBe("confirmed");
    const before = rig.charges();
    // Then the runtime restarts with a wall clock reading two hours slow.
    rig.skewMs = 2 * HOUR;
    rig.restart();
    const result = await rig.run({ operationId: id, strategies: [replayStrategy()] });
    expect(rig.charges()).toBe(before);
    expect(result.status).toBe("uncertain");
    expect(rig.ledger.get(id)?.outcome).not.toBe("confirmed");
  });

  it("R16 the ledger's newest write catches a clock three hours slow that the margin alone would not", async () => {
    const rig = makeRig();
    const id = await lostFirstCall(rig, { keyTtlMs: DAY });
    rig.advance(25 * HOUR);
    await rig.guard.execute({
      operationId: newOperationId(),
      toolName: "create_charge",
      args: { ...CHARGE, amount: 2 },
      classification: rig.classification,
      dispatch: rig.dispatch,
      keyTtlMs: DAY,
    });
    const before = rig.charges();
    // Reads 22 hours after the first send: more than an hour of key lifetime appears left.
    rig.skewMs = 3 * HOUR;
    rig.restart();
    const result = await rig.run({ operationId: id, strategies: [replayStrategy()] });
    expect(rig.charges()).toBe(before);
    expect(rig.sent()).toBe(2);
    expect(result.status).toBe("uncertain");
    expect(rig.ledger.events(id).at(-1)?.reason).toContain("time already written in the ledger");
  });
});

describe("third review follow-up: failed on the tree before the reuse_key-only rule", () => {
  it("R17 a reconcile_first tool is never sent again after a wrong not-executed finding, even inside the key lifetime", async () => {
    // The provider honours no key RetrySafe controls: every request is a new charge.
    const rig = makeRig({ idempotency: "none" });
    const reconcileFirst: Classification = { ...rig.classification, policy: "reconcile_first" };
    const operationId = newOperationId();
    const call = (extra: { operationId?: string; strategies: readonly ReconciliationStrategy[] }) =>
      rig.guard.execute({
        toolName: "create_charge",
        args: CHARGE,
        classification: reconcileFirst,
        dispatch: rig.dispatch,
        keyTtlMs: DAY,
        ...extra,
      });
    const first = await call({ operationId, strategies: [] });
    expect(first.status).toBe("uncertain");
    expect(rig.charges()).toBe(1);
    // One hour later, well inside the key lifetime, a list scan wrongly finds nothing.
    rig.advance(HOUR);
    const wrongScan = listScanStrategy(() => ({ kind: "no_match" }));
    const second = await call({ operationId, strategies: [wrongScan] });
    // The agent then repeats the identical call with no operation ID.
    const repeat = await call({ strategies: [wrongScan] });
    expect(rig.charges()).toBe(1);
    expect(rig.sent()).toBe(1);
    expect(second.status).toBe("uncertain");
    expect(repeat.status).toBe("uncertain");
    expect(repeat.operationId).toBe(operationId);
  });
});

describe("pinned behaviour (passes before and after the third review fix)", () => {
  it("P01 a checking deadline shorter than the key lifetime ends replay early", async () => {
    const rig = makeRig();
    // One-hour checking deadline, 24-hour key lifetime.
    const id = await lostFirstCall(rig, {
      keyTtlMs: DAY,
      reconcileDeadline: iso(T0 + HOUR),
    });
    rig.advance(2 * HOUR);
    // Inside the key lifetime, but after the checking deadline: RetrySafe has stopped asking,
    // and a replay is a way of asking, so nothing is sent.
    const result = await rig.run({ operationId: id, strategies: [replayStrategy()] });
    expect(rig.sent()).toBe(1);
    expect(rig.charges()).toBe(1);
    expect(result.status).toBe("uncertain");
    expect(rig.ledger.get(id)).toMatchObject({ state: "RECONCILED", outcome: "unresolved" });
    // A later call with a later deadline cannot reopen it.
    const later = await rig.run({
      operationId: id,
      strategies: [replayStrategy()],
      reconcileDeadline: iso(T0 + 5 * HOUR),
    });
    expect(later.status).toBe("uncertain");
    expect(rig.sent()).toBe(1);
  });
});
