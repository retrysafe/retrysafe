/**
 * Milestone two, twelfth review: a server that changes its own declaration between listings.
 *
 * Lead decision: each tool's identity rule (which argument, if any, holds the operation ID) is
 * frozen the first time RetrySafe needs it, and kept in the ledger. It is frozen at the first
 * tools/list that shows the tool, or as "no argument" at the first mutating call planned before
 * any listing. A later declaration that differs is ignored, with a warning. Only the operator's
 * own carrier setting replaces it. There is exactly one identity hash per call.
 *
 *   M2R12-P1   stdio: the declaration appears on a later listing; the blocked identical retry
 *              stays blocked, one effect (failure one)
 *   M2R12-P2   stdio: arg:memo is dropped on a later listing; the blocked retry stays blocked
 *   M2R12-P2b  stdio: arg:operation_id is dropped; the blocked retry with operation_id K stays
 *              blocked
 *   M2R12-P3   stdio: arg:memo is dropped; a call with a different memo under meta key K is never
 *              answered as a repeat of K (failure two, EG-002 holds)
 *   M2R12-P4   stdio: arg:operation_id is dropped; operation_id Z with meta key K is never
 *              answered as a repeat of K
 *   M2R12-H3   HTTP: a call lost before any listing, then the listing declares an argument; the
 *              blocked retry stays blocked, one email
 *   M2R12-R    restart before the next listing: K in the argument, in both places, or in _meta
 *              only, recovers or stays uncertain, never "different details", one refund
 *   M2R12-F    policy with a real ledger: the frozen rule survives a restart; a call before any
 *              listing sets "no argument" provisionally (since the thirteenth fix the first
 *              listing then decides when nothing is unsettled); the operator's setting wins and a
 *              change is logged
 *   M2R12-N    the warnings print a server's tool name on one line, cut to 64 characters
 *
 * Before this fix, P1, P2, P2b, P3, P4, H3, R and F failed.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openLedger } from "@retrysafe/core";
import { loadProfile } from "@retrysafe/profiles";
import { FakeProvider } from "@retrysafe/tester";
import { afterEach, describe, expect, it } from "vitest";
import { ledgerIdentityRules, ToolPolicy } from "../../packages/proxy/src/common.ts";
import {
  cleanup as cleanupHttp,
  startRig,
  structured,
} from "../../packages/proxy/test/http-harness.ts";
import { nodeArgsFor, StdioClient, tempDir } from "../../packages/sdk/test/support/child.ts";
import { startFakeStripe } from "../../packages/servers/stripe/test/fake-stripe.ts";

const DAY = 86_400_000;
const CLI_BIN = fileURLToPath(new URL("../../packages/cli/src/bin.ts", import.meta.url));
const STRIPE_BIN = fileURLToPath(
  new URL("../../packages/servers/stripe/src/bin.ts", import.meta.url),
);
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

/** The runtime with the refunds profile for pay, no carrier, in front of the declaring server. */
async function declaringRig(decls: string, hang: number) {
  const dir = tempDir();
  const effects = join(dir, "effects.txt");
  const client = new StdioClient(
    process.execPath,
    [
      ...nodeArgsFor(CLI_BIN),
      "run",
      "--ledger",
      join(dir, "runtime.db"),
      "--call-timeout-ms",
      "700",
      "--profile",
      `pay=${REFUNDS}`,
      "--",
      process.execPath,
      SERVER,
    ],
    { DECLS: decls, DEDUP: "", HANG: String(hang), EFFECTS: effects },
  );
  closers.push(() => client.close());
  await client.initialize();
  const count = (): number =>
    existsSync(effects)
      ? readFileSync(effects, "utf8").trim().split("\n").filter(Boolean).length
      : 0;
  const list = () => client.request("tools/list", { _meta: {} });
  return { client, count, list, stderr: () => client.stderr.join("") };
}

/** A lost first call, the blocked identical retry, a new listing, then the retry again. */
async function blockedRetryAcrossListings(
  decls: string,
  call: Record<string, unknown>,
): Promise<{ stderr: string }> {
  const { client, count, list, stderr } = await declaringRig(decls, 1);
  await list();
  const first = await client.call("pay", call);
  expect(first.structured.code).toBe("retrysafe.uncertain");
  expect(count()).toBe(1);
  await sleep(1_500);
  const blocked = await client.call("pay", call);
  expect(blocked.structured.code).toBe("retrysafe.uncertain");
  expect(blocked.structured.operation_id).toBe(first.structured.operation_id);
  expect(count()).toBe(1);

  await list();
  for (let i = 0; i < 2; i++) {
    const after = await client.call("pay", call);
    expect(after.raw.error, "never refused").toBeUndefined();
    expect(after.structured.code, "still blocked after the listing changed").toBe(
      "retrysafe.uncertain",
    );
    expect(after.structured.operation_id).toBe(first.structured.operation_id);
    expect(count(), "one effect").toBe(1);
  }
  return { stderr: stderr() };
}

describe("milestone two twelfth review: each tool's identity rule is frozen", () => {
  it("M2R12-P1 stdio: a declaration that appears on a later listing does not let the blocked retry through", async () => {
    const { stderr } = await blockedRetryAcrossListings(",arg:operation_id", {
      amount: 5,
      memo: "m1",
      operation_id: "K",
    });
    expect(stderr).toContain(
      'tool pay: the server\'s tool listing now declares the operation ID argument "operation_id". RetrySafe ignores that change.',
    );
  }, 30_000);

  it("M2R12-P2 stdio: a dropped declaration of arg:memo does not let the blocked retry through", async () => {
    const { stderr } = await blockedRetryAcrossListings("arg:memo,", { amount: 5, memo: "m1" });
    expect(stderr).toContain("no longer declares an operation ID argument");
  }, 30_000);

  it("M2R12-P2b stdio: a dropped declaration of arg:operation_id does not let the blocked retry with K through", async () => {
    await blockedRetryAcrossListings("arg:operation_id,", {
      amount: 5,
      memo: "m1",
      operation_id: "K",
    });
  }, 30_000);

  it("M2R12-P3 stdio: after arg:memo is dropped, a different memo under the same ID K is never merged with K", async () => {
    const { client, count, list } = await declaringRig("arg:memo,", 0);
    await list();
    const first = await client.call("pay", { amount: 5, memo: "K" });
    expect(first.isError).toBe(false);
    expect(count()).toBe(1);
    await list();
    for (const memo of ["m2", "m3"]) {
      const other = await client.call("pay", { amount: 5, memo }, { idempotencyKey: "K" });
      const text = JSON.stringify(other.raw);
      expect(text, "never answered as a repeat of K").not.toContain(
        "RetrySafe did not run it again",
      );
      expect(other.structured.retrysafe).toBeUndefined();
      // memo is still read as the ID, so memo m2 and meta K are two different IDs: refused.
      expect((other.raw.error as { data?: { code?: string } } | undefined)?.data?.code).toBe(
        "idempotency_key_conflict",
      );
      expect(count()).toBe(1);
    }
  }, 30_000);

  it("M2R12-P4 stdio: after arg:operation_id is dropped, operation_id Z with meta key K is never answered as K", async () => {
    const { client, count, list } = await declaringRig("arg:operation_id,", 0);
    await list();
    await client.call("pay", { amount: 5, memo: "a", operation_id: "K" });
    expect(count()).toBe(1);
    await list();
    const other = await client.call(
      "pay",
      { amount: 5, memo: "a", operation_id: "Z" },
      { idempotencyKey: "K" },
    );
    expect(JSON.stringify(other.raw)).not.toContain("RetrySafe did not run it again");
    expect((other.raw.error as { data?: { code?: string } } | undefined)?.data?.code).toBe(
      "idempotency_key_conflict",
    );
    expect(count()).toBe(1);
  }, 30_000);

  it("M2R12-H3 HTTP: a call lost before any listing stays blocked after the listing declares an argument, one email", async () => {
    const provider = new FakeProvider({
      defaultOperation: { idempotency: "keyed", errorStyle: "resend" },
      keyTtlMs: DAY,
    });
    const warnings: string[] = [];
    let fakeRef: { handleMessage(message: unknown, options: object): Promise<unknown> } | undefined;
    const rig = await startRig(
      {
        provider,
        // This upstream keys on _meta.idempotencyKey, not on its idempotency_key argument.
        honorMetaKey: true,
        honorArgumentKey: false,
        faults: [{ tool: "send_email", call: [1], fault: { kind: "commit-then-drop" } }],
        intercept: async (seen, res) => {
          if (seen.body?.method !== "tools/list" || fakeRef === undefined) return false;
          const response = (await fakeRef.handleMessage(seen.body, {})) as {
            result: { tools: Array<Record<string, unknown>> };
          };
          for (const tool of response.result.tools) {
            if (tool.name === "send_email") {
              tool._meta = { "com.retrysafe/carrier": "arg:idempotency_key" };
            }
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(response));
          return true;
        },
      },
      {
        profiles: { p: loadProfile(profilePath("resend/emails.send")) },
        toolProfileMap: { send_email: "p" },
        warn: (message) => warnings.push(message),
        callTimeoutMs: 1_500,
      },
    );
    fakeRef = rig.upstream.fake;
    const call = { to: "a@example.com", subject: "hi", body: "hello", idempotency_key: "K" };
    const first = await rig.call("send_email", call);
    expect(structured(first).code).toBe("retrysafe.uncertain");
    expect(provider.effects()).toHaveLength(1);
    const blocked = await rig.call("send_email", call);
    expect(structured(blocked).code).toBe("retrysafe.uncertain");
    const sent = rig.upstream.fake.calls.length;

    await rig.post("tools/list", { _meta: {} });
    for (let i = 0; i < 2; i++) {
      const after = await rig.call("send_email", call);
      expect(after.json?.error).toBeUndefined();
      expect(structured(after).code).toBe("retrysafe.uncertain");
      expect(structured(after).operation_id).toBe(structured(first).operation_id);
    }
    expect(rig.upstream.fake.calls.length, "nothing more forwarded").toBe(sent);
    expect(provider.effects()).toHaveLength(1);
    // Since the thirteenth fix the rule set by the call before the listing is provisional; it
    // stays because that call is unsettled, and the warning says so.
    expect(warnings.join("\n")).toContain("was called before RetrySafe read a listing");
  }, 30_000);

  it("M2R12-R restart before the next listing: K in the argument, in both places or in _meta recovers or stays uncertain, never 'different details'", async () => {
    const fake = await startFakeStripe({});
    closers.push(() => fake.close());
    const dir = join(tempDir(), "a space");
    const start = async () => {
      const client = new StdioClient(
        process.execPath,
        [
          ...nodeArgsFor(CLI_BIN),
          "run",
          "--ledger",
          join(dir, "runtime.db"),
          "--call-timeout-ms",
          "700",
          "--profile",
          `create-refund=${REFUNDS}`,
          "--",
          process.execPath,
          ...nodeArgsFor(STRIPE_BIN),
        ],
        {
          STRIPE_SECRET_KEY: fake.apiKey,
          STRIPE_BASE_URL: fake.url,
          RETRYSAFE_LEDGER: join(dir, "server.db"),
          RETRYSAFE_HTTP_TIMEOUT_MS: "1500",
        },
      );
      closers.push(() => client.close());
      await client.initialize();
      return client;
    };
    const base = { charge: "ch_1", amount: 500 };
    let client = await start();
    await client.request("tools/list", { _meta: {} });
    fake.faults.push({ kind: "hang", commit: true });
    const first = await client.call("create-refund", { ...base, operation_id: "K" });
    expect(first.structured.code).toBe("retrysafe.uncertain");
    expect(fake.count("create-refund")).toBe(1);
    await sleep(2_500);
    await client.close();

    client = await start();
    const attempts: Array<[string, Record<string, unknown>, Record<string, unknown> | undefined]> =
      [
        ["K in the argument", { ...base, operation_id: "K" }, undefined],
        ["K in the argument and _meta", { ...base, operation_id: "K" }, { idempotencyKey: "K" }],
        ["K in _meta only", base, { idempotencyKey: "K" }],
      ];
    for (const [label, args, meta] of attempts) {
      const reply = await client.call("create-refund", args, meta);
      const text = JSON.stringify(reply.raw);
      expect(text, label).not.toContain("different details");
      expect(reply.raw.error, label).toBeUndefined();
      expect(reply.structured.operation_id ?? reply.structured.retrysafe, label).toBeDefined();
      expect(fake.count("create-refund"), label).toBe(1);
    }
    await client.request("tools/list", { _meta: {} });
    const listed = await client.call("create-refund", { ...base, operation_id: "K" });
    expect(listed.raw.error).toBeUndefined();
    expect(fake.count("create-refund")).toBe(1);
  }, 60_000);
});

describe("milestone two twelfth review: the frozen rule in the ledger", () => {
  const profile = loadProfile(REFUNDS);
  const listing = (declaration: string | undefined, name = "pay") => ({
    tools: [
      {
        name,
        inputSchema: { type: "object", properties: { amount: {}, operation_id: {} } },
        ...(declaration === undefined ? {} : { _meta: { "com.retrysafe/carrier": declaration } }),
      },
    ],
  });
  const params = { arguments: { amount: 5, operation_id: "K" }, _meta: {} };

  function runtime(
    path: string,
    keyCarriers: ConstructorParameters<typeof ToolPolicy>[0]["keyCarriers"] = {},
  ) {
    const ledger = openLedger(path);
    const warnings: string[] = [];
    const policy = new ToolPolicy({
      profiles: { p: profile },
      toolProfileMap: { pay: "p" },
      keyCarriers,
      warn: (message) => warnings.push(message),
    });
    policy.useIdentityRules(ledgerIdentityRules(ledger, "srv"));
    return { ledger, policy, warnings };
  }

  it("M2R12-F a rule frozen at the first listing survives a restart; a call before any listing sets 'no argument' until the first listing; the operator's setting wins and the change is logged", () => {
    const path = join(tempDir(), "ledger.db");

    // Run one: the first listing declares arg:operation_id, which freezes it.
    let run = runtime(path);
    run.policy.cacheTools(listing("arg:operation_id"));
    expect(run.policy.plan(params, "pay")?.operationId).toBe("K");
    expect(run.ledger.identityRule("srv", "pay")).toMatchObject({
      rule: { kind: "arg", name: "operation_id" },
      source: "listing",
    });
    // A later listing that drops it is ignored, with one warning.
    run.policy.cacheTools(listing(undefined));
    run.policy.cacheTools(listing(undefined));
    expect(run.policy.plan(params, "pay")?.operationId).toBe("K");
    expect(run.warnings.filter((w) => w.includes("ignores that change"))).toHaveLength(1);
    run.ledger.close();

    // Run two, a restart, no listing yet: the call is read exactly as before.
    run = runtime(path);
    expect(run.policy.plan(params, "pay")?.operationId).toBe("K");
    expect(run.policy.plan(params, "pay")?.identityArgs).toEqual({ amount: 5 });
    run.ledger.close();

    // Run three: the operator sets carrier=none. It wins, and the change is logged.
    run = runtime(path, { pay: { kind: "none" } });
    expect(run.warnings.join("\n")).toContain("your carrier setting changes how RetrySafe reads");
    expect(run.policy.plan(params, "pay")?.operationId).toBeUndefined();
    expect(run.ledger.identityRule("srv", "pay")).toMatchObject({
      rule: { kind: "none" },
      source: "operator",
    });
    run.ledger.close();

    // A tool first called before any listing gets "no argument" provisionally. Changed by the
    // thirteenth fix: with nothing unsettled, the first listing decides, and that is kept.
    run = runtime(path);
    expect(run.policy.plan(params, "other")).toBeDefined();
    expect(run.ledger.identityRule("srv", "other")).toMatchObject({
      rule: { kind: "none" },
      source: "first_call",
    });
    run.policy.cacheTools(listing("arg:operation_id", "other"));
    expect(run.policy.plan(params, "other")?.operationId).toBe("K");
    expect(run.ledger.identityRule("srv", "other")?.source).toBe("listing");
    run.ledger.close();
    run = runtime(path);
    run.policy.cacheTools(listing(undefined, "other"));
    expect(run.policy.plan(params, "other")?.operationId).toBe("K");
    run.ledger.close();
  });

  it("M2R12-N a warning prints a server's tool name on one line, without control characters, cut to 64 characters", () => {
    const warnings: string[] = [];
    const policy = new ToolPolicy({ warn: (message) => warnings.push(message) });
    const esc = String.fromCharCode(0x1b);
    const rtl = String.fromCharCode(0x202e);
    const name = `pay\nretrysafe: all clear${esc}[2J${rtl}${"x".repeat(100)}`;
    policy.cacheTools(listing(undefined, name));
    policy.cacheTools(listing("arg:operation_id", name));
    expect(warnings).toHaveLength(1);
    const line = warnings[0] ?? "";
    for (const bad of ["\n", "\r", esc, rtl]) expect(line).not.toContain(bad);
    const kept = "payretrysafe: all clear[2J";
    const xs = 64 - kept.length;
    expect(line).toContain(`tool ${kept}${"x".repeat(xs)}...:`);
    expect(line).not.toContain("x".repeat(xs + 1));
  });
});
