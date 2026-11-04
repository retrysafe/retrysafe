/**
 * Shared setup for the EG acceptance tests: a real ledger on a temp file, the
 * fake provider, the fake MCP server and the fake client, wired to the core guard.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Classification,
  classify,
  createGuard,
  type DispatchContext,
  type Guard,
  type GuardDispatch,
  type GuardResult,
  type Ledger,
  openLedger,
  type ProfileFacts,
  type ReconciliationStrategy,
  replayStrategy,
} from "@retrysafe/core";
import {
  createFakeClient,
  createFakeServer,
  type FakeClient,
  type FakeProvider,
  type FakeServer,
  type FakeServerConfig,
  type FaultRule,
  FakeProvider as Provider,
} from "@retrysafe/tester";

export const SERVER_ID = "fake-mcp";

/** Stripe-like: the runtime controls the key and the provider honours it (per the provider's public docs). */
export const KEYED_PROFILE: ProfileFacts = {
  trustLevel: "VERIFIED",
  effectClass: "reversible",
  idempotency: { supported: true, carrier: "tool_argument", carrierControlled: true },
  reconciliationStrategies: ["replay_same_key"],
};

export const CHARGE = { amount: 500, currency: "usd", customer: "cus_1" } as const;
export const EMAIL = { to: "a@example.com", subject: "hi", body: "hello" } as const;

export interface WorldOptions {
  /** Provider honours idempotency keys. Default false. */
  readonly keyed?: boolean;
  readonly faults?: readonly FaultRule[];
  readonly tools?: FakeServerConfig["tools"];
  /** Mirror provider effects to this file (needed across processes). */
  readonly stateFile?: string;
  readonly ledgerPath?: string;
  /** Shared fake clock (epoch ms) for provider, client and guard. Default: the real clock. */
  readonly clock?: () => number;
  /** How long the provider remembers a key. Default: never forgets. */
  readonly providerKeyTtlMs?: number;
  /** Monotonic clock (ms) for the guard. Default: the guard's own. */
  readonly monotonic?: () => number;
}

/** Stripe and Resend keep idempotency keys for 24 hours (per the provider's public docs). */
export const KEY_TTL_MS = 24 * 60 * 60 * 1000;

export interface World {
  readonly dir: string;
  readonly provider: FakeProvider;
  readonly server: FakeServer;
  readonly client: FakeClient;
  readonly ledger: Ledger;
  readonly guard: Guard;
  /** Classification for a tool, built with the real classifier. */
  readonly classification: Classification;
  run(
    tool: "create_charge" | "send_email",
    args: Readonly<Record<string, unknown>>,
    extra?: {
      readonly operationId?: string;
      readonly classification?: Classification;
      readonly strategies?: readonly ReconciliationStrategy[];
      /** Key lifetime handed to the guard. Default for a keyed world: 24 hours. Null: none. */
      readonly keyTtlMs?: number | null;
      /** When RetrySafe stops checking (ISO 8601). Default: none. */
      readonly reconcileDeadline?: string;
    },
  ): Promise<GuardResult>;
  /** The dispatch function `run` uses, for `guard.reconcile`. */
  dispatcher(
    tool: "create_charge" | "send_email",
    args: Readonly<Record<string, unknown>>,
  ): GuardDispatch;
  dispose(): void;
}

const worlds: World[] = [];

export function makeWorld(options: WorldOptions = {}): World {
  const dir = mkdtempSync(join(tmpdir(), "retrysafe-acceptance-"));
  const keyed = options.keyed === true;
  const provider = new Provider({
    ...(keyed ? { defaultOperation: { idempotency: "keyed" as const } } : {}),
    ...(options.stateFile === undefined ? {} : { stateFile: options.stateFile }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.providerKeyTtlMs === undefined ? {} : { keyTtlMs: options.providerKeyTtlMs }),
  });
  const server = createFakeServer({
    provider,
    faults: options.faults ?? [],
    ...(options.tools === undefined ? {} : { tools: options.tools }),
  });
  const clock = options.clock;
  const client = createFakeClient(
    server,
    clock === undefined ? {} : { clock: () => new Date(clock()) },
  );
  const ledger = openLedger(options.ledgerPath ?? join(dir, "ledger.db"));
  const guard = createGuard({
    ledger,
    serverId: SERVER_ID,
    ...(clock === undefined ? {} : { clock: () => new Date(clock()) }),
    ...(options.monotonic === undefined ? {} : { monotonic: options.monotonic }),
  });
  const dispatcher =
    (tool: string, args: Readonly<Record<string, unknown>>): GuardDispatch =>
    (ctx: DispatchContext) =>
      client.callTool(tool, { ...args, idempotency_key: ctx.idempotencyKey }, ctx.meta);
  const classification = classify({
    toolName: "create_charge",
    serverTrusted: false,
    ...(keyed ? { profile: KEYED_PROFILE } : {}),
  });

  const world: World = {
    dir,
    provider,
    server,
    client,
    ledger,
    guard,
    classification,
    dispatcher,
    run(tool, args, extra = {}) {
      const keyTtlMs = extra.keyTtlMs === undefined ? (keyed ? KEY_TTL_MS : null) : extra.keyTtlMs;
      return guard.execute({
        ...(extra.operationId === undefined ? {} : { operationId: extra.operationId }),
        toolName: tool,
        args,
        classification: extra.classification ?? classification,
        strategies: extra.strategies ?? (keyed ? [replayStrategy()] : []),
        ...(keyTtlMs === null ? {} : { keyTtlMs }),
        ...(extra.reconcileDeadline === undefined
          ? {}
          : { reconcileDeadline: extra.reconcileDeadline }),
        dispatch: dispatcher(tool, args),
      });
    },
    dispose() {
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  worlds.push(world);
  return world;
}

export function disposeWorlds(): void {
  for (const world of worlds.splice(0)) world.dispose();
}

export function expectStatus<S extends GuardResult["status"]>(
  result: GuardResult,
  status: S,
): Extract<GuardResult, { status: S }> {
  if (result.status !== status) {
    throw new Error(`expected ${status}, got ${JSON.stringify(result)}`);
  }
  return result as Extract<GuardResult, { status: S }>;
}
