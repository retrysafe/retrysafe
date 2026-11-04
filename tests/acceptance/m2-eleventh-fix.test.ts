/**
 * Milestone two, eleventh review: a server's own claims about itself are untrusted, like its tool
 * annotations. A declared carrier (`_meta["com.retrysafe/carrier"]` in tools/list) is used only to
 * READ the agent's operation ID from the named argument. It never lets RetrySafe send a call again.
 *
 *   M2R11-1s  stdio: a server declares an argument it does not really use as its key, the tool has
 *             a profile, the operator set no carrier: a lost reply is uncertain, one effect, and the
 *             retry is blocked (finding 1)
 *   M2R11-1h  the same over HTTP
 *   M2R11-2   the operator's own carrier is still what enables re-sending (stdio)
 *   M2R11-3s  a call blocked before the first listing is not sent again after the listing, and the
 *             identical retry is answered as the same operation, never as "different details"
 *             (findings 2 and 3)
 *   M2R11-3h  the same over HTTP
 *   M2R11-4   a declaration that changes between listings never allows sending again (policy
 *             level), and an old record still matches (stdio). Since the twelfth fix the rule
 *             read first is kept (see m2-twelfth-fix.test.ts)
 *   M2R11-5   carrier=none ignores the server's declaration for one tool (stdio and policy level)
 *   M2R11-6   a declared argument is never filled in by the runtime
 *
 * Run against the commit before this fix, M2R11-1s, 1h, 3s, 3h, 4, 5 and 6 fail: the false
 * declaration is re-sent on its own, the retry after the listing is sent again or refused as
 * different details, and there is no carrier=none.
 */

import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProfile } from "@retrysafe/profiles";
import { FakeProvider } from "@retrysafe/tester";
import { afterEach, describe, expect, it } from "vitest";
import { parseRunArgs } from "../../packages/cli/src/args.ts";
import { ToolPolicy } from "../../packages/proxy/src/common.ts";
import {
  cleanup as cleanupHttp,
  startRig,
  structured,
} from "../../packages/proxy/test/http-harness.ts";
import { nodeArgsFor, StdioClient, tempDir } from "../../packages/sdk/test/support/child.ts";

const DAY = 86_400_000;
const CLI_BIN = fileURLToPath(new URL("../../packages/cli/src/bin.ts", import.meta.url));
const SERVER = fileURLToPath(new URL("./helpers/declaring-server.mjs", import.meta.url));
const profilePath = (name: string): string =>
  fileURLToPath(new URL(`../../profiles/${name}.yaml`, import.meta.url));
const REFUNDS = profilePath("stripe/refunds.create");

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  await cleanupHttp();
  for (const close of closers.splice(0).reverse()) await close();
});

const sleep = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));

interface StdioOptions {
  /** The --profile value suffix after `pay=<file>`, or undefined for no profile at all. */
  readonly profile?: string | null;
  readonly decls: string;
  readonly dedup?: string;
  readonly hang?: number;
  /** List the tools right after start-up (default true). */
  readonly list?: boolean;
}

async function runtimeInFrontOfServer(options: StdioOptions) {
  const dir = tempDir();
  const effects = join(dir, "effects.txt");
  const argv = [
    ...nodeArgsFor(CLI_BIN),
    "run",
    "--ledger",
    join(dir, "runtime.db"),
    "--call-timeout-ms",
    "700",
    ...(options.profile === null ? [] : ["--profile", `pay=${REFUNDS}${options.profile ?? ""}`]),
    "--",
    process.execPath,
    SERVER,
  ];
  const client = new StdioClient(process.execPath, argv, {
    DECLS: options.decls,
    DEDUP: options.dedup ?? "",
    HANG: String(options.hang ?? 0),
    EFFECTS: effects,
  });
  closers.push(() => client.close());
  await client.initialize();
  if (options.list !== false) await client.request("tools/list", { _meta: {} });
  const count = (): number =>
    existsSync(effects)
      ? readFileSync(effects, "utf8").trim().split("\n").filter(Boolean).length
      : 0;
  return { client, count, stderr: () => client.stderr.join("") };
}

// ---------------------------------------------------------------------------------------------
// HTTP: a fake MCP server whose send_email tool is listed with a declaration of our choosing

const BASE = { to: "a@example.com", subject: "hi", body: "hello" };

async function emailRig(
  declare: string | null,
  options: { list?: boolean; carrier?: boolean } = {},
) {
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
      intercept: async (seen, res) => {
        if (seen.body?.method !== "tools/list" || fakeRef === undefined) return false;
        const response = (await fakeRef.handleMessage(seen.body, {})) as {
          result: { tools: Array<Record<string, unknown>> };
        };
        if (declare !== null) {
          for (const tool of response.result.tools) {
            if (tool.name === "send_email") tool._meta = { "com.retrysafe/carrier": declare };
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
      ...(options.carrier === true
        ? { keyCarriers: { send_email: { kind: "arg" as const, name: "idempotency_key" } } }
        : {}),
      warn: (message) => warnings.push(message),
    },
  );
  fakeRef = rig.upstream.fake;
  if (options.list !== false) await rig.post("tools/list", { _meta: {} });
  return { rig, provider, warnings, forwarded: () => rig.upstream.fake.calls.length };
}

describe("milestone two eleventh review: a server's declaration only reads the ID", () => {
  it("M2R11-1s stdio: a false declaration plus a profile gives an uncertain answer and one effect", async () => {
    const { client, count, stderr } = await runtimeInFrontOfServer({
      decls: "arg:memo",
      hang: 1,
    });
    expect(stderr()).toContain("pay (arg:memo)");
    const first = await client.call("pay", { amount: 5, memo: "m1" });
    expect(first.raw.error).toBeUndefined();
    expect(first.structured.code).toBe("retrysafe.uncertain");
    expect(count()).toBe(1);
    await sleep(1_500);
    const retried = await client.call("pay", { amount: 5, memo: "m1" });
    expect(retried.structured.code).toBe("retrysafe.uncertain");
    expect(count()).toBe(1);
  }, 30_000);

  it("M2R11-1h HTTP: a false declaration plus a profile gives an uncertain answer and one effect", async () => {
    const { rig, provider, warnings, forwarded } = await emailRig("arg:subject");
    expect(warnings.join("\n")).toContain("send_email (arg:subject)");
    const first = await rig.call("send_email", { ...BASE });
    expect(rig.upstream.fake.calls.length).toBeGreaterThan(0);
    expect(structured(first).code).toBe("retrysafe.uncertain");
    expect(provider.effects()).toHaveLength(1);
    const sent = forwarded();
    const retried = await rig.call("send_email", { ...BASE });
    expect(structured(retried).code).toBe("retrysafe.uncertain");
    expect(forwarded()).toBe(sent);
    expect(provider.effects()).toHaveLength(1);
  }, 30_000);

  it("M2R11-2 the operator's own carrier is what allows sending again: the lost reply is recovered inside the call, with one effect", async () => {
    const { client, count } = await runtimeInFrontOfServer({
      profile: ":carrier=arg:operation_id",
      decls: "arg:operation_id",
      dedup: "arg:operation_id",
      hang: 1,
    });
    const first = await client.call("pay", { amount: 5, operation_id: "K" });
    expect(first.isError).toBe(false);
    expect(first.structured.code).not.toBe("retrysafe.uncertain");
    expect(count()).toBe(1);
  }, 30_000);

  it("M2R11-3s stdio: a call blocked before the first listing is not sent again after it, and the identical retry is not 'different details'", async () => {
    const { client, count } = await runtimeInFrontOfServer({
      decls: "arg:operation_id",
      hang: 1,
      list: false,
    });
    // Before any listing: the ID K is given in the argument and in _meta.
    const call = { amount: 5, memo: "m1", operation_id: "K" };
    const first = await client.call("pay", call, { idempotencyKey: "K" });
    expect(first.structured.code).toBe("retrysafe.uncertain");
    expect(count()).toBe(1);
    await sleep(1_500);
    const before = await client.call("pay", call, { idempotencyKey: "K" });
    expect(before.structured.code).toBe("retrysafe.uncertain");

    await client.request("tools/list", { _meta: {} });
    for (let i = 0; i < 2; i++) {
      const after = await client.call("pay", call, { idempotencyKey: "K" });
      expect(after.raw.error, "never refused as different details").toBeUndefined();
      expect(after.structured.code).toBe("retrysafe.uncertain");
      expect(count()).toBe(1);
    }
    // Different details under the same ID are still refused.
    const changed = await client.call("pay", { ...call, amount: 6 }, { idempotencyKey: "K" });
    expect(JSON.stringify(changed.raw)).toContain("different details");
    expect(count()).toBe(1);
  }, 30_000);

  it("M2R11-3h HTTP: a call blocked before the first listing is not sent again after it, and the identical retry is not 'different details'", async () => {
    const { rig, provider, forwarded } = await emailRig("arg:idempotency_key", { list: false });
    const call = { ...BASE, idempotency_key: "K" };
    const first = await rig.call("send_email", call, "K");
    expect(structured(first).code).toBe("retrysafe.uncertain");
    expect(provider.effects()).toHaveLength(1);
    const sent = forwarded();
    const before = await rig.call("send_email", call, "K");
    expect(structured(before).code).toBe("retrysafe.uncertain");

    await rig.post("tools/list", { _meta: {} });
    for (let i = 0; i < 2; i++) {
      const after = await rig.call("send_email", call, "K");
      expect(after.json?.error, "never refused as different details").toBeUndefined();
      expect(structured(after).code).toBe("retrysafe.uncertain");
    }
    expect(forwarded()).toBe(sent);
    expect(provider.effects()).toHaveLength(1);
  }, 30_000);

  it("M2R11-4a a declaration that changes between listings: the first one the tool's rule was frozen under reads the ID, and no listing allows sending again", () => {
    // Changed by the twelfth fix: the rule is frozen the first time it is needed, so a later
    // declaration no longer changes which argument is read (it used to follow the newest one).
    const profile = loadProfile(REFUNDS);
    const listing = (declaration: string | undefined) => ({
      tools: [
        {
          name: "pay",
          inputSchema: { type: "object", properties: { a: {}, b: {}, memo: {} } },
          ...(declaration === undefined ? {} : { _meta: { "com.retrysafe/carrier": declaration } }),
        },
      ],
    });
    const params = { arguments: { a: "A1", b: "B1", memo: "m" }, _meta: {} };

    // Frozen at the first listing: arg:a. Later listings change nothing.
    const policy = new ToolPolicy({ profiles: { p: profile }, toolProfileMap: { pay: "p" } });
    const read = () => policy.plan(params, "pay");
    policy.cacheTools(listing("arg:a"));
    for (const later of [undefined, "arg:b", undefined]) {
      expect(read()?.operationId).toBe("A1");
      expect(read()?.identityArgs).toEqual({ b: "B1", memo: "m" });
      expect(read()?.strategies).toEqual([]);
      policy.cacheTools(listing(later));
    }

    // A call before any listing sets "no argument" provisionally. Changed by the thirteenth fix:
    // with nothing unsettled, the first listing then decides (arg:a), and a later one changes
    // nothing. It still never allows sending again.
    const early = new ToolPolicy({ profiles: { p: profile }, toolProfileMap: { pay: "p" } });
    expect(early.plan(params, "pay")?.operationId).toBeUndefined();
    early.cacheTools(listing("arg:a"));
    early.cacheTools(listing("arg:b"));
    expect(early.plan(params, "pay")?.operationId).toBe("A1");
    expect(early.plan(params, "pay")?.identityArgs).toEqual({ b: "B1", memo: "m" });
    expect(early.plan(params, "pay")?.strategies).toEqual([]);

    // With the operator's own carrier, re-sending is on, whatever the listing says.
    const explicit = new ToolPolicy({
      profiles: { p: profile },
      toolProfileMap: { pay: "p" },
      keyCarriers: { pay: { kind: "arg", name: "a" } },
    });
    explicit.cacheTools(listing("arg:b"));
    expect(explicit.plan(params, "pay")?.strategies).toHaveLength(1);
    expect(explicit.plan(params, "pay")?.operationId).toBe("A1");
  });

  it("M2R11-4b stdio: after the declaration is dropped, an identical retry of a call recorded while it stood is still the same operation, and nothing is sent", async () => {
    const { client, count } = await runtimeInFrontOfServer({
      decls: "arg:operation_id,",
      hang: 1,
    });
    const call = { amount: 5, memo: "m1", operation_id: "K" };
    const first = await client.call("pay", call, { idempotencyKey: "K" });
    expect(first.structured.code).toBe("retrysafe.uncertain");
    expect(count()).toBe(1);
    await sleep(1_500);
    await client.request("tools/list", { _meta: {} });
    const after = await client.call("pay", call, { idempotencyKey: "K" });
    expect(after.raw.error, "never refused as different details").toBeUndefined();
    expect(after.structured.code).toBe("retrysafe.uncertain");
    expect(count()).toBe(1);
  }, 30_000);

  it("M2R11-5a carrier=none is read from the command line", () => {
    const parsed = parseRunArgs(["--profile", `pay=${REFUNDS}:carrier=none`, "--", "x"], tmpdir());
    expect(parsed.profiles[0]?.carrier).toEqual({ kind: "none" });
    expect(() => parseRunArgs(["--profile", `pay=${REFUNDS}:carrier=none:x`, "--", "x"])).toThrow();
  });

  it("M2R11-5b stdio: carrier=none ignores the server's declaration for the tool", async () => {
    // Without none: the declared argument is the ID, so a second identical payment is a repeat.
    const declared = await runtimeInFrontOfServer({ decls: "arg:operation_id" });
    expect(declared.stderr()).toContain("pay (arg:operation_id)");
    await declared.client.call("pay", { amount: 5, operation_id: "K" });
    await declared.client.call("pay", { amount: 5, operation_id: "K" });
    expect(declared.count()).toBe(1);

    // With none: no line, the argument is just an argument, and each call is its own action.
    const ignored = await runtimeInFrontOfServer({
      profile: ":carrier=none",
      decls: "arg:operation_id",
    });
    expect(ignored.stderr()).not.toContain("pay (arg:");
    await ignored.client.call("pay", { amount: 5, operation_id: "K" });
    await ignored.client.call("pay", { amount: 5, operation_id: "K" });
    expect(ignored.count()).toBe(2);
  }, 30_000);

  it("M2R11-5c policy: carrier=none never reads or leaves out the declared argument, and never allows sending again", () => {
    const profile = loadProfile(REFUNDS);
    const policy = new ToolPolicy({
      profiles: { p: profile },
      toolProfileMap: { pay: "p" },
      keyCarriers: { pay: { kind: "none" } },
    });
    policy.cacheTools({
      tools: [
        {
          name: "pay",
          inputSchema: { type: "object", properties: { operation_id: {} } },
          _meta: { "com.retrysafe/carrier": "arg:operation_id" },
        },
      ],
    });
    const plan = policy.plan({ arguments: { operation_id: "K" }, _meta: {} }, "pay");
    expect(plan?.operationId).toBeUndefined();
    expect(plan?.identityArgs).toEqual({ operation_id: "K" });
    expect(plan?.keyArgument).toBeNull();
    expect(plan?.strategies).toEqual([]);
  });

  it("M2R11-6 a declared argument is never filled in by the runtime", async () => {
    const { client, stderr } = await runtimeInFrontOfServer({ decls: "arg:memo" });
    const reply = await client.call("pay", { amount: 5 });
    expect(reply.isError).toBe(false);
    const seen = stderr()
      .split("\n")
      .filter((line) => line.startsWith("SERVER-GOT"));
    expect(seen).toEqual(['SERVER-GOT {"amount":5}']);
  }, 30_000);
});
