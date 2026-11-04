/**
 * Profile-driven reconciliation in both runtimes.
 *
 * A lost reply used to end uncertain in every case, because neither runtime was given any
 * reconciliation strategy. Now, when the person running the runtime declares how the MCP server
 * receives the idempotency key (`--profile tool=file.yaml:carrier=meta|arg:<name>`), a tool whose
 * profile allows it is recovered by sending the same request again with the same key, but only
 * while the provider still remembers the key.
 *
 * The same three tests run through the stdio runtime and through the HTTP runtime, against the
 * fake server set to honour the key and a provider that remembers keys for 24 hours. The profile
 * is the shipped Resend one (VERIFIED, 24h). Time moves with an injected clock, never a sleep.
 *
 *   LC-A  a lost reply inside the key lifetime is recovered: one effect, the original result
 *   LC-B  a lost reply after the key lifetime sends nothing and stays uncertain: one effect
 *   LC-C  without the carrier flag a lost reply stays uncertain and nothing is sent again
 *   LC-D  a typo in an argument carrier is refused against the tool's input: one lost reply, one
 *         email, uncertain (an earlier version of the runtime sent two emails and reported a success here)
 *   LC-E  an argument carrier the agent has not listed yet is never replayed: uncertain
 *   LC-F  a meta carrier prints a warning that it suits only servers that read the meta key
 */
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type OperationState, openLedger } from "@retrysafe/core";
import { loadProfile } from "@retrysafe/profiles";
import type { McpKeyCarrier } from "@retrysafe/proxy";
import {
  type CallRecord,
  FakeProvider,
  type ProviderEffect,
  type StdioServerConfig,
} from "@retrysafe/tester";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanup as cleanupStdio,
  fakeServer,
  startReady,
} from "../../packages/proxy/test/harness.ts";
import { cleanup as cleanupHttp, startRig } from "../../packages/proxy/test/http-harness.ts";

const DAY = 86_400_000;
const EMAIL = { to: "a@example.com", subject: "hi", body: "hello" } as const;
const PROFILE_PATH = fileURLToPath(
  new URL("../../profiles/resend/emails.send.yaml", import.meta.url),
);
const PROFILE_NAME = "resend/emails.send";
const STATES: readonly OperationState[] = [
  "PLANNED",
  "DISPATCHED",
  "CONFIRMED",
  "FAILED_SAFE",
  "UNCERTAIN",
  "RECONCILING",
  "RECONCILED",
];

afterEach(async () => {
  await cleanupStdio();
  await cleanupHttp();
});

/** What a test sees of a reply, whichever runtime produced it. */
interface Answer {
  readonly result:
    | {
        readonly isError?: boolean;
        readonly structuredContent?: Record<string, unknown>;
        readonly _meta?: Record<string, unknown>;
      }
    | undefined;
  readonly error: unknown;
}

interface Scenario {
  /** How the server receives the key. undefined: the flag is not given. */
  readonly carrier: McpKeyCarrier | undefined;
  /** When the first reply is lost, the clock reads 25 hours later from then on. */
  readonly daysPass: boolean;
  /**
   * The agent lists the tools before it calls one, as agents do. Default true. An argument
   * carrier is checked against the listed input format; without a listing nothing is replayed.
   */
  readonly listTools?: boolean;
}

interface Rig {
  /** A fresh MCP request: new request id, no operation ID. The first one loses its reply. */
  email(): Promise<Answer>;
  effects(): ProviderEffect[];
  /** Every tools/call that reached the server, in order. */
  serverCalls(): CallRecord[];
  /** The state of every operation in the ledger. */
  ledgerStates(): string[];
  /** The runtime's plain warnings about key carriers. */
  readonly warnings: string[];
}

function ledgerStatesOf(path: string): string[] {
  const ledger = openLedger(path);
  try {
    return STATES.flatMap((state) => ledger.listByState(state).map((r) => r.state));
  } finally {
    ledger.close();
  }
}

const keyCarriers = (scenario: Scenario): { keyCarriers?: Record<string, McpKeyCarrier> } =>
  scenario.carrier === undefined ? {} : { keyCarriers: { send_email: scenario.carrier } };

async function stdioRig(scenario: Scenario): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), "retrysafe-laneC-"));
  const stateFile = join(dir, "provider.jsonl");
  const callLogFile = join(dir, "calls.jsonl");
  const config: StdioServerConfig = {
    stateFile,
    callLogFile,
    requireMeta: true,
    // Read the key from _meta.idempotencyKey, unless the carrier under test is an argument.
    honorMetaKey: scenario.carrier?.kind !== "arg",
    honorArgumentKey: scenario.carrier?.kind === "arg",
    defaultOperation: { idempotency: "keyed", errorStyle: "resend", keyTtlMs: DAY },
    faults: [{ tool: "send_email", call: 1, fault: { kind: "commit-then-drop" } }],
  };
  // The runtime's clock. Once the provider has committed (the reply is then lost), it reads 25h on.
  const base = Date.now();
  const clock = (): Date =>
    new Date(
      base +
        (scenario.daysPass && FakeProvider.readEffects(stateFile).length > 0 ? DAY + 3_600_000 : 0),
    );
  const warnings: string[] = [];
  const started = await startReady(fakeServer(dir, config), {
    dir,
    profiles: { [PROFILE_NAME]: loadProfile(PROFILE_PATH) },
    toolProfileMap: { send_email: PROFILE_NAME },
    ...keyCarriers(scenario),
    warn: (message: string) => warnings.push(message),
    clock,
    monotonic: () => clock().getTime(),
    // Detecting a lost reply on a pipe needs a timeout. Time itself moves with the clock above.
    callTimeoutMs: 300,
  });
  if (scenario.listTools !== false) await started.client.request("tools/list", { _meta: {} });
  return {
    warnings,
    async email() {
      const reply = await started.client.call("send_email", EMAIL);
      return { result: reply.result, error: reply.error };
    },
    effects: () => FakeProvider.readEffects(stateFile),
    serverCalls: () =>
      readFileSync(callLogFile, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as CallRecord),
    ledgerStates: () => ledgerStatesOf(started.ledgerPath),
  };
}

async function httpRig(scenario: Scenario): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), "retrysafe-laneC-"));
  mkdirSync(dir, { recursive: true });
  const time = { now: Date.now() };
  const provider = new FakeProvider({
    defaultOperation: { idempotency: "keyed", errorStyle: "resend" },
    keyTtlMs: DAY,
    clock: () => time.now,
  });
  const warnings: string[] = [];
  const rig = await startRig(
    {
      provider,
      honorMetaKey: scenario.carrier?.kind !== "arg",
      honorArgumentKey: scenario.carrier?.kind === "arg",
      faults: [
        {
          tool: "send_email",
          call: 1,
          // The provider commits, then the reply never comes until the test cuts the stream.
          fault: {
            kind: "process-kill",
            onCommitted: () => {
              if (scenario.daysPass) time.now += DAY + 3_600_000;
            },
          },
        },
      ],
    },
    {
      dir,
      profiles: { [PROFILE_NAME]: loadProfile(PROFILE_PATH) },
      toolProfileMap: { send_email: PROFILE_NAME },
      ...keyCarriers(scenario),
      warn: (message: string) => warnings.push(message),
      clock: () => new Date(time.now),
      monotonic: () => time.now,
    },
  );
  if (scenario.listTools !== false) await rig.post("tools/list", { _meta: {} });
  return {
    warnings,
    async email() {
      const pending = rig.call("send_email", EMAIL);
      // The first call parks after the provider committed: cut it, as a network failure would.
      if (rig.upstream.fake.attempts("send_email") === 0) {
        await rig.upstream.whenWithheld(1);
        rig.upstream.dropWithheld();
      }
      const reply = await pending;
      const body = reply.json as { result?: Answer["result"]; error?: unknown } | undefined;
      return { result: body?.result, error: body?.error };
    },
    effects: () => provider.effects(),
    serverCalls: () => [...rig.upstream.fake.calls],
    ledgerStates: () => ledgerStatesOf(rig.ledgerPath),
  };
}

const RUNTIMES = [
  ["stdio runtime", stdioRig],
  ["HTTP runtime", httpRig],
] as const;

function isUncertain(answer: Answer): boolean {
  return (
    answer.result?.isError === true &&
    (answer.result._meta?.["com.retrysafe/answer"] as Record<string, unknown> | undefined)?.code ===
      "retrysafe.uncertain"
  );
}

describe.each(RUNTIMES)("profile reconciliation through the %s", (_name, makeRig) => {
  it("LC-A a lost reply inside the key lifetime is recovered by replay: one effect, the original result", async () => {
    const rig = await makeRig({ carrier: { kind: "meta" }, daysPass: false });
    const answer = await rig.email();

    const effects = rig.effects();
    expect(effects).toHaveLength(1);
    // The client got the original result, not an uncertain answer and not a second email.
    expect(answer.error).toBeUndefined();
    expect(answer.result?.isError).toBe(false);
    expect(answer.result?.structuredContent?.id).toBe(effects[0]?.id);
    expect(answer.result?.structuredContent?.retrysafe).toBeUndefined();
    // Two sends reached the server: the original and the replay, with one and the same key.
    const calls = rig.serverCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0]?.idempotencyKey).not.toBeNull();
    expect(calls[1]?.idempotencyKey).toBe(calls[0]?.idempotencyKey);
    expect(calls.map((c) => c.keySource)).toEqual(["meta", "meta"]);
    expect(rig.ledgerStates()).toEqual(["RECONCILED"]);
  });

  it("LC-A2 the key can travel as a tool argument the runtime sets", async () => {
    const rig = await makeRig({
      carrier: { kind: "arg", name: "idempotency_key" },
      daysPass: false,
    });
    const answer = await rig.email();

    const effects = rig.effects();
    expect(effects).toHaveLength(1);
    expect(answer.result?.isError).toBe(false);
    expect(answer.result?.structuredContent?.id).toBe(effects[0]?.id);
    const calls = rig.serverCalls();
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.keySource)).toEqual(["argument", "argument"]);
    const keys = calls.map((c) => c.arguments.idempotency_key);
    expect(typeof keys[0]).toBe("string");
    expect(keys[1]).toBe(keys[0]);
    // The key the runtime put in the argument is the operation ID it also puts in _meta.
    expect(calls[0]?.meta?.idempotencyKey).toBe(keys[0]);
  });

  it("LC-B a lost reply after the key lifetime sends nothing and stays uncertain: one effect", async () => {
    const rig = await makeRig({ carrier: { kind: "meta" }, daysPass: true });
    const answer = await rig.email();

    expect(isUncertain(answer)).toBe(true);
    // R4-9 no automatic check can run any more, so the reply must not say RetrySafe will check
    // again: a person checks with the provider and records it with ops resolve.
    const payload = (answer.result?._meta?.["com.retrysafe/answer"] ?? {}) as Record<
      string,
      unknown
    >;
    const actions = ((payload.next_actions ?? []) as string[]).join("\n");
    expect(actions).not.toContain("will check");
    expect(actions).toContain("A person should check with the provider");
    expect(actions).toContain("ops resolve");
    expect(rig.effects()).toHaveLength(1);
    // Only the original send ever reached the server.
    expect(rig.serverCalls()).toHaveLength(1);
    expect(rig.ledgerStates()).toEqual(["UNCERTAIN"]);

    // The agent sends the same email again, as a new request. Still nothing is sent.
    const again = await rig.email();
    expect(isUncertain(again)).toBe(true);
    expect(rig.effects()).toHaveLength(1);
    expect(rig.serverCalls()).toHaveLength(1);
  });

  it("LC-C without the carrier flag a lost reply stays uncertain and nothing is sent again", async () => {
    const rig = await makeRig({ carrier: undefined, daysPass: false });
    const answer = await rig.email();

    expect(isUncertain(answer)).toBe(true);
    expect(rig.effects()).toHaveLength(1);
    expect(rig.serverCalls()).toHaveLength(1);
    expect(rig.ledgerStates()).toEqual(["UNCERTAIN"]);

    // Even the provider remembering the key does not matter: RetrySafe was not told how the
    // server receives it, so it will not send the request a second time.
    const again = await rig.email();
    expect(isUncertain(again)).toBe(true);
    expect(rig.effects()).toHaveLength(1);
    expect(rig.serverCalls()).toHaveLength(1);
  });

  it("LC-D a typo in carrier=arg:<name> is refused against the tool's input: one lost reply, one email, uncertain", async () => {
    const rig = await makeRig({
      carrier: { kind: "arg", name: "idempotency_kye" },
      daysPass: false,
    });
    expect(rig.warnings.join("\n")).toContain("carrier=arg:idempotency_kye refused");
    const answer = await rig.email();

    expect(isUncertain(answer)).toBe(true);
    expect(rig.effects()).toHaveLength(1);
    expect(rig.serverCalls()).toHaveLength(1);
    // The misspelt argument is not set: the tool is treated as having no carrier.
    expect(rig.serverCalls()[0]?.arguments).not.toHaveProperty("idempotency_kye");

    const again = await rig.email();
    expect(isUncertain(again)).toBe(true);
    expect(rig.effects()).toHaveLength(1);
    expect(rig.serverCalls()).toHaveLength(1);
  });

  it("LC-E an argument carrier is never replayed before the tools are listed: uncertain, one email", async () => {
    const rig = await makeRig({
      carrier: { kind: "arg", name: "idempotency_key" },
      daysPass: false,
      listTools: false,
    });
    const answer = await rig.email();
    expect(isUncertain(answer)).toBe(true);
    expect(rig.effects()).toHaveLength(1);
    expect(rig.serverCalls()).toHaveLength(1);
    // The key was still set, so the provider could recognise a later replay of this send.
    expect(typeof rig.serverCalls()[0]?.arguments.idempotency_key).toBe("string");
  });

  it("LC-F a meta carrier warns at start that it suits only servers that read _meta.idempotencyKey", async () => {
    const rig = await makeRig({ carrier: { kind: "meta" }, daysPass: false });
    expect(rig.warnings.join("\n")).toContain("uses carrier=meta");
    const none = await makeRig({ carrier: undefined, daysPass: false });
    expect(none.warnings).toEqual([]);
  });
});
