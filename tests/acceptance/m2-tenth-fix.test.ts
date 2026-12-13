/**
 * Milestone two, tenth review: RetrySafe-authored text that an agent follows literally never
 * leads to a duplicate, and the runtime in front of a hardened server is not a dead end for an
 * agent that can only fill in tool arguments.
 *
 *   M2R10-1   the hardened Stripe server on its own: after a lost refund with ID K, a retry with
 *             no ID is refused; following the refusal's "sent it before" branch with K gives the
 *             original refund and one refund in all, and the ops list command it prints shows K
 *   M2R10-2   the hardened Stripe server on its own: a bad-format ID on a first call is told
 *             what a first call may carry, after the earlier-ID advice; following it makes one
 *             refund
 *   M2R10-3   both hardened servers declare their carrier on every mutating tool, in the tool's
 *             _meta, and on no read-only tool
 *   M2R10-4   `retrysafe run -- <Stripe server>` with a profile and no carrier option: the
 *             runtime reads the declared argument as the ID, prints one line saying so, an agent that
 *             only fills in arguments sends a refund with operation_id K, and after a lost reply
 *             the retry with K is blocked (revised in the eleventh fix: a declaration never
 *             allows a re-send)
 *   M2R10-4b  the same with no profile at all: the refund goes through under K, and after a lost
 *             reply the retry is blocked with nothing new sent (no profile, no replay)
 *   M2R10-4c  an explicit --profile carrier setting always wins over the declaration
 *   M2R10-5   the HTTP runtime uses a declared carrier the same way (a fake MCP server whose
 *             tools/list declares it), prints one line, and recovers one email
 *   M2R10-6   a server that declares nothing behaves exactly as before
 *
 * Before this fix, every test here failed except M2R10-4c and
 * M2R10-6, which guard behaviour that must not change: the no-ID refusal names no earlier ID, a
 * bad-format refusal has no first-call sentence, no server declares a carrier, and the runtime
 * never reads one.
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { main } from "@retrysafe/cli";
import { loadProfile } from "@retrysafe/profiles";
import { FakeProvider } from "@retrysafe/tester";
import { afterEach, describe, expect, it } from "vitest";
import { CARRIER_META_KEY, ToolPolicy } from "../../packages/proxy/src/common.ts";
import {
  cleanup as cleanupHttp,
  errorOf,
  startRig,
  structured,
} from "../../packages/proxy/test/http-harness.ts";
import { CARRIER_META_KEY as SERVER_CARRIER_META_KEY } from "../../packages/sdk/src/index.ts";
import { nodeArgsFor, StdioClient, tempDir } from "../../packages/sdk/test/support/child.ts";
import { startFakeResend } from "../../packages/servers/resend/test/fake-resend.ts";
import { startFakeStripe } from "../../packages/servers/stripe/test/fake-stripe.ts";

const DAY = 86_400_000;
const STRIPE_BIN = fileURLToPath(
  new URL("../../packages/servers/stripe/src/bin.ts", import.meta.url),
);
const RESEND_BIN = fileURLToPath(
  new URL("../../packages/servers/resend/src/bin.ts", import.meta.url),
);
const CLI_BIN = fileURLToPath(new URL("../../packages/cli/src/bin.ts", import.meta.url));
const profilePath = (name: string): string =>
  fileURLToPath(new URL(`../../profiles/${name}.yaml`, import.meta.url));

const REFUND = { charge: "ch_1", amount: 500 } as const;
const EARLIER_ID_ADVICE =
  "Send the operation ID that was used before for this action, as text, in every place where you give an operation ID, with exactly the earlier details.";
const FIRST_CALL_ADVICE =
  "If this is the first time you send this action, send a well-formed operation ID (1 to 255 visible characters, no spaces), or none.";
const SENT_BEFORE =
  "If you sent this refund before, send it again with the operation ID you used then, as text, with exactly the same details. If you do not know it, check before sending:";
const NEVER_ASKED =
  "Only if this is a refund you have never asked for before, choose a new operation ID and use that same ID on every retry.";
const NOTICE = "reading the agent's operation ID from the argument that the server declares";

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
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

describe("milestone two tenth review: refusal text followed literally, and the declared carrier", () => {
  it("M2R10-1 a lost refund with ID K, then a retry with no ID: refused; following 'sent it before' with K gives the original and one refund", async () => {
    const { fake, client, ledgerPath } = await bareStripe();
    // The refund commits, the reply hangs, the server's own check gets a 500: uncertain.
    fake.faults.push({ kind: "hang", commit: true });
    fake.faults.push({ kind: "status", status: 500, commit: false });
    const first = await client.call("create-refund", { ...REFUND, operation_id: "K" });
    expect(first.structured.code).toBe("retrysafe.uncertain");
    expect(fake.count("create-refund")).toBe(1);
    fake.faults.length = 0;

    const refused = await client.call("create-refund", { ...REFUND });
    expect(refused.isError).toBe(true);
    expect(refused.structured.code).toBe("operation_id_required");
    expect(refused.text).toContain("No refund was made and nothing was sent.");
    expect(refused.text).toContain(SENT_BEFORE);
    expect(refused.text).toContain(NEVER_ASKED);
    // The earlier-ID branch comes first, the new-ID branch last.
    expect(refused.text.indexOf(SENT_BEFORE)).toBeLessThan(refused.text.indexOf(NEVER_ASKED));
    expect(refused.text).toContain(`retrysafe ops list --ledger ${ledgerPath}`);
    expect(refused.text).not.toMatch(/send it with an operation_id, as text, and send that same/i);
    expect(fake.count("create-refund")).toBe(1);

    // Literally: find the ID used before with the printed command, send it with the same details.
    const listing = await followOpsList(refused.text);
    expect(listing).toContain("K");
    const followed = await client.call("create-refund", { ...REFUND, operation_id: "K" });
    expect(followed.isError).toBe(false);
    expect(followed.structured.code).not.toBe("retrysafe.uncertain");
    expect(fake.count("create-refund")).toBe(1);
  }, 30_000);

  it("M2R10-2 a badly formed ID on a first call is told what a first call may carry, after the earlier-ID advice; following it makes one refund", async () => {
    const { fake, client } = await bareStripe();
    const refused = await client.call("create-refund", { ...REFUND, operation_id: "K 2" });
    const error = refused.structured.rpcError as { message: string; data: { reason: string } };
    expect(error.data.reason).toBe("bad_format");
    expect(error.message).toContain(EARLIER_ID_ADVICE);
    expect(error.message).toContain(FIRST_CALL_ADVICE);
    expect(error.message.indexOf(EARLIER_ID_ADVICE)).toBeLessThan(
      error.message.indexOf(FIRST_CALL_ADVICE),
    );
    expect(fake.count("create-refund")).toBe(0);

    const followed = await client.call("create-refund", { ...REFUND, operation_id: "K2" });
    expect(followed.isError).toBe(false);
    expect(fake.count("create-refund")).toBe(1);

    // The other refusals do not carry the sentence: they are never a first call's mistake.
    const twoIds = await client.call(
      "create-refund",
      { ...REFUND, operation_id: "K2" },
      { idempotencyKey: "J" },
    );
    const twoText = (twoIds.structured.rpcError as { message: string }).message;
    expect(twoText).toContain(EARLIER_ID_ADVICE);
    expect(twoText).not.toContain(FIRST_CALL_ADVICE);
  }, 30_000);

  it("M2R10-3 every mutating tool of both hardened servers declares its carrier in _meta; read-only tools declare none", async () => {
    // The key the servers write is the key the runtime reads.
    expect(SERVER_CARRIER_META_KEY).toBe(CARRIER_META_KEY);
    const stripe = await bareStripe();
    const fakeResend = await startFakeResend({});
    closers.push(() => fakeResend.close());
    const resend = new StdioClient(process.execPath, nodeArgsFor(RESEND_BIN), {
      RESEND_API_KEY: fakeResend.apiKey,
      RESEND_BASE_URL: fakeResend.url,
      RETRYSAFE_LEDGER: join(tempDir(), "resend.db"),
    });
    closers.push(() => resend.close());
    await resend.initialize();

    for (const [name, client, mutating] of [
      ["stripe", stripe.client, ["create-refund", "create-payment-intent", "create-customer"]],
      ["resend", resend, ["send-email"]],
    ] as const) {
      const listed = (await client.request("tools/list", { _meta: {} })).result as {
        tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean }; _meta?: unknown }>;
      };
      const declaring = listed.tools
        .filter((t) => (t._meta as Record<string, unknown> | undefined) !== undefined)
        .map((t) => t.name);
      expect(declaring.sort(), name).toEqual([...mutating].sort());
      for (const tool of listed.tools) {
        if (mutating.includes(tool.name as never)) {
          expect(tool._meta, `${name} ${tool.name}`).toEqual({
            "com.retrysafe/carrier": "arg:operation_id",
          });
        } else {
          expect(tool.annotations?.readOnlyHint, `${name} ${tool.name}`).toBe(true);
        }
      }
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// `retrysafe run` in front of the hardened Stripe server, with no carrier option

interface RuntimeOptions {
  /** The `--profile` value, or none for no profile at all. */
  readonly profile?: string;
}

async function runtimeInFrontOfStripe(options: RuntimeOptions) {
  const fake = await startFakeStripe({});
  closers.push(() => fake.close());
  const dir = tempDir();
  const argv = [
    ...nodeArgsFor(CLI_BIN),
    "run",
    "--ledger",
    join(dir, "runtime.db"),
    "--call-timeout-ms",
    "700",
    ...(options.profile === undefined ? [] : ["--profile", options.profile]),
    "--",
    process.execPath,
    ...nodeArgsFor(STRIPE_BIN),
  ];
  const client = new StdioClient(process.execPath, argv, {
    STRIPE_SECRET_KEY: fake.apiKey,
    STRIPE_BASE_URL: fake.url,
    RETRYSAFE_LEDGER: join(dir, "server.db"),
    RETRYSAFE_HTTP_TIMEOUT_MS: "1500",
  });
  closers.push(() => client.close());
  await client.initialize();
  await client.request("tools/list", { _meta: {} });
  const stderr = () => client.stderr.join("");
  return { fake, client, stderr };
}

const noticeCount = (text: string): number => text.split(NOTICE).length - 1;

describe("milestone two tenth review: retrysafe run uses a carrier the server declares", () => {
  it("M2R10-4 with a profile and no carrier option: an argument-only agent sends operation_id K, and after a lost reply the retry with K is blocked, nothing sent (the declaration only reads the ID)", async () => {
    const { fake, client, stderr } = await runtimeInFrontOfStripe({
      profile: `create-refund=${profilePath("stripe/refunds.create")}`,
    });
    // One line, naming the tool and the argument, printed when the tools are listed.
    expect(noticeCount(stderr())).toBe(1);
    expect(stderr()).toContain("create-refund (arg:operation_id)");
    await client.request("tools/list", { _meta: {} });
    expect(noticeCount(stderr())).toBe(1);

    // An agent that only fills in arguments: no _meta of its own.
    fake.faults.push({ kind: "hang", commit: true });
    const first = await client.call("create-refund", { ...REFUND, operation_id: "K" });
    expect(first.structured.code).toBe("retrysafe.uncertain");
    expect(fake.count("create-refund")).toBe(1);
    await sleep(2_500);

    // The declaration is the server's word about itself: it reads the ID, it never allows a
    // re-send. Only the operator's own carrier does (see M2R10-4d).
    const retried = await client.call("create-refund", { ...REFUND, operation_id: "K" });
    expect(retried.raw.error).toBeUndefined();
    expect(retried.structured.code).toBe("retrysafe.uncertain");
    expect(fake.count("create-refund")).toBe(1);
    const again = await client.call("create-refund", { ...REFUND, operation_id: "K" });
    expect(again.structured.code).toBe("retrysafe.uncertain");
    expect(fake.count("create-refund")).toBe(1);
  }, 30_000);

  it("M2R10-4b with no profile at all: the refund goes through under K; after a lost reply the retry with K is blocked and nothing new is sent", async () => {
    const { fake, client, stderr } = await runtimeInFrontOfStripe({});
    expect(noticeCount(stderr())).toBe(1);

    const ok = await client.call("create-refund", { ...REFUND, operation_id: "ok-1" });
    expect(ok.raw.error).toBeUndefined();
    expect(ok.isError).toBe(false);
    expect(fake.count("create-refund")).toBe(1);

    fake.faults.push({ kind: "hang", commit: true });
    const first = await client.call("create-refund", { ...REFUND, amount: 700, operation_id: "K" });
    expect(first.structured.code).toBe("retrysafe.uncertain");
    expect(fake.count("create-refund")).toBe(2);
    await sleep(2_500);
    // No profile means no replay: the runtime blocks, in its own words, and sends nothing.
    const retried = await client.call("create-refund", {
      ...REFUND,
      amount: 700,
      operation_id: "K",
    });
    expect(retried.raw.error).toBeUndefined();
    expect(retried.structured.code).toBe("retrysafe.uncertain");
    expect(fake.count("create-refund")).toBe(2);
  }, 30_000);

  it("M2R10-4c an explicit carrier setting always wins over the declaration", async () => {
    const { fake, client, stderr } = await runtimeInFrontOfStripe({
      profile: `create-refund=${profilePath("stripe/refunds.create")}:carrier=arg:nope`,
    });
    // The operator named an argument the tool does not list: that is refused, and the server's
    // own declaration does not take its place.
    expect(stderr()).toContain("carrier=arg:nope refused");
    // The line, if any, lists only the tools the operator set nothing for.
    expect(stderr()).not.toContain("create-refund (arg:");
    const refused = await client.call("create-refund", { ...REFUND, operation_id: "K" });
    const error = refused.structured.rpcError as { data: { reason: string } };
    expect(error.data.reason).toBe("different_ids");
    expect(fake.count("create-refund")).toBe(0);
  }, 30_000);

  it("M2R10-4d an explicit carrier=arg:operation_id still works, and the declaration line does not list that tool", async () => {
    const { fake, client, stderr } = await runtimeInFrontOfStripe({
      profile: `create-refund=${profilePath("stripe/refunds.create")}:carrier=arg:operation_id`,
    });
    expect(stderr()).not.toContain("create-refund (arg:");
    expect(stderr()).toContain("create-payment-intent (arg:operation_id)");
    fake.faults.push({ kind: "hang", commit: true });
    const first = await client.call("create-refund", { ...REFUND, operation_id: "K" });
    expect(first.structured.code).toBe("retrysafe.uncertain");
    await sleep(2_500);
    const retried = await client.call("create-refund", { ...REFUND, operation_id: "K" });
    expect(retried.isError).toBe(false);
    expect(retried.structured.code).not.toBe("retrysafe.uncertain");
    expect(fake.count("create-refund")).toBe(1);
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// The HTTP runtime in front of an MCP server whose tools/list declares a carrier

const BASE = { to: "a@example.com", subject: "hi", body: "hello" };

async function declaringEmailRig(declare: boolean) {
  const provider = new FakeProvider({
    defaultOperation: { idempotency: "keyed", errorStyle: "resend" },
    keyTtlMs: DAY,
  });
  const warnings: string[] = [];
  let fakeRef: { handleMessage(message: unknown, options: object): Promise<unknown> } | undefined;
  const rig = await startRig(
    {
      provider,
      honorMetaKey: false,
      honorArgumentKey: true,
      faults: [{ tool: "send_email", call: [1, 2], fault: { kind: "commit-then-drop" } }],
      // Answer tools/list from the fake server, adding the declaration to send_email.
      intercept: async (seen, res) => {
        if (seen.body?.method !== "tools/list" || fakeRef === undefined) return false;
        const response = (await fakeRef.handleMessage(seen.body, {})) as {
          result: { tools: Array<Record<string, unknown>> };
        };
        if (declare) {
          for (const tool of response.result.tools) {
            if (tool.name === "send_email") {
              tool._meta = { "com.retrysafe/carrier": "arg:idempotency_key" };
            }
          }
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(response));
        return true;
      },
    },
    {
      profiles: { "resend/emails.send": loadProfile(profilePath("resend/emails.send")) },
      toolProfileMap: { send_email: "resend/emails.send" },
      warn: (message) => warnings.push(message),
    },
  );
  fakeRef = rig.upstream.fake;
  await rig.post("tools/list", { _meta: {} });
  return { rig, provider, warnings, forwarded: () => rig.upstream.fake.calls.length };
}

describe("milestone two tenth review: the HTTP runtime and servers that declare nothing", () => {
  it("M2R10-5 HTTP runtime with no carrier option: the declared argument is the operation ID, one line is printed, and a lost send stays uncertain with one email", async () => {
    const { rig, provider, warnings, forwarded } = await declaringEmailRig(true);
    expect(warnings.filter((w) => w.includes(NOTICE))).toHaveLength(1);
    expect(warnings.join("\n")).toContain("send_email (arg:idempotency_key)");
    await rig.post("tools/list", { _meta: {} });
    expect(warnings.filter((w) => w.includes(NOTICE))).toHaveLength(1);

    // The agent only fills in arguments: the ID is in the argument, nothing in _meta.
    const first = await rig.call("send_email", { ...BASE, idempotency_key: "K" });
    expect(structured(first).code).toBe("retrysafe.uncertain");
    expect(provider.effects()).toHaveLength(1);
    const sent = forwarded();

    // The declaration only reads the ID: nothing is sent again without the operator's carrier.
    const retried = await rig.call("send_email", { ...BASE, idempotency_key: "K" });
    expect(retried.json?.error).toBeUndefined();
    expect(structured(retried).code).toBe("retrysafe.uncertain");
    expect(forwarded()).toBe(sent);
    expect(provider.effects()).toHaveLength(1);
  }, 30_000);

  it("M2R10-6 a server that declares nothing behaves exactly as before: no line, and the argument is not read as the operation ID", async () => {
    const { rig, provider, warnings, forwarded } = await declaringEmailRig(false);
    expect(warnings).toEqual([]);
    const first = await rig.call("send_email", { ...BASE, idempotency_key: "K" });
    expect(structured(first).code).toBe("retrysafe.uncertain");
    expect(provider.effects()).toHaveLength(1);
    const sent = forwarded();
    // Without a carrier the runtime has its own ID for each call, so the same call is blocked.
    const retried = await rig.call("send_email", { ...BASE, idempotency_key: "K" });
    expect(errorOf(retried)).toBeUndefined();
    expect(structured(retried).code).toBe("retrysafe.uncertain");
    expect(forwarded()).toBe(sent);
    expect(provider.effects()).toHaveLength(1);
  }, 30_000);

  it("M2R10-6b the detection in the policy: only arg:<name> for an argument the tool lists, never over an operator's setting", () => {
    const profile = loadProfile(profilePath("stripe/refunds.create"));
    const tool = (meta: unknown, properties: Record<string, unknown> = { operation_id: {} }) => ({
      name: "create-refund",
      inputSchema: { type: "object", properties },
      ...(meta === undefined ? {} : { _meta: meta }),
    });
    const used = (
      tools: unknown[],
      options: Partial<ConstructorParameters<typeof ToolPolicy>[0]> = {},
    ) => {
      const warnings: string[] = [];
      const policy = new ToolPolicy({
        profiles: { p: profile },
        toolProfileMap: { "create-refund": "p" },
        warn: (m) => warnings.push(m),
        ...options,
      });
      policy.cacheTools({ tools });
      const plan = policy.plan(
        { arguments: { charge: "ch_1", operation_id: "K" }, _meta: {} },
        "create-refund",
      );
      return { plan, warnings };
    };
    const declared = { "com.retrysafe/carrier": "arg:operation_id" };
    // Declared and listed: the argument is the operation ID.
    expect(used([tool(declared)]).plan?.operationId).toBe("K");
    // Nothing declared, or something this runtime does not know: as before, the argument is not read.
    for (const meta of [
      undefined,
      {},
      { "com.retrysafe/carrier": "meta" },
      { "com.retrysafe/carrier": "arg:" },
      { "com.retrysafe/carrier": 7 },
      { "com.retrysafe/carrier": "arg:has space" },
    ]) {
      const result = used([tool(meta)]);
      expect(result.plan?.operationId, JSON.stringify(meta)).toBeUndefined();
      expect(result.warnings).toEqual([]);
    }
    // Declared but the tool's input does not list it: ignored, with one note.
    const unlisted = used([tool(declared, { charge: {} })]);
    expect(unlisted.plan?.operationId).toBeUndefined();
    expect(unlisted.warnings).toHaveLength(1);
    // The operator's own setting wins, listed or not.
    const explicit = used([tool(declared)], {
      keyCarriers: { "create-refund": { kind: "arg", name: "other" } },
    });
    expect(explicit.plan?.operationId).toBeUndefined();
    expect(explicit.warnings.join("\n")).not.toContain(NOTICE);
  });
});
