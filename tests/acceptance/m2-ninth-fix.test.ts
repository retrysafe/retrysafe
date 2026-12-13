/**
 * Milestone two, ninth review: an operation-ID refusal, followed word for word, never makes a
 * duplicate, wherever it comes from. Since the ninth fix there is one reader of an operation ID,
 * core's `readOperationId`, used by both runtimes, the hardened server kit and both hardened
 * servers, and one set of words for its refusals. Each test loses a reply, gets a refusal, does
 * exactly what the refusal says (running the `retrysafe ops list` command it prints when it does
 * not know the earlier ID), and counts the effects at the provider.
 *
 *   M2R9-1   the hardened Stripe server on its own, a number as the ID
 *   M2R9-2   the hardened Resend server on its own, a number as the ID
 *   M2R9-3   the stdio runtime with no carrier in front of the Stripe server, a number as the ID
 *   M2R9-3b  the same runtime: an argument ID next to the runtime's own ID in _meta is refused
 *            by the server, and following that refusal makes one refund
 *   M2R9-4   a number as idempotencyKey in _meta, through the stdio runtime
 *   M2R9-5   the same, through the HTTP runtime
 *   M2R9-6   two different IDs straight to the hardened Stripe server
 *   M2R9-7   two different IDs straight to the hardened Resend server
 *   M2R8-1h  M2R8-1 (a non-text ID that differs from the earlier one) through the HTTP runtime
 *   M2R8-1n  M2R8-1 with no carrier, stdio and HTTP: the non-text ID is in _meta
 *   M2R8-2h  M2R8-2 (two IDs inside _meta) through the HTTP runtime
 *   M2R8-2n  M2R8-2 with no carrier, stdio and HTTP
 *
 * All of these failed before this fix.
 * M2R9-1 to M2R9-7, M2R8-1n and M2R8-2n fail on behaviour: the servers answer "must be a
 * string", pick one of two IDs, or the runtime ignores a number in _meta. M2R8-1h and M2R8-2h
 * failed before only on the new wording and structured shape.
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { main } from "@retrysafe/cli";
import { loadProfile } from "@retrysafe/profiles";
import { FakeProvider } from "@retrysafe/tester";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanup as cleanupStdio,
  type Reply,
  type Started,
  startReady,
  tempDir,
} from "../../packages/proxy/test/harness.ts";
import {
  cleanup as cleanupHttp,
  errorOf,
  type Rig,
  startRig,
  structured,
} from "../../packages/proxy/test/http-harness.ts";
import { nodeArgsFor, StdioClient, type ToolReply } from "../../packages/sdk/test/support/child.ts";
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

const ADVICE =
  "Send the operation ID that was used before for this action, as text, in every place where you give an operation ID, with exactly the earlier details.";
const WARNING =
  "Do not drop it, switch to another ID or change the details: that could make the action run twice.";

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  await cleanupStdio();
  await cleanupHttp();
  for (const close of closers.splice(0).reverse()) await close();
});

function sleep(ms: number): Promise<void> {
  return new Promise((ok) => setTimeout(ok, ms));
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

/** Runs the `retrysafe ops list` command the refusal prints, exactly as printed. */
async function followOpsList(refusalText: string): Promise<string> {
  const commandLine = refusalText
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.startsWith("retrysafe ops list"));
  expect(commandLine, "the refusal prints the ops list command").toBeDefined();
  const argv = String(commandLine)
    .split(" ")
    .slice(1)
    .map((word) => word.replace(/^'|'$/g, ""));
  const listed = await runCli(argv);
  expect(listed.code, listed.err).toBe(0);
  return listed.out;
}

/** The checks every operation-ID refusal must pass. */
function expectIdRefusal(
  error: { code: number; message: string; data?: Record<string, unknown> } | undefined,
  reason: string,
  givenIds: unknown[],
): string {
  expect(error?.code).toBe(-32602);
  expect(error?.data).toEqual({
    code: "idempotency_key_conflict",
    reason,
    operation_id: null,
    given_ids: givenIds,
  });
  const text = String(error?.message);
  expect(text).toContain("Nothing was sent");
  expect(text).toContain(ADVICE);
  expect(text).toContain(WARNING);
  expect(text).toContain("retrysafe ops list");
  expect(text).not.toMatch(/must be a string|must be text|Invalid arguments/);
  return text;
}

function rpcErrorOf(reply: ToolReply) {
  return reply.structured.rpcError as
    | { code: number; message: string; data?: Record<string, unknown> }
    | undefined;
}

function structuredOf(reply: { result?: Record<string, unknown> }): Record<string, unknown> {
  // What a client reads: the structured result, plus RetrySafe's own answer from
  // `_meta["com.retrysafe/answer"]` (the only place it is when the tool declares a schema).
  return {
    ...((reply.result?.structuredContent ?? {}) as Record<string, unknown>),
    ...(((reply.result?._meta as Record<string, unknown> | undefined)?.["com.retrysafe/answer"] ??
      {}) as Record<string, unknown>),
  };
}

const REFUND = { charge: "ch_1", amount: 500 } as const;
const EMAIL = { from: "a@example.com", to: "delivered@resend.dev", subject: "hi", text: "x" };

// ---------------------------------------------------------------------------------------------
// The hardened servers on their own

async function bareStripe() {
  const fake = await startFakeStripe({});
  closers.push(() => fake.close());
  const dir = tempDir();
  const ledgerPath = join(dir, "server.db");
  const client = new StdioClient(process.execPath, nodeArgsFor(STRIPE_BIN), {
    STRIPE_SECRET_KEY: fake.apiKey,
    STRIPE_BASE_URL: fake.url,
    RETRYSAFE_LEDGER: ledgerPath,
    RETRYSAFE_HTTP_TIMEOUT_MS: "1500",
  });
  closers.push(() => client.close());
  await client.initialize();
  return { fake, client, ledgerPath };
}

async function bareResend() {
  const fake = await startFakeResend({});
  closers.push(() => fake.close());
  const dir = tempDir();
  const ledgerPath = join(dir, "server.db");
  const client = new StdioClient(process.execPath, nodeArgsFor(RESEND_BIN), {
    RESEND_API_KEY: fake.apiKey,
    RESEND_BASE_URL: fake.url,
    RETRYSAFE_LEDGER: ledgerPath,
    RETRYSAFE_HTTP_TIMEOUT_MS: "1500",
  });
  closers.push(() => client.close());
  await client.initialize();
  return { fake, client, ledgerPath };
}

describe("milestone two ninth review: one operation-ID reader, and its refusals followed word for word", () => {
  it("M2R9-1 the hardened Stripe server on its own: a number as the ID is refused in core's words, and following them makes one refund", async () => {
    const { fake, client, ledgerPath } = await bareStripe();
    // The refund commits, the reply hangs, the server's own check gets a 500: uncertain.
    fake.faults.push({ kind: "hang", commit: true });
    fake.faults.push({ kind: "status", status: 500, commit: false });
    const first = await client.call("create-refund", { ...REFUND, operation_id: "K" });
    expect(first.structured.code).toBe("retrysafe.uncertain");
    expect(fake.count("create-refund")).toBe(1);
    fake.faults.length = 0;

    const refused = await client.call("create-refund", { ...REFUND, operation_id: 5 });
    const text = expectIdRefusal(rpcErrorOf(refused), "not_text", [5]);
    expect(text).toContain(`retrysafe ops list --ledger ${ledgerPath}`);
    expect(fake.count("create-refund")).toBe(1);

    // Literally: check which ID was used before, then send it as text, earlier details.
    const listing = await followOpsList(text);
    expect(listing).toContain("K");
    const followed = await client.call("create-refund", { ...REFUND, operation_id: "K" });
    expect(followed.isError).toBe(false);
    expect(fake.count("create-refund")).toBe(1);
  }, 30_000);

  it("M2R9-2 the hardened Resend server on its own: a number as the ID is refused in core's words, and following them sends one email", async () => {
    const { fake, client, ledgerPath } = await bareResend();
    fake.faults.push({ kind: "hang", commit: true });
    fake.faults.push({ kind: "status", status: 500, commit: false });
    const first = await client.call("send-email", { ...EMAIL, operation_id: "K" });
    expect(first.structured.code).toBe("retrysafe.uncertain");
    expect(fake.emailCount).toBe(1);
    fake.faults.length = 0;

    const refused = await client.call("send-email", { ...EMAIL, operation_id: 5 });
    const text = expectIdRefusal(rpcErrorOf(refused), "not_text", [5]);
    expect(text).toContain(`retrysafe ops list --ledger ${ledgerPath}`);
    expect(fake.emailCount).toBe(1);

    const listing = await followOpsList(text);
    expect(listing).toContain("K");
    const followed = await client.call("send-email", { ...EMAIL, operation_id: "K" });
    expect(followed.isError).toBe(false);
    expect(fake.emailCount).toBe(1);
  }, 30_000);

  it("M2R9-6 two different IDs straight to the hardened Stripe server are refused, naming neither; following the refusal makes one refund", async () => {
    const { fake, client } = await bareStripe();
    fake.faults.push({ kind: "hang", commit: true });
    fake.faults.push({ kind: "status", status: 500, commit: false });
    const first = await client.call("create-refund", REFUND, { idempotencyKey: "J" });
    expect(first.structured.code).toBe("retrysafe.uncertain");
    expect(fake.count("create-refund")).toBe(1);
    fake.faults.length = 0;

    const argAndMeta = await client.call(
      "create-refund",
      { ...REFUND, operation_id: "K" },
      { idempotencyKey: "J" },
    );
    expectIdRefusal(rpcErrorOf(argAndMeta), "different_ids", ["K", "J"]);
    const twoMeta = await client.call("create-refund", REFUND, {
      "com.retrysafe/operation": { id: "L" },
      idempotencyKey: "J",
    });
    const text = expectIdRefusal(rpcErrorOf(twoMeta), "different_ids", ["L", "J"]);
    expect(fake.count("create-refund")).toBe(1);

    const listing = await followOpsList(text);
    expect(listing).toContain("J");
    const followed = await client.call(
      "create-refund",
      { ...REFUND, operation_id: "J" },
      { idempotencyKey: "J" },
    );
    expect(followed.isError).toBe(false);
    expect(fake.count("create-refund")).toBe(1);
  }, 30_000);

  it("M2R9-7 two different IDs straight to the hardened Resend server are refused, naming neither; following the refusal sends one email", async () => {
    const { fake, client } = await bareResend();
    fake.faults.push({ kind: "hang", commit: true });
    fake.faults.push({ kind: "status", status: 500, commit: false });
    const first = await client.call("send-email", EMAIL, { idempotencyKey: "J" });
    expect(first.structured.code).toBe("retrysafe.uncertain");
    expect(fake.emailCount).toBe(1);
    fake.faults.length = 0;

    const refused = await client.call(
      "send-email",
      { ...EMAIL, operation_id: "K" },
      { idempotencyKey: "J" },
    );
    const text = expectIdRefusal(rpcErrorOf(refused), "different_ids", ["K", "J"]);
    expect(fake.emailCount).toBe(1);

    const listing = await followOpsList(text);
    expect(listing).toContain("J");
    const followed = await client.call(
      "send-email",
      { ...EMAIL, operation_id: "J" },
      { idempotencyKey: "J" },
    );
    expect(followed.isError).toBe(false);
    expect(fake.emailCount).toBe(1);
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// The stdio runtime in front of the hardened Stripe server

async function stripeBehindRuntime(carrier: boolean) {
  const fake = await startFakeStripe({});
  closers.push(() => fake.close());
  const dir = tempDir();
  const serverLedger = join(dir, "server.db");
  const started = await startReady(
    { command: process.execPath, args: nodeArgsFor(STRIPE_BIN) },
    {
      dir,
      callTimeoutMs: 700,
      profiles: { "stripe/refunds.create": loadProfile(profilePath("stripe/refunds.create")) },
      toolProfileMap: { "create-refund": "stripe/refunds.create" },
      ...(carrier
        ? { keyCarriers: { "create-refund": { kind: "arg" as const, name: "operation_id" } } }
        : {}),
      env: {
        ...process.env,
        STRIPE_SECRET_KEY: fake.apiKey,
        STRIPE_BASE_URL: fake.url,
        RETRYSAFE_LEDGER: serverLedger,
        RETRYSAFE_HTTP_TIMEOUT_MS: "1500",
      },
    },
  );
  // Since the tenth fix the hardened Stripe server declares its carrier in tools/list, and a
  // runtime that has seen the listing uses it. "No carrier" here means a runtime that has not
  // been shown a declaration, so these tests keep covering the no-carrier behaviour that a
  // server which declares nothing still gets. The tenth-fix tests cover the declared route.
  if (carrier) await started.client.request("tools/list", { _meta: {} });
  return { fake, started, serverLedger };
}

function callWithMeta(
  started: Started,
  args: Record<string, unknown>,
  meta: Record<string, unknown>,
): Promise<Reply> {
  return started.client.request("tools/call", {
    name: "create-refund",
    arguments: args,
    _meta: meta,
  });
}

function expectNoNewEffect(reply: Reply): void {
  // With no carrier the runtime cannot check: the answer stays uncertain and nothing is sent.
  expect(reply.error).toBeUndefined();
  expect(structuredOf(reply).code).toBe("retrysafe.uncertain");
}

function expectRecovered(reply: Reply): void {
  expect(reply.error).toBeUndefined();
  expect(reply.result?.isError).not.toBe(true);
  expect(structuredOf(reply).code).not.toBe("retrysafe.uncertain");
}

describe("milestone two ninth review: the runtimes", () => {
  it("M2R9-3 stdio runtime with no carrier, Stripe behind it: a number as the ID is refused by the server in core's words, passed on whole, and following them sends nothing new", async () => {
    const { fake, started, serverLedger } = await stripeBehindRuntime(false);
    // The first refund, with the ID in every place: the runtime and the server both use K.
    fake.faults.push({ kind: "hang", commit: true });
    const first = await started.client.call("create-refund", { ...REFUND, operation_id: "K" }, "K");
    expect(structuredOf(first).code).toBe("retrysafe.uncertain");
    expect(fake.count("create-refund")).toBe(1);
    await sleep(2_500);

    const refused = await started.client.call("create-refund", { ...REFUND, operation_id: 5 });
    // The runtime does not read the argument without a carrier; the server refuses the number
    // and the runtime passes that refusal on whole. Its own ID is among the IDs given.
    expect(refused.error?.data?.reason).toBe("not_text");
    const given = refused.error?.data?.given_ids as unknown[];
    expect(given[0]).toBe(5);
    const text = expectIdRefusal(refused.error, "not_text", given);
    expect(text).toContain(`retrysafe ops list --ledger ${serverLedger}`);
    expect(fake.count("create-refund")).toBe(1);

    const listing = await followOpsList(text);
    expect(listing).toContain("K");
    const followed = await started.client.call(
      "create-refund",
      { ...REFUND, operation_id: "K" },
      "K",
    );
    expectNoNewEffect(followed);
    expect(fake.count("create-refund")).toBe(1);
  }, 30_000);

  it("M2R9-3b stdio runtime with no carrier: an argument ID next to the runtime's own ID is refused by the server before anything is sent, and following it makes one refund", async () => {
    const { fake, started } = await stripeBehindRuntime(false);
    const refused = await started.client.call("create-refund", { ...REFUND, operation_id: "K" });
    const given = refused.error?.data?.given_ids as unknown[];
    expect(given[0]).toBe("K");
    expect(given).toHaveLength(2);
    expectIdRefusal(refused.error, "different_ids", given);
    expect(fake.count("create-refund")).toBe(0);

    // Literally: K, as text, in every place.
    const followed = await started.client.call(
      "create-refund",
      { ...REFUND, operation_id: "K" },
      "K",
    );
    expectRecovered(followed);
    expect(fake.count("create-refund")).toBe(1);
    const again = await started.client.call("create-refund", { ...REFUND, operation_id: "K" }, "K");
    // This client never listed the tools, so the runtime does not know whether the tool declares
    // an output schema. The repeat has no kept result, so it is marked as an error (with no
    // structured content), in words that say the refund was made.
    expect(again.error).toBeUndefined();
    expect(again.result?.isError).toBe(true);
    const meta = (again.result?._meta ?? {}) as Record<string, unknown>;
    expect(meta["com.retrysafe/repeat"]).toMatchObject({ repeat_of_earlier_call: true });
    expect(structuredOf(again).code).toBe("retrysafe.repeat_without_result");
    expect(fake.count("create-refund")).toBe(1);
  }, 30_000);

  it("M2R9-4 stdio runtime: a number as idempotencyKey in _meta is refused, never sent, and following the refusal makes one refund", async () => {
    const { fake, started } = await stripeBehindRuntime(true);
    // The same number twice: both refused, nothing sent (before the fix: two refunds).
    for (let i = 0; i < 2; i++) {
      const numeric = await callWithMeta(started, { ...REFUND }, { idempotencyKey: 5 });
      expectIdRefusal(numeric.error, "not_text", [5]);
    }
    expect(fake.count("create-refund")).toBe(0);

    fake.faults.push({ kind: "hang", commit: true });
    const first = await callWithMeta(started, { ...REFUND }, { idempotencyKey: "5" });
    expect(structuredOf(first).code).toBe("retrysafe.uncertain");
    expect(fake.count("create-refund")).toBe(1);
    await sleep(2_500);

    const refused = await callWithMeta(
      started,
      { ...REFUND },
      { "com.retrysafe/operation": { id: "K" }, idempotencyKey: 5 },
    );
    const text = expectIdRefusal(refused.error, "not_text", ["K", 5]);
    expect(fake.count("create-refund")).toBe(1);

    const listing = await followOpsList(text);
    expect(listing).toContain("5");
    const followed = await callWithMeta(
      started,
      { ...REFUND, operation_id: "5" },
      { "com.retrysafe/operation": { id: "5" }, idempotencyKey: "5" },
    );
    expectRecovered(followed);
    expect(fake.count("create-refund")).toBe(1);
  }, 30_000);

  it("M2R9-5 HTTP runtime: a number as idempotencyKey in _meta is refused, never sent, and following the refusal makes one email", async () => {
    const { rig, provider, forwarded } = await emailRig(true);
    for (let i = 0; i < 2; i++) {
      const numeric = await rig.post("tools/call", {
        name: "send_email",
        arguments: BASE,
        _meta: { idempotencyKey: 5 },
      });
      expectIdRefusal(errorOf(numeric), "not_text", [5]);
    }
    expect(forwarded()).toBe(0);
    expect(provider.effects()).toHaveLength(0);

    const first = await rig.post("tools/call", {
      name: "send_email",
      arguments: BASE,
      _meta: { idempotencyKey: "5" },
    });
    expect(structured(first).code).toBe("retrysafe.uncertain");
    expect(provider.effects()).toHaveLength(1);
    const sent = forwarded();

    const refused = await rig.post("tools/call", {
      name: "send_email",
      arguments: BASE,
      _meta: { idempotencyKey: 5 },
    });
    const text = expectIdRefusal(errorOf(refused), "not_text", [5]);
    expect(forwarded()).toBe(sent);

    const listing = await followOpsList(text);
    expect(listing).toContain("5");
    const followed = await rig.post("tools/call", {
      name: "send_email",
      arguments: { ...BASE, idempotency_key: "5" },
      _meta: { "com.retrysafe/operation": { id: "5" }, idempotencyKey: "5" },
    });
    expect(followed.json?.error).toBeUndefined();
    expect(structured(followed).code).not.toBe("retrysafe.uncertain");
    expect(provider.effects()).toHaveLength(1);
  });

  it("M2R8-1h HTTP runtime: a non-text ID that differs from the earlier one is refused, and following the advice makes one email", async () => {
    const { rig, provider, forwarded } = await emailRig(true);
    const first = await rig.call("send_email", { ...BASE, idempotency_key: "K" });
    expect(structured(first).code).toBe("retrysafe.uncertain");
    expect(provider.effects()).toHaveLength(1);
    const sent = forwarded();

    const refused = await rig.call("send_email", { ...BASE, idempotency_key: 5 });
    const text = expectIdRefusal(errorOf(refused), "not_text", [5]);
    expect(forwarded()).toBe(sent);
    const listing = await followOpsList(text);
    expect(listing).toContain("K");

    const followed = await rig.call("send_email", { ...BASE, idempotency_key: "K" });
    expect(followed.json?.error).toBeUndefined();
    expect(structured(followed).code).not.toBe("retrysafe.uncertain");
    expect(provider.effects()).toHaveLength(1);
  });

  it("M2R8-1n no carrier, stdio and HTTP: a non-text ID in _meta that differs from the earlier one is refused, and following the advice sends nothing new", async () => {
    const { fake, started } = await stripeBehindRuntime(false);
    fake.faults.push({ kind: "hang", commit: true });
    const first = await started.client.call("create-refund", { ...REFUND }, "K");
    expect(structuredOf(first).code).toBe("retrysafe.uncertain");
    expect(fake.count("create-refund")).toBe(1);
    await sleep(2_500);
    const refused = await callWithMeta(started, { ...REFUND }, { idempotencyKey: 5 });
    const text = expectIdRefusal(refused.error, "not_text", [5]);
    expect(fake.count("create-refund")).toBe(1);
    expect(await followOpsList(text)).toContain("K");
    const followed = await callWithMeta(
      started,
      { ...REFUND },
      { "com.retrysafe/operation": { id: "K" }, idempotencyKey: "K" },
    );
    expectNoNewEffect(followed);
    expect(fake.count("create-refund")).toBe(1);

    const { rig, provider, forwarded } = await emailRig(false);
    const httpFirst = await rig.call("send_email", { ...BASE }, "K");
    expect(structured(httpFirst).code).toBe("retrysafe.uncertain");
    expect(provider.effects()).toHaveLength(1);
    const sent = forwarded();
    const httpRefused = await rig.post("tools/call", {
      name: "send_email",
      arguments: BASE,
      _meta: { idempotencyKey: 5 },
    });
    const httpText = expectIdRefusal(errorOf(httpRefused), "not_text", [5]);
    expect(forwarded()).toBe(sent);
    expect(await followOpsList(httpText)).toContain("K");
    const httpFollowed = await rig.post("tools/call", {
      name: "send_email",
      arguments: BASE,
      _meta: { "com.retrysafe/operation": { id: "K" }, idempotencyKey: "K" },
    });
    expect(httpFollowed.json?.error).toBeUndefined();
    expect(structured(httpFollowed).code).toBe("retrysafe.uncertain");
    expect(forwarded()).toBe(sent);
    expect(provider.effects()).toHaveLength(1);
  }, 30_000);

  it("M2R8-2h HTTP runtime: two different IDs inside _meta are refused before anything is sent, and sending the earlier one in every place makes one email", async () => {
    const { rig, provider, forwarded } = await emailRig(true);
    const first = await rig.call("send_email", { ...BASE }, "K");
    expect(structured(first).code).toBe("retrysafe.uncertain");
    expect(provider.effects()).toHaveLength(1);
    const sent = forwarded();

    const refused = await rig.post("tools/call", {
      name: "send_email",
      arguments: BASE,
      _meta: { "com.retrysafe/operation": { id: "J" }, idempotencyKey: "K" },
    });
    const text = expectIdRefusal(errorOf(refused), "different_ids", ["J", "K"]);
    expect(forwarded()).toBe(sent);
    expect(await followOpsList(text)).toContain("K");

    const followed = await rig.post("tools/call", {
      name: "send_email",
      arguments: { ...BASE, idempotency_key: "K" },
      _meta: { "com.retrysafe/operation": { id: "K" }, idempotencyKey: "K" },
    });
    expect(followed.json?.error).toBeUndefined();
    expect(structured(followed).code).not.toBe("retrysafe.uncertain");
    expect(provider.effects()).toHaveLength(1);
  });

  it("M2R8-2n no carrier, stdio and HTTP: two different IDs inside _meta are refused before anything is sent, and sending the earlier one sends nothing new", async () => {
    const { fake, started } = await stripeBehindRuntime(false);
    fake.faults.push({ kind: "hang", commit: true });
    const first = await started.client.call("create-refund", { ...REFUND }, "K");
    expect(structuredOf(first).code).toBe("retrysafe.uncertain");
    await sleep(2_500);
    const refused = await callWithMeta(
      started,
      { ...REFUND },
      { "com.retrysafe/operation": { id: "J" }, idempotencyKey: "K" },
    );
    const text = expectIdRefusal(refused.error, "different_ids", ["J", "K"]);
    expect(fake.count("create-refund")).toBe(1);
    expect(await followOpsList(text)).toContain("K");
    const followed = await callWithMeta(
      started,
      { ...REFUND },
      { "com.retrysafe/operation": { id: "K" }, idempotencyKey: "K" },
    );
    expectNoNewEffect(followed);
    expect(fake.count("create-refund")).toBe(1);

    const { rig, provider, forwarded } = await emailRig(false);
    const httpFirst = await rig.call("send_email", { ...BASE }, "K");
    expect(structured(httpFirst).code).toBe("retrysafe.uncertain");
    const sent = forwarded();
    const httpRefused = await rig.post("tools/call", {
      name: "send_email",
      arguments: BASE,
      _meta: { "com.retrysafe/operation": { id: "J" }, idempotencyKey: "K" },
    });
    expectIdRefusal(errorOf(httpRefused), "different_ids", ["J", "K"]);
    expect(forwarded()).toBe(sent);
    const httpFollowed = await rig.post("tools/call", {
      name: "send_email",
      arguments: BASE,
      _meta: { "com.retrysafe/operation": { id: "K" }, idempotencyKey: "K" },
    });
    expect(httpFollowed.json?.error).toBeUndefined();
    expect(forwarded()).toBe(sent);
    expect(provider.effects()).toHaveLength(1);
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// HTTP runtime in front of a server that takes its key as the argument `idempotency_key`

const BASE = { to: "a@example.com", subject: "hi", body: "hello" };

async function emailRig(carrier: boolean): Promise<{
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
