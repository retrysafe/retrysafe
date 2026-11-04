/**
 * Pins for the limits listed in docs/limits.md, section "Clocks, clients and new IDs". Each test
 * here records what RetrySafe does today in a case outside its two assumptions (the server tells
 * the truth about its key; the client does not choose a new operation ID for the same action).
 * Every test runs real product code: the guard and ledger against the fake MCP server and a fake
 * provider that forgets idempotency keys after 24 hours, or the HTTP runtime against a fake
 * upstream. A test that starts failing means a limit changed. Change docs/limits.md with it.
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
  newOperationId,
  openLedger,
  type ProfileFacts,
  replayStrategy,
} from "@retrysafe/core";
import { type HttpProxy, startHttpProxy } from "@retrysafe/proxy";
import {
  createFakeClient,
  createFakeServer,
  FakeProvider,
  type FaultRule,
} from "@retrysafe/tester";
import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeHttpUpstream,
  startFakeHttpUpstream,
} from "../../packages/proxy/test/http-upstream.ts";
import { rpcBody } from "../../packages/proxy/test/rpc-body.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-10-14T12:00:00.000Z");
const CHARGE = { amount: 500, currency: "usd", customer: "cus_1" } as const;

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

const dirs: string[] = [];
const ledgers: Ledger[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const ledger of ledgers.splice(0)) ledger.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Rig {
  /** The true time: what the provider and the network see. */
  trueNow: number;
  /** How far the guard's wall clock reads behind the true time. Negative: ahead. */
  skewMs: number;
  readonly provider: FakeProvider;
  guard: ReturnType<typeof createGuard>;
  restart(): void;
  advance(ms: number): void;
  run(extra: {
    readonly operationId?: string;
    readonly args?: Record<string, unknown>;
    readonly withReplay?: boolean;
  }): Promise<GuardResult>;
  /** Real charges the provider committed. */
  charges(): number;
}

function makeRig(): Rig {
  const dir = mkdtempSync(join(tmpdir(), "retrysafe-limits-"));
  dirs.push(dir);
  const rig = { trueNow: T0, skewMs: 0 } as Rig;
  const provider = new FakeProvider({
    defaultOperation: { idempotency: "keyed" },
    keyTtlMs: DAY,
    clock: () => rig.trueNow,
  });
  const server = createFakeServer({ provider, faults: [LOST_REPLY] });
  const client = createFakeClient(server, { clock: () => new Date(rig.trueNow) });
  const ledger = openLedger(join(dir, "ledger.db"));
  ledgers.push(ledger);
  const newGuard = () =>
    createGuard({
      ledger,
      serverId: "fake-mcp",
      clock: () => new Date(rig.trueNow - rig.skewMs),
    });
  const classification: Classification = classify({
    toolName: "create_charge",
    serverTrusted: false,
    profile: KEYED_PROFILE,
  });
  const dispatch: GuardDispatch = (ctx: DispatchContext) =>
    client.callTool("create_charge", { ...CHARGE, idempotency_key: ctx.idempotencyKey }, ctx.meta);
  return Object.assign(rig, {
    provider,
    guard: newGuard(),
    restart() {
      rig.guard = newGuard();
    },
    advance(ms: number) {
      rig.trueNow += ms;
    },
    run(extra: Parameters<Rig["run"]>[0]) {
      return rig.guard.execute({
        toolName: "create_charge",
        args: extra.args ?? CHARGE,
        classification,
        dispatch,
        keyTtlMs: DAY,
        strategies: extra.withReplay === true ? [replayStrategy()] : [],
        ...(extra.operationId === undefined ? {} : { operationId: extra.operationId }),
      });
    },
    charges: () => provider.count("create_charge"),
  });
}

describe("limits: a clock wrong by more than the one-hour margin across a restart", () => {
  it("LP-1a a clock three hours slow after a restart, with nothing newer in the ledger, re-sends after the provider forgot the key: two charges (accepted limit)", async () => {
    const rig = makeRig();
    const operationId = newOperationId();
    const first = await rig.run({ operationId });
    expect(first.status).toBe("uncertain");
    expect(rig.charges()).toBe(1);
    // 25 real hours pass: the provider has forgotten the key. The runtime restarts with a wall
    // clock three hours slow, so it believes 22 hours have passed. Two hours slow is caught by
    // the margin (R14) and three hours with a newer ledger write is caught by the ledger (R16);
    // here nothing newer was written, so nothing catches it.
    rig.advance(25 * HOUR);
    rig.skewMs = 3 * HOUR;
    rig.restart();
    const again = await rig.run({ operationId, withReplay: true });
    expect(again.status).toBe("confirmed");
    expect(rig.charges()).toBe(2);
  });

  it("LP-1b a clock three hours fast at the first send, corrected before a restart, re-sends after the provider forgot the key: two charges (accepted limit)", async () => {
    const rig = makeRig();
    // The wall clock reads three hours ahead when the first send is recorded, so the recorded
    // end of the key's life is three hours too late.
    rig.skewMs = -3 * HOUR;
    const operationId = newOperationId();
    const first = await rig.run({ operationId });
    expect(first.status).toBe("uncertain");
    expect(rig.charges()).toBe(1);
    // The clock is corrected and the runtime restarts 25 real hours after the first send. The
    // provider forgot the key at 24 hours; RetrySafe still believes the key has about two hours
    // left beyond its one-hour margin.
    rig.skewMs = 0;
    rig.advance(25 * HOUR);
    rig.restart();
    const again = await rig.run({ operationId, withReplay: true });
    expect(again.status).toBe("confirmed");
    expect(rig.charges()).toBe(2);
  });
});

describe("limits: a caller who sends a new operation ID by choice", () => {
  it("LP-3 the same action with a new ID after a lost reply is a new action: the provider gets two charges (accepted limit)", async () => {
    const rig = makeRig();
    const first = await rig.run({ operationId: newOperationId() });
    expect(first.status).toBe("uncertain");
    expect(rig.charges()).toBe(1);
    // The first charge did happen. The caller picks a new ID for the same action anyway.
    const second = await rig.run({ operationId: newOperationId() });
    expect(second.status).toBe("confirmed");
    expect(second.operationId).not.toBe(first.operationId);
    expect(rig.charges()).toBe(2);
  });
});

describe("limits: without a declared key argument, empty text, null and missing are three arguments", () => {
  it("LP-4 a lost call re-issued with the field empty, then null, is each a new action with its own operation (accepted limit)", async () => {
    const rig = makeRig();
    const missing = await rig.run({ args: { ...CHARGE } });
    expect(missing.status).toBe("uncertain");
    expect(rig.charges()).toBe(1);
    // Same call, the field present but empty: not the same action, so it is sent.
    const empty = await rig.run({ args: { ...CHARGE, idempotency_key: "" } });
    expect(empty.status).toBe("confirmed");
    expect(empty.operationId).not.toBe(missing.operationId);
    expect(rig.charges()).toBe(2);
    // Same call, the field null: a third action.
    const nothing = await rig.run({ args: { ...CHARGE, idempotency_key: null } });
    expect(nothing.status).toBe("confirmed");
    expect(nothing.operationId).not.toBe(missing.operationId);
    expect(nothing.operationId).not.toBe(empty.operationId);
    expect(rig.charges()).toBe(3);
  });
});

// ---------------------------------------------------------------------------------------------
// The HTTP runtime: a hang-up that RetrySafe cannot see in time.

interface HttpRig {
  readonly upstream: FakeHttpUpstream;
  readonly proxy: HttpProxy;
  charge(id: number): Promise<unknown>;
  cancel(requestId: number): Promise<unknown>;
  count(tool: string): number;
}

async function httpRig(extra: { recentCallRetentionMs?: number } = {}): Promise<HttpRig> {
  const upstream = await startFakeHttpUpstream({ reply: "sse", requireMeta: true });
  cleanups.push(() => upstream.close());
  const dir = mkdtempSync(join(tmpdir(), "retrysafe-limits-http-"));
  dirs.push(dir);
  const proxy = await startHttpProxy({
    upstreamUrl: upstream.url,
    listen: { port: 0 },
    ledgerPath: join(dir, "ledger.db"),
    serverId: "fake-http-mcp",
    shutdownGraceMs: 2_000,
    ...extra,
  });
  cleanups.push(() => proxy.stop());
  const post = async (body: unknown): Promise<unknown> => {
    const message = body as { method?: string; params?: { name?: string } };
    const response = await fetch(proxy.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": message.method ?? "",
        ...(message.params?.name === undefined ? {} : { "mcp-name": message.params.name }),
      },
      body: JSON.stringify(body),
    });
    return rpcBody(response);
  };
  return {
    upstream,
    proxy,
    charge: (id) =>
      post({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "create_charge", arguments: CHARGE, _meta: {} },
      }),
    cancel: (requestId) =>
      post({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId, reason: "timed out" },
      }),
    count: (tool) => upstream.fake.provider.count(tool),
  };
}

describe("limits: a client whose hang-up reaches the HTTP runtime too late", () => {
  it("LP-2a a reply that was fully written and then discarded with no cancel: the identical call with no ID is a new action, two charges (accepted limit)", async () => {
    const rig = await httpRig();
    await rig.charge(1);
    expect(rig.count("create_charge")).toBe(1);
    // The client, perhaps across a network, gave up on the answer but its hang-up has not
    // arrived, or it never sends one. The runtime saw the whole reply written. The client sends
    // the identical call again with no operation ID.
    await rig.charge(2);
    expect(rig.count("create_charge")).toBe(2);
  });

  it("LP-2b a cancel that arrives after the runtime stopped remembering the finished call is ignored: two charges (accepted limit)", async () => {
    const rig = await httpRig({ recentCallRetentionMs: 50 });
    await rig.charge(1);
    await new Promise<void>((ok) => setTimeout(ok, 120));
    await rig.cancel(1);
    await rig.charge(2);
    expect(rig.count("create_charge")).toBe(2);
  });
});
