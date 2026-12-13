/**
 * Milestone two, fifth review: the carrier argument is the operation ID, not part of what the
 * action is. With `carrier=arg:<name>` the runtime leaves that argument out when it decides
 * whether a repeat of an operation ID is the same action, and an empty or null value there counts
 * as absent. So the same ID works in the argument or in `_meta`, and the ID the runtime made up
 * can be sent back in the argument.
 *
 *   M2R5-1  stdio runtime, hardened Stripe server: the runtime's own ID sent back in the
 *           argument after an uncertain answer is accepted and recovers, one refund
 *   M2R5-2  HTTP runtime: the same, after a lost reply, one effect
 *   M2R5-3  HTTP runtime: after `ops resolve --not-executed`, a retry with the runtime's ID in
 *           the argument sends exactly once
 *   M2R5-4  HTTP runtime: an ID the agent first put in the argument, retried in `_meta` only,
 *           is accepted and recovers; so is the reverse (first in `_meta`, then the argument)
 *   M2R5-5  HTTP runtime: a re-issue that sets the key argument to empty text, or to null, is
 *           the same action as one with no key, and makes one effect
 *   M2R5-6  without a carrier, empty text, null and absent stay different arguments
 *   M2R5-7  a refused conflict says in plain words what happened and what to do
 *   M2R5-8  a wrapped server's clean refusal stays uncertain; its reason code, never its raw
 *           text, is passed on (since the ninth fix the server's refusal used is a bad pair
 *           of arguments: a badly formed ID is now refused by the runtime itself)
 *
 * M2R5-1 to M2R5-5, M2R5-7 and M2R5-8 failed before the fix. M2R5-6 passed before it too: it pins
 * behaviour that stays as it is.
 */

import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { main } from "@retrysafe/cli";
import { loadProfile } from "@retrysafe/profiles";
import { FakeProvider } from "@retrysafe/tester";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup as cleanupStdio, startReady, tempDir } from "../../packages/proxy/test/harness.ts";
import {
  cleanup as cleanupHttp,
  errorOf,
  type Rig,
  startRig,
  structured,
} from "../../packages/proxy/test/http-harness.ts";
import { nodeArgsFor } from "../../packages/sdk/test/support/child.ts";
import { startFakeStripe } from "../../packages/servers/stripe/test/fake-stripe.ts";

const DAY = 86_400_000;
const STRIPE_BIN = fileURLToPath(
  new URL("../../packages/servers/stripe/src/bin.ts", import.meta.url),
);
const profilePath = (name: string): string =>
  fileURLToPath(new URL(`../../profiles/${name}.yaml`, import.meta.url));

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  await cleanupStdio();
  await cleanupHttp();
  for (const close of closers.splice(0).reverse()) await close();
});

function sleep(ms: number): Promise<void> {
  return new Promise((ok) => setTimeout(ok, ms));
}

const BASE = { to: "a@example.com", subject: "hi", body: "hello" };

/**
 * An HTTP runtime in front of a server that takes its key as the argument `idempotency_key`.
 * The first two sends are lost after the effect committed, so the first call ends uncertain
 * (the send and the runtime's own re-send are both lost). Later sends get their reply.
 */
async function lostFirstCall(carrier: boolean): Promise<{
  rig: Rig;
  provider: FakeProvider;
  forwarded: () => number;
}> {
  const provider = new FakeProvider({
    defaultOperation: { idempotency: "keyed", errorStyle: "resend" },
    keyTtlMs: DAY,
  });
  const rig = await startRig(
    {
      provider,
      honorMetaKey: false,
      honorArgumentKey: true,
      faults: [{ tool: "send_email", call: [1, 2], fault: { kind: "commit-then-drop" } }],
    },
    {
      profiles: { "resend/emails.send": loadProfile(profilePath("resend/emails.send")) },
      toolProfileMap: { send_email: "resend/emails.send" },
      ...(carrier
        ? { keyCarriers: { send_email: { kind: "arg" as const, name: "idempotency_key" } } }
        : {}),
    },
  );
  await rig.post("tools/list", { _meta: {} });
  return { rig, provider, forwarded: () => rig.upstream.fake.calls.length };
}

async function runCli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out: string[] = [];
  const err: string[] = [];
  stdout.on("data", (d: Buffer) => out.push(String(d)));
  stderr.on("data", (d: Buffer) => err.push(String(d)));
  const code = await main(argv, { stdin: new PassThrough(), stdout, stderr, cwd: tmpdir() });
  return { code, out: out.join(""), err: err.join("") };
}

describe("milestone two fifth review: the carrier argument is not part of the action", () => {
  it("M2R5-1 stdio runtime, hardened Stripe server: the runtime's own operation ID sent back in the argument after an uncertain answer is accepted and recovers", async () => {
    const fake = await startFakeStripe({});
    closers.push(() => fake.close());
    const dir = tempDir();
    const started = await startReady(
      { command: process.execPath, args: nodeArgsFor(STRIPE_BIN) },
      {
        dir,
        callTimeoutMs: 700,
        profiles: { "stripe/refunds.create": loadProfile(profilePath("stripe/refunds.create")) },
        toolProfileMap: { "create-refund": "stripe/refunds.create" },
        keyCarriers: { "create-refund": { kind: "arg", name: "operation_id" } },
        env: {
          ...process.env,
          STRIPE_SECRET_KEY: fake.apiKey,
          STRIPE_BASE_URL: fake.url,
          RETRYSAFE_LEDGER: `${dir}/server.db`,
          RETRYSAFE_HTTP_TIMEOUT_MS: "1500",
        },
      },
    );
    await started.client.request("tools/list", { _meta: {} });
    // The provider commits the refund, then the reply hangs.
    fake.faults.push({ kind: "hang", commit: true });
    const first = await started.client.call("create-refund", { charge: "ch_1", amount: 500 });
    expect(first.result?.isError).toBe(true);
    expect(structuredOf(first).code).toBe("retrysafe.uncertain");
    const operationId = String(structuredOf(first).operation_id);
    await sleep(2_500);

    const retry = await started.client.call("create-refund", {
      charge: "ch_1",
      amount: 500,
      operation_id: operationId,
    });
    expect(retry.error).toBeUndefined();
    expect(retry.result?.isError).not.toBe(true);
    expect(fake.count("create-refund")).toBe(1);
  }, 20_000);

  it("M2R5-2 HTTP runtime: the runtime's own operation ID sent back in the argument after a lost reply is accepted and recovers, with one effect", async () => {
    const { rig, provider } = await lostFirstCall(true);
    const first = await rig.call("send_email", BASE);
    expect(structured(first).code).toBe("retrysafe.uncertain");
    const operationId = String(structured(first).operation_id);
    expect(provider.effects()).toHaveLength(1);

    const retry = await rig.call("send_email", { ...BASE, idempotency_key: operationId });
    expect(retry.json?.error).toBeUndefined();
    expect(structured(retry).code).not.toBe("retrysafe.uncertain");
    expect(provider.effects()).toHaveLength(1);
    // What reached the server carried the runtime's key.
    for (const call of rig.upstream.fake.calls) {
      expect(call.arguments.idempotency_key).toBe(operationId);
    }
  });

  it("M2R5-3 HTTP runtime: after ops resolve as not executed, a retry with the runtime's ID in the argument sends exactly once", async () => {
    const { rig, provider, forwarded } = await lostFirstCall(true);
    const first = await rig.call("send_email", BASE);
    const operationId = String(structured(first).operation_id);
    const before = forwarded();

    const resolved = await runCli([
      "ops",
      "resolve",
      operationId,
      "--not-executed",
      "--note",
      "checked the provider dashboard, nothing there",
      "--ledger",
      rig.ledgerPath,
      "--server-id",
      "test-server",
    ]);
    expect(resolved.code).toBe(0);
    // Resolving sends nothing.
    expect(forwarded()).toBe(before);

    const retry = await rig.call("send_email", { ...BASE, idempotency_key: operationId });
    expect(retry.json?.error).toBeUndefined();
    expect(structured(retry).code).not.toBe("retrysafe.uncertain");
    expect(forwarded()).toBe(before + 1);
    // And only once: the same retry again is a repeat answer, not another send.
    const again = await rig.call("send_email", { ...BASE, idempotency_key: operationId });
    expect(again.json?.error).toBeUndefined();
    expect(forwarded()).toBe(before + 1);
    expect(provider.effects()).toHaveLength(1);
  });

  it("M2R5-4 an ID first put in the argument and then retried in _meta only is accepted and recovers; so is the reverse", async () => {
    // Argument first, then _meta.
    const a = await lostFirstCall(true);
    const first = await a.rig.call("send_email", { ...BASE, idempotency_key: "agent-key-1" });
    expect(structured(first).code).toBe("retrysafe.uncertain");
    expect(structured(first).operation_id).toBe("agent-key-1");
    const retry = await a.rig.call("send_email", BASE, "agent-key-1");
    expect(retry.json?.error).toBeUndefined();
    expect(structured(retry).code).not.toBe("retrysafe.uncertain");
    expect(a.provider.effects()).toHaveLength(1);
    for (const call of a.rig.upstream.fake.calls) {
      expect(call.arguments.idempotency_key).toBe("agent-key-1");
    }
    await cleanupHttp();

    // _meta first, then the argument.
    const b = await lostFirstCall(true);
    const metaFirst = await b.rig.call("send_email", BASE, "agent-key-2");
    expect(structured(metaFirst).code).toBe("retrysafe.uncertain");
    const retryArg = await b.rig.call("send_email", { ...BASE, idempotency_key: "agent-key-2" });
    expect(retryArg.json?.error).toBeUndefined();
    expect(structured(retryArg).code).not.toBe("retrysafe.uncertain");
    expect(b.provider.effects()).toHaveLength(1);

    // Two different IDs are still refused, and nothing is sent.
    const sentBefore = b.forwarded();
    const clash = await b.rig.call("send_email", { ...BASE, idempotency_key: "key-A" }, "key-B");
    expect(errorOf(clash).data?.code).toBe("idempotency_key_conflict");
    expect(b.forwarded()).toBe(sentBefore);
  });

  it.each([
    ["empty text", ""],
    ["null", null],
  ])(
    "M2R5-5 HTTP runtime with a carrier: a re-issue that sets the key argument to %s is the same action as one with no key, with one effect",
    async (_label, blank) => {
      const { rig, provider } = await lostFirstCall(true);
      const first = await rig.call("send_email", BASE);
      expect(structured(first).code).toBe("retrysafe.uncertain");
      const operationId = String(structured(first).operation_id);
      expect(provider.effects()).toHaveLength(1);

      const reissue = await rig.call("send_email", { ...BASE, idempotency_key: blank });
      expect(reissue.json?.error).toBeUndefined();
      expect(structured(reissue).code).not.toBe("retrysafe.uncertain");
      expect(provider.effects()).toHaveLength(1);
      // The runtime filled the blank argument in with the same operation ID.
      for (const call of rig.upstream.fake.calls) {
        expect(call.arguments.idempotency_key).toBe(operationId);
      }
    },
  );

  it("M2R5-6 without a carrier, empty text, null and absent stay different arguments (accepted limit)", async () => {
    // With no carrier the key argument is just another argument. The call is not the same
    // action, so it gets its own operation.
    const { rig } = await lostFirstCall(false);
    const first = await rig.call("send_email", BASE);
    const operationId = String(structured(first).operation_id);
    const other = await rig.call("send_email", { ...BASE, idempotency_key: "" });
    expect(structured(other).operation_id ?? "").not.toBe(operationId);
  });

  it("M2R5-7 a refused conflict says what happened and what to do, and does not tell the caller to pick a new ID unless it is a new action", async () => {
    const { rig, forwarded } = await lostFirstCall(true);
    const first = await rig.call("send_email", { ...BASE, idempotency_key: "agent-key-1" });
    expect(structured(first).code).toBe("retrysafe.uncertain");
    const sent = forwarded();

    // Same ID, other details.
    const different = await rig.call("send_email", {
      ...BASE,
      subject: "changed",
      idempotency_key: "agent-key-1",
    });
    const error = errorOf(different);
    expect(error.data?.code).toBe("idempotency_key_conflict");
    expect(error.message).toContain("nothing");
    expect(error.message).toContain("was already used for a call with different details");
    expect(error.message).toContain("exactly the earlier details and the same operation ID");
    expect(error.message).toContain("Do not drop the operation ID");
    expect(error.message).not.toContain("leave the operation ID out");
    expect(error.message).toContain("only for a separate action");
    expect(error.message).not.toContain("already exists with different arguments");
    expect(forwarded()).toBe(sent);

    // Two different IDs.
    const two = await rig.call("send_email", { ...BASE, idempotency_key: "key-A" }, "key-B");
    const twoError = errorOf(two);
    expect(twoError.data?.code).toBe("idempotency_key_conflict");
    expect(twoError.message).toContain("two different operation IDs");
    expect(twoError.message).toContain("Nothing was sent");
    expect(forwarded()).toBe(sent);
  });

  it("M2R5-8 a wrapped server's clean refusal stays uncertain; the reason code is passed on, its raw text is not", async () => {
    const fake = await startFakeStripe({});
    closers.push(() => fake.close());
    const dir = tempDir();
    const started = await startReady(
      { command: process.execPath, args: nodeArgsFor(STRIPE_BIN) },
      {
        dir,
        profiles: { "stripe/refunds.create": loadProfile(profilePath("stripe/refunds.create")) },
        toolProfileMap: { "create-refund": "stripe/refunds.create" },
        keyCarriers: { "create-refund": { kind: "arg", name: "operation_id" } },
        env: {
          ...process.env,
          STRIPE_SECRET_KEY: fake.apiKey,
          STRIPE_BASE_URL: fake.url,
          RETRYSAFE_LEDGER: `${dir}/server.db`,
        },
      },
    );
    await started.client.request("tools/list", { _meta: {} });
    // Since the ninth fix the runtime reads the ID with core's reader too, so a badly formed ID
    // is refused by the runtime itself, in core's words, before anything is sent.
    const spaced = await started.client.call("create-refund", {
      charge: "ch_1",
      amount: 500,
      operation_id: "refund for order 42",
    });
    expect(spaced.error?.data?.code).toBe("idempotency_key_conflict");
    expect(spaced.error?.data?.reason).toBe("bad_format");
    expect(fake.count("create-refund")).toBe(0);
    // A refusal the server makes itself: a refund of both a charge and a payment intent.
    const reply = await started.client.call("create-refund", {
      charge: "ch_1",
      payment_intent: "pi_1",
      amount: 500,
      operation_id: "order-42",
    });
    expect(fake.count("create-refund")).toBe(0);
    expect(reply.result?.isError).toBe(true);
    const structuredContent = structuredOf(reply);
    expect(structuredContent.code).toBe("retrysafe.uncertain");
    expect(structuredContent.server_reason_code).toBe("invalid_arguments");
    const text = String((reply.result?.content as Array<{ text?: string }>)?.[0]?.text);
    expect(text).toContain("invalid_arguments");
    // The server's own sentence is not passed on.
    expect(JSON.stringify(reply.result)).not.toContain("Give either charge");
  });
});

function structuredOf(reply: { result?: Record<string, unknown> }): Record<string, unknown> {
  // What a client reads: the structured result, plus RetrySafe's own answer from
  // `_meta["com.retrysafe/answer"]` (the only place it is when the tool declares a schema).
  return {
    ...((reply.result?.structuredContent ?? {}) as Record<string, unknown>),
    ...(((reply.result?._meta as Record<string, unknown> | undefined)?.["com.retrysafe/answer"] ??
      {}) as Record<string, unknown>),
  };
}
