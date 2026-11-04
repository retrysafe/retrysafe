/**
 * Milestone two, fourth review: the argument carrier must not replace the agent's own key.
 *
 * When the person running the runtime says a tool takes its key as an argument
 * (`--profile tool=file.yaml:carrier=arg:<name>`), the runtime used to overwrite whatever the
 * agent had put in that argument with a new key of its own. An agent that sent the same refund
 * twice with the same operation ID, exactly as the hardened Stripe server tells it is safe,
 * then got two refunds. The rule now: a non-empty value the agent put in that argument IS its
 * operation ID, passed through unchanged. Only an absent or empty argument is filled in.
 *
 *   R4-1  stdio runtime in front of the hardened Stripe server: two identical calls, one refund
 *   R4-2  stdio runtime in front of the hardened Resend server: two identical calls, one email
 *   R4-3  HTTP runtime in front of a server that takes its key as an argument: one effect
 *   R4-4  an argument that differs from the operation ID in _meta is refused, nothing is sent
 *   R4-5  an argument that is absent or empty is filled in by the runtime, as before
 *
 * R4-1 to R4-4 failed before the fix (R4-1 to R4-3 make two effects each, R4-4 sends the call).
 */
import { fileURLToPath } from "node:url";
import { loadProfile } from "@retrysafe/profiles";
import type { McpKeyCarrier } from "@retrysafe/proxy";
import { FakeProvider } from "@retrysafe/tester";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup as cleanupStdio, startReady, tempDir } from "../../packages/proxy/test/harness.ts";
import {
  cleanup as cleanupHttp,
  errorOf,
  startRig,
} from "../../packages/proxy/test/http-harness.ts";
import { nodeArgsFor } from "../../packages/sdk/test/support/child.ts";
import { startFakeResend } from "../../packages/servers/resend/test/fake-resend.ts";
import { startFakeStripe } from "../../packages/servers/stripe/test/fake-stripe.ts";

const DAY = 86_400_000;
const STRIPE_BIN = fileURLToPath(
  new URL("../../packages/servers/stripe/src/bin.ts", import.meta.url),
);
const RESEND_BIN = fileURLToPath(
  new URL("../../packages/servers/resend/src/bin.ts", import.meta.url),
);
const profilePath = (name: string): string =>
  fileURLToPath(new URL(`../../profiles/${name}.yaml`, import.meta.url));

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  await cleanupStdio();
  await cleanupHttp();
  for (const close of closers.splice(0).reverse()) await close();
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

describe("fourth review: an argument carrier keeps the agent's own operation ID", () => {
  it("R4-1 stdio runtime in front of the hardened Stripe server: the same refund twice with the agent's own ID is one refund", async () => {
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
    const args = { charge: "ch_1", amount: 500, operation_id: "refund-42" };
    const first = await started.client.call("create-refund", args);
    const second = await started.client.call("create-refund", args);

    expect(fake.count("create-refund")).toBe(1);
    expect(structuredOf(first).id).toBe("re_000001");
    // Stripe saw the agent's own key, not one the runtime made up.
    expect(
      fake.requests.filter((r) => r.method === "POST").map((r) => r.headers["idempotency-key"]),
    ).toEqual(["refund-42"]);
    // The second answer says it is the earlier result.
    expect(second.error).toBeUndefined();
    expect(second.result?.isError).not.toBe(true);
    expect(JSON.stringify(second.result)).toContain("earlier request");
    expect(structuredOf(second).retrysafe).toBeUndefined();
    const marker = (second.result?._meta as Record<string, unknown> | undefined)?.[
      "com.retrysafe/repeat"
    ] as { repeat_of_earlier_call?: boolean } | undefined;
    expect(marker?.repeat_of_earlier_call).toBe(true);
  });

  it("R4-2 stdio runtime in front of the hardened Resend server: the same email twice with the agent's own ID is one email", async () => {
    const fake = await startFakeResend({});
    closers.push(() => fake.close());
    const dir = tempDir();
    const started = await startReady(
      { command: process.execPath, args: nodeArgsFor(RESEND_BIN) },
      {
        dir,
        profiles: { "resend/emails.send": loadProfile(profilePath("resend/emails.send")) },
        toolProfileMap: { "send-email": "resend/emails.send" },
        keyCarriers: { "send-email": { kind: "arg", name: "operation_id" } },
        env: {
          ...process.env,
          RESEND_API_KEY: fake.apiKey,
          RESEND_BASE_URL: fake.url,
          RETRYSAFE_LEDGER: `${dir}/server.db`,
        },
      },
    );
    await started.client.request("tools/list", { _meta: {} });
    const args = {
      from: "Shop <orders@example.com>",
      to: "b@example.com",
      subject: "Order",
      text: "Thanks",
      operation_id: "email-42",
    };
    const first = await started.client.call("send-email", args);
    const second = await started.client.call("send-email", args);

    expect(fake.emailCount).toBe(1);
    expect(structuredOf(first).id).toBe("email_000001");
    expect(fake.sends.map((r) => r.headers["idempotency-key"])).toEqual(["email-42"]);
    expect(second.error).toBeUndefined();
    expect(JSON.stringify(second.result)).toContain("earlier request");
  });

  it("R4-3 HTTP runtime in front of a server that takes its key as an argument: the same email twice with the agent's own key is one effect", async () => {
    const provider = new FakeProvider({
      defaultOperation: { idempotency: "keyed", errorStyle: "resend" },
      keyTtlMs: DAY,
    });
    const carrier: McpKeyCarrier = { kind: "arg", name: "idempotency_key" };
    const rig = await startRig(
      { provider, honorMetaKey: false, honorArgumentKey: true },
      {
        profiles: { "resend/emails.send": loadProfile(profilePath("resend/emails.send")) },
        toolProfileMap: { send_email: "resend/emails.send" },
        keyCarriers: { send_email: carrier },
      },
    );
    await rig.post("tools/list", { _meta: {} });
    const args = {
      to: "a@example.com",
      subject: "hi",
      body: "hello",
      idempotency_key: "agent-key-1",
    };
    const first = await rig.call("send_email", args);
    const second = await rig.call("send_email", args);

    expect(provider.effects()).toHaveLength(1);
    expect(first.json?.error).toBeUndefined();
    expect(second.json?.error).toBeUndefined();
    // Whatever reached the server carried the agent's key, never one the runtime made up.
    const sent = rig.upstream.fake.calls.map((c) => c.arguments.idempotency_key);
    expect(sent.length).toBeGreaterThan(0);
    for (const key of sent) expect(key).toBe("agent-key-1");
  });

  it("R4-4 two different operation IDs (argument and _meta) are refused as a conflict, and nothing is sent", async () => {
    const provider = new FakeProvider({
      defaultOperation: { idempotency: "keyed", errorStyle: "resend" },
      keyTtlMs: DAY,
    });
    const rig = await startRig(
      { provider, honorMetaKey: false, honorArgumentKey: true },
      {
        profiles: { "resend/emails.send": loadProfile(profilePath("resend/emails.send")) },
        toolProfileMap: { send_email: "resend/emails.send" },
        keyCarriers: { send_email: { kind: "arg", name: "idempotency_key" } },
      },
    );
    await rig.post("tools/list", { _meta: {} });
    const args = { to: "a@example.com", subject: "hi", body: "hello", idempotency_key: "key-A" };
    const reply = await rig.call("send_email", args, "key-B");

    const error = errorOf(reply);
    expect(error.data?.code).toBe("idempotency_key_conflict");
    expect(error.message).toContain("two different operation IDs");
    expect(provider.effects()).toHaveLength(0);
    expect(rig.upstream.fake.calls).toHaveLength(0);

    // The same ID in both places is fine, and is sent once.
    const same = await rig.call("send_email", args, "key-A");
    expect(same.json?.error).toBeUndefined();
    expect(provider.effects()).toHaveLength(1);
  });

  it("R4-5 an absent or empty key argument is filled in by the runtime with its own operation ID", async () => {
    const provider = new FakeProvider({
      defaultOperation: { idempotency: "keyed", errorStyle: "resend" },
      keyTtlMs: DAY,
    });
    const rig = await startRig(
      { provider, honorMetaKey: false, honorArgumentKey: true },
      {
        profiles: { "resend/emails.send": loadProfile(profilePath("resend/emails.send")) },
        toolProfileMap: { send_email: "resend/emails.send" },
        keyCarriers: { send_email: { kind: "arg", name: "idempotency_key" } },
      },
    );
    await rig.post("tools/list", { _meta: {} });
    const base = { to: "a@example.com", subject: "hi", body: "hello" };
    await rig.call("send_email", { ...base, subject: "absent" });
    await rig.call("send_email", { ...base, subject: "empty", idempotency_key: "" });
    await rig.call("send_email", { ...base, subject: "meta" }, "meta-id-1");

    const sent = rig.upstream.fake.calls.map((c) => c.arguments.idempotency_key);
    expect(sent).toHaveLength(3);
    expect(sent[0]).toMatch(/^[0-9A-Z]{26}$/);
    expect(sent[1]).toMatch(/^[0-9A-Z]{26}$/);
    // An ID the agent gave in _meta becomes the argument too.
    expect(sent[2]).toBe("meta-id-1");
    expect(provider.effects()).toHaveLength(3);
  });
});
