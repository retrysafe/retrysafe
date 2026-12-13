/**
 * Milestone two, thirteenth review: a carrier change or a ledger upgrade let a blocked retry
 * through, and a call before any listing locked argument-only agents out of a hardened server.
 *
 * Lead decisions. A tool's identity rule (which argument, if any, holds the operation ID) may
 * change only while the tool has no unsettled operation. An operator carrier setting that would
 * change it while some are unsettled is held: the old rule stays, the tool runs as if it had no
 * carrier, and a warning names the operations and the exact ops list and ops resolve commands.
 * It applies as soon as they are settled. A call before any listing sets "no argument"
 * provisionally; the first listing decides unless calls are unsettled, and then it waits for
 * them. A ledger written by a pre-release development build (format 7 or older) is refused, with
 * or without unsettled operations (format 8 is the first release format, and
 * format 7 was written by the last development builds).
 *
 *   M2R13-O1   stdio: carrier=none after a lost call under a false arg:memo declaration; the
 *              blocked retry stays blocked, one effect; the printed resolve command settles it
 *              and the setting then applies (reviewer's reproduction one)
 *   M2R13-O1b  the same with a false arg:operation_id declaration and operation_id K
 *   M2R13-O3   stdio: carrier=meta, the true carrier, in front of a server that dedupes on the
 *              meta key; blocked, one effect; settled, the setting then applies (reproduction
 *              two)
 *   M2R13-H    HTTP: carrier=meta across a restart; blocked, one email; settled, then applied
 *   M2R13-D    the dead end: a call lost before listing, resolved as not executed, then a restart
 *              with carrier arg:operation_id: the same-ID retry sends exactly once, and a later
 *              same-ID retry is refused with words that work, never "same details"
 *   M2R13-L    a call before any listing, then an argument-only agent in front of the hardened
 *              Stripe server: after the listing its calls go through
 *   M2R13-L2   the same, but the call before the listing is unsettled: "no argument" stays, the
 *              retry stays blocked, and once it is settled the declaration is followed
 *   M2R13-M1   a format 6 ledger whose unsettled call was read under arg:operation_id: refused,
 *              byte for byte unchanged, move-aside command printed; ops list and ops resolve say
 *              the same
 *   M2R13-M2   the same under arg:memo
 *   M2R13-M4   the same when the old runtime never listed (no argument)
 *   M2R13-M5   a format 6 ledger with nothing unsettled is refused too, unchanged
 *   M2R13-M6   a format 7 ledger, as the last development builds wrote it, with an
 *              unsettled call and no rule: refused like any other pre-release ledger, byte for
 *              byte unchanged; moved aside as the message says, a new ledger works
 *   M2R13-W    a rule kept from an earlier carrier setting is described as that, never as a
 *              declaration the server "no longer declares"
 *
 * M2R13-M1, M2, M4, M5 and M6 describe the release behaviour; the others are as they were.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { main } from "@retrysafe/cli";
import {
  argumentHash,
  type Ledger,
  newOperationId,
  openLedger,
  resolveByHand,
  transition,
} from "@retrysafe/core";
import { loadProfile } from "@retrysafe/profiles";
import { FakeProvider } from "@retrysafe/tester";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanup as cleanupHttp,
  startRig,
  structured,
} from "../../packages/proxy/test/http-harness.ts";
import { nodeArgsFor, StdioClient, tempDir } from "../../packages/sdk/test/support/child.ts";
import { startFakeStripe } from "../../packages/servers/stripe/test/fake-stripe.ts";

/** The few calls of the SQLite driver these tests make. */
interface RawDatabase {
  exec(sql: string): void;
  pragma(sql: string, options?: { simple: boolean }): unknown;
  prepare(sql: string): { get(...params: unknown[]): unknown };
  close(): void;
}

// The SQLite driver core uses, loaded from core's own dependencies (no new dependency here). Only
// for writing the earlier builds' ledger formats and reading a file's format.
const Database = createRequire(
  fileURLToPath(new URL("../../packages/core/package.json", import.meta.url)),
)("better-sqlite3") as new (
  path: string,
  options?: { readonly?: boolean },
) => RawDatabase;

const DAY = 86_400_000;
const CLI_BIN = fileURLToPath(new URL("../../packages/cli/src/bin.ts", import.meta.url));
const STRIPE_BIN = fileURLToPath(
  new URL("../../packages/servers/stripe/src/bin.ts", import.meta.url),
);
const SERVER = fileURLToPath(new URL("./helpers/declaring-server.mjs", import.meta.url));
const profilePath = (name: string): string =>
  fileURLToPath(new URL(`../../profiles/${name}.yaml`, import.meta.url));
const REFUNDS = profilePath("stripe/refunds.create");
const NOTE = "checked the provider dashboard, ticket 4411";

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  await cleanupHttp();
  for (const close of closers.splice(0).reverse()) await close();
});

const sleep = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));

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

/**
 * Runs the resolve command printed in `text` for `operationId`, as a person would: the note
 * replaced with what they checked, everything else as printed. Returns the command's result.
 */
async function runPrintedResolve(
  text: string,
  operationId: string,
  found: "confirmed" | "not-executed",
): Promise<{ code: number; out: string; err: string }> {
  const printed = new RegExp(
    `retrysafe ops resolve ${operationId} --${found} --note "<describe what you checked with the provider>" --ledger '([^']*)'`,
  ).exec(text);
  expect(printed, `the printed resolve command for ${operationId}`).not.toBeNull();
  const ledgerPath = printed?.[1] ?? "";
  return runCli([
    "ops",
    "resolve",
    operationId,
    `--${found}`,
    "--note",
    NOTE,
    "--ledger",
    ledgerPath,
  ]);
}

/** The runtime with the refunds profile for pay in front of the declaring server. */
async function declaringRuntime(
  dir: string,
  opts: { carrier?: string; decls: string; dedup?: string; hang?: number; serverId?: string },
) {
  const effects = join(dir, "effects.txt");
  const client = new StdioClient(
    process.execPath,
    [
      ...nodeArgsFor(CLI_BIN),
      "run",
      "--ledger",
      join(dir, "runtime.db"),
      ...(opts.serverId === undefined ? [] : ["--server-id", opts.serverId]),
      "--call-timeout-ms",
      "700",
      "--profile",
      `pay=${REFUNDS}${opts.carrier ?? ""}`,
      "--",
      process.execPath,
      SERVER,
    ],
    {
      DECLS: opts.decls,
      DEDUP: opts.dedup ?? "",
      HANG: String(opts.hang ?? 0),
      EFFECTS: effects,
    },
  );
  closers.push(() => client.close());
  await client.initialize();
  const count = (): number =>
    existsSync(effects)
      ? readFileSync(effects, "utf8").trim().split("\n").filter(Boolean).length
      : 0;
  const list = () => client.request("tools/list", { _meta: {} });
  const stderr = () => client.stderr.join("");
  return { client, count, list, stderr, ledgerPath: join(dir, "runtime.db") };
}

/** Run one: list, a call whose reply is lost (one effect), the identical retry blocked. */
async function lostCallThenBlocked(
  dir: string,
  decls: string,
  dedup: string,
  call: Record<string, unknown>,
  operationId: string,
): Promise<void> {
  const run = await declaringRuntime(dir, { decls, dedup, hang: 1 });
  await run.list();
  const first = await run.client.call("pay", call);
  expect(first.structured.code).toBe("retrysafe.uncertain");
  expect(first.structured.operation_id).toBe(operationId);
  expect(run.count()).toBe(1);
  await sleep(1_200);
  const blocked = await run.client.call("pay", call);
  expect(blocked.structured.code).toBe("retrysafe.uncertain");
  expect(run.count()).toBe(1);
  await run.client.close();
}

/** The held-setting warning: the tool, the count, and the exact commands. */
function expectHeldWarning(stderr: string, tool: string, operationId: string): string {
  const line =
    stderr
      .split("\n")
      .find((l) => l.includes(`tool ${tool}: your carrier setting is not applied yet`)) ?? "";
  expect(line, "the held-setting warning").not.toBe("");
  expect(line).toContain("1 earlier call of this tool is unsettled");
  expect(line).toContain("nothing of it is sent again on its own");
  expect(line).toContain("Your setting takes effect as soon as they are all settled");
  expect(line).toContain("retrysafe ops list --ledger '");
  expect(line).toContain(`retrysafe ops resolve ${operationId} --confirmed --note`);
  expect(line).toContain(`retrysafe ops resolve ${operationId} --not-executed --note`);
  return line;
}

describe("milestone two thirteenth review: an operator carrier change waits for unsettled calls", () => {
  it.each([
    ["M2R13-O1", "arg:memo", { amount: 5, memo: "m1" }, "m1"],
    ["M2R13-O1b", "arg:operation_id", { amount: 5, memo: "m1", operation_id: "K" }, "K"],
  ] as const)(
    "%s stdio: carrier=none after a lost call under a false %s declaration keeps the blocked retry blocked, one effect; settled, the setting applies",
    async (_name, decls, call, operationId) => {
      const dir = join(tempDir(), "a space");
      await lostCallThenBlocked(dir, decls, "", call, operationId);

      const run = await declaringRuntime(dir, { decls, carrier: ":carrier=none" });
      await run.list();
      for (let i = 0; i < 2; i++) {
        const retry = await run.client.call("pay", call);
        expect(run.count(), "one effect").toBe(1);
        expect(retry.raw.error, "never refused").toBeUndefined();
        expect(retry.structured.code, "still blocked").toBe("retrysafe.uncertain");
        expect(retry.structured.operation_id).toBe(operationId);
      }
      const held = expectHeldWarning(run.stderr(), "pay", operationId);

      // A person checks and runs the printed command, while the runtime runs.
      const resolved = await runPrintedResolve(held, operationId, "confirmed");
      expect(resolved.code, resolved.err).toBe(0);
      expect(run.count()).toBe(1);

      // The setting applies now: no argument is read as the ID, so this is a new action.
      const after = await run.client.call("pay", call);
      expect(after.raw.error).toBeUndefined();
      expect(after.text).toBe("paid 5");
      expect(run.count()).toBe(2);
      expect(run.stderr()).toContain(
        "tool pay: every earlier call of this tool is settled now, so your carrier setting is applied.",
      );
      await run.client.close();
      const rules = new Database(run.ledgerPath, { readonly: true });
      const rule = rules.prepare("SELECT rule, source FROM identity_rules").get();
      rules.close();
      expect(rule).toEqual({ rule: "none", source: "operator" });
    },
    60_000,
  );

  it("M2R13-O3 stdio: carrier=meta, the true carrier, in front of a server that dedupes on the meta key keeps the blocked retry blocked, one effect; settled, the setting applies", async () => {
    const dir = join(tempDir(), "a space");
    const call = { amount: 5, memo: "m1" };
    await lostCallThenBlocked(dir, "arg:memo", "meta", call, "m1");

    const run = await declaringRuntime(dir, {
      decls: "arg:memo",
      dedup: "meta",
      carrier: ":carrier=meta",
    });
    await run.list();
    for (let i = 0; i < 2; i++) {
      const retry = await run.client.call("pay", call);
      expect(run.count(), "one effect").toBe(1);
      expect(retry.raw.error).toBeUndefined();
      expect(retry.structured.code).toBe("retrysafe.uncertain");
      expect(retry.structured.operation_id).toBe("m1");
    }
    const held = expectHeldWarning(run.stderr(), "pay", "m1");

    const resolved = await runPrintedResolve(held, "m1", "confirmed");
    expect(resolved.code, resolved.err).toBe(0);
    const next = await run.client.call("pay", { amount: 7, memo: "m2" });
    expect(next.text).toBe("paid 7");
    expect(run.count()).toBe(2);
    expect(run.stderr()).toContain("so your carrier setting is applied");
    await run.client.close();
  }, 60_000);

  it("M2R13-H HTTP: carrier=meta across a restart keeps the blocked retry blocked, one email; settled, the setting applies", async () => {
    const provider = new FakeProvider({
      defaultOperation: { idempotency: "keyed", errorStyle: "resend" },
      keyTtlMs: DAY,
    });
    const ledgerPath = join(tempDir(), "a space", "ledger.db");
    const base = { to: "a@example.com", subject: "hi", body: "hello" };
    const rigWith = async (
      keyCarriers: Record<string, { kind: "meta" }>,
      faults: Array<{ tool: string; call: number[]; fault: { kind: "commit-then-drop" } }>,
    ) => {
      const warnings: string[] = [];
      let fakeRef:
        | { handleMessage(message: unknown, options: object): Promise<unknown> }
        | undefined;
      const rig = await startRig(
        {
          provider,
          honorMetaKey: true,
          honorArgumentKey: false,
          faults,
          intercept: async (seen, res) => {
            if (seen.body?.method !== "tools/list" || fakeRef === undefined) return false;
            const response = (await fakeRef.handleMessage(seen.body, {})) as {
              result: { tools: Array<Record<string, unknown>> };
            };
            for (const tool of response.result.tools) {
              if (tool.name === "send_email") {
                tool._meta = { "com.retrysafe/carrier": "arg:subject" };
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
          keyCarriers,
          ledgerPath,
          warn: (message) => warnings.push(message),
          callTimeoutMs: 1_500,
        },
      );
      fakeRef = rig.upstream.fake;
      return { rig, warnings };
    };

    const one = await rigWith({}, [
      { tool: "send_email", call: [1], fault: { kind: "commit-then-drop" } },
    ]);
    await one.rig.post("tools/list", { _meta: {} });
    const first = await one.rig.call("send_email", base);
    expect(structured(first).code).toBe("retrysafe.uncertain");
    expect(structured(first).operation_id).toBe("hi");
    expect(structured(await one.rig.call("send_email", base)).code).toBe("retrysafe.uncertain");
    expect(provider.effects()).toHaveLength(1);
    await cleanupHttp();

    const two = await rigWith({ send_email: { kind: "meta" } }, []);
    await two.rig.post("tools/list", { _meta: {} });
    for (let i = 0; i < 2; i++) {
      const retry = await two.rig.call("send_email", base);
      expect(provider.effects(), "one email").toHaveLength(1);
      expect(retry.json?.error).toBeUndefined();
      expect(structured(retry).code).toBe("retrysafe.uncertain");
      expect(structured(retry).operation_id).toBe("hi");
    }
    expect(two.rig.upstream.fake.calls.length, "nothing forwarded").toBe(0);
    expectHeldWarning(two.warnings.join("\n"), "send_email", "hi");

    // Settled by a person (resolve writes to the ledger while the runtime runs).
    const side = openLedger(ledgerPath);
    resolveByHand(side, { operationId: "hi", resolution: "confirmed", note: NOTE, by: "tester" });
    side.close();
    const after = await two.rig.call("send_email", base);
    expect(after.json?.error).toBeUndefined();
    expect(structured(after).code).toBeUndefined();
    expect(provider.effects(), "a new, separate email after 'it happened'").toHaveLength(2);
    expect(two.warnings.join("\n")).toContain("so your carrier setting is applied");
  }, 60_000);
});

/** The runtime in front of the hardened Stripe server, against a fake Stripe API. */
async function stripeRuntime(
  dir: string,
  fake: { apiKey: string; url: string },
  carrier = "",
  httpTimeoutMs = "1500",
) {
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
      `create-refund=${REFUNDS}${carrier}`,
      "--",
      process.execPath,
      ...nodeArgsFor(STRIPE_BIN),
    ],
    {
      STRIPE_SECRET_KEY: fake.apiKey,
      STRIPE_BASE_URL: fake.url,
      RETRYSAFE_LEDGER: join(dir, "server.db"),
      RETRYSAFE_HTTP_TIMEOUT_MS: httpTimeoutMs,
    },
  );
  closers.push(() => client.close());
  await client.initialize();
  return client;
}

describe("milestone two thirteenth review: hardened Stripe, resolve and calls before listing", () => {
  const base = { charge: "ch_1", amount: 500 };

  it("M2R13-D a call lost before listing, resolved as not executed, then a restart with carrier arg:operation_id: the same-ID retry sends exactly once, and a later one is refused with words that work", async () => {
    const fake = await startFakeStripe({});
    closers.push(() => fake.close());
    const dir = join(tempDir(), "a space");
    let client = await stripeRuntime(dir, fake, "", "500");
    fake.faults.push({ kind: "hang", commit: false });
    for (let i = 0; i < 6; i++) fake.faults.push({ kind: "status", status: 500, commit: false });
    const lost = await client.call(
      "create-refund",
      { ...base, operation_id: "K" },
      { idempotencyKey: "K" },
    );
    expect(lost.structured.code).toBe("retrysafe.uncertain");
    await sleep(1_500);
    fake.faults.length = 0;
    await client.close();
    expect(fake.count("create-refund")).toBe(0);
    const resolved = await runCli([
      "ops",
      "resolve",
      "K",
      "--not-executed",
      "--note",
      NOTE,
      "--ledger",
      join(dir, "runtime.db"),
    ]);
    expect(resolved.code, resolved.err).toBe(0);

    client = await stripeRuntime(dir, fake, ":carrier=arg:operation_id");
    await client.request("tools/list", { _meta: {} });
    const retry = await client.call(
      "create-refund",
      { ...base, operation_id: "K" },
      { idempotencyKey: "K" },
    );
    expect(retry.raw.error, "not a dead end").toBeUndefined();
    expect(retry.text).toContain("The refund was created");
    expect(fake.count("create-refund"), "sent exactly once").toBe(1);
    expect(client.stderr.join("")).toContain("your carrier setting is not applied yet");
    expect(client.stderr.join("")).toContain(
      "K was resolved by hand as not happened; it is settled when the agent sends that retry",
    );

    for (const [args, meta] of [
      [{ ...base, operation_id: "K" }, {}],
      [base, { idempotencyKey: "K" }],
      [{ ...base, operation_id: "K" }, { idempotencyKey: "K" }],
    ] as const) {
      const again = await client.call("create-refund", args, meta);
      const text = JSON.stringify(again.raw);
      expect(text).not.toContain("send it again with exactly the earlier details");
      expect(text).toContain(
        "was recorded before RetrySafe changed how it reads this tool's calls",
      );
      expect(text).toContain("retrysafe ops list --ledger");
      expect(fake.count("create-refund")).toBe(1);
    }
    expect(client.stderr.join("")).toContain("so your carrier setting is applied");
  }, 60_000);

  it("M2R13-L a call before any listing, then an argument-only agent in front of the hardened Stripe server: after the listing its calls go through", async () => {
    const fake = await startFakeStripe({});
    closers.push(() => fake.close());
    const dir = join(tempDir(), "a space");
    let client = await stripeRuntime(dir, fake);
    // Before any listing the runtime reads no argument; the server sees two IDs and refuses.
    const early = await client.call("create-refund", { ...base, operation_id: "K1" });
    expect(JSON.stringify(early.raw)).toContain("two different operation IDs");
    expect(fake.count("create-refund")).toBe(0);
    await client.request("tools/list", { _meta: {} });
    const stderr = client.stderr.join("");
    expect(stderr).not.toContain("RetrySafe ignores that change");
    expect(stderr).toContain("create-refund (arg:operation_id)");

    const argOnly = await client.call("create-refund", { ...base, operation_id: "K2" });
    expect(argOnly.raw.error).toBeUndefined();
    expect(argOnly.text).toContain("The refund was created");
    expect(argOnly.structured.operation_id ?? argOnly.text).toBeDefined();
    expect(fake.count("create-refund")).toBe(1);
    await client.close();

    // After a restart, before any listing, the same agent's retry is read the same way.
    client = await stripeRuntime(dir, fake);
    const retry = await client.call("create-refund", { ...base, operation_id: "K2" });
    expect(retry.raw.error).toBeUndefined();
    expect(fake.count("create-refund")).toBe(1);
    const another = await client.call("create-refund", {
      ...base,
      amount: 300,
      operation_id: "K3",
    });
    expect(another.raw.error).toBeUndefined();
    expect(fake.count("create-refund")).toBe(2);
  }, 60_000);

  it("M2R13-L2 a call before any listing that is unsettled keeps 'no argument' until it is settled: the retry stays blocked, then the declaration is followed", async () => {
    const fake = await startFakeStripe({});
    closers.push(() => fake.close());
    const dir = join(tempDir(), "a space");
    const client = await stripeRuntime(dir, fake);
    fake.faults.push({ kind: "hang", commit: true });
    const both = { ...base, operation_id: "K" };
    const lost = await client.call("create-refund", both, { idempotencyKey: "K" });
    expect(lost.structured.code).toBe("retrysafe.uncertain");
    await sleep(2_200);
    expect(fake.count("create-refund")).toBe(1);

    await client.request("tools/list", { _meta: {} });
    const why =
      client.stderr
        .join("")
        .split("\n")
        .find((l) => l.includes("was called before RetrySafe read a listing")) ?? "";
    expect(why).toContain('declares the operation ID argument "operation_id"');
    expect(why).toContain("1 earlier call of this tool is unsettled");
    const blocked = await client.call("create-refund", both, { idempotencyKey: "K" });
    expect(blocked.structured.code).toBe("retrysafe.uncertain");
    expect(fake.count("create-refund")).toBe(1);

    const resolved = await runPrintedResolve(why, "K", "confirmed");
    expect(resolved.code, resolved.err).toBe(0);
    const argOnly = await client.call("create-refund", {
      ...base,
      amount: 300,
      operation_id: "K9",
    });
    expect(argOnly.raw.error).toBeUndefined();
    expect(argOnly.text).toContain("The refund was created");
    expect(fake.count("create-refund")).toBe(2);
    expect(client.stderr.join("")).toContain("create-refund (arg:operation_id)");
  }, 60_000);
});

/** The server id these fixtures and their runtimes use. */
const SERVER_ID = "srv";

/**
 * A ledger file in format 6, as an earlier development build left it: no identity rules, and
 * one operation whose reply was lost (UNCERTAIN), hashed the way that build read the call.
 */
function formatSixLedger(
  path: string,
  operationId: string,
  hashed: Record<string, unknown>,
  state: "UNCERTAIN" | "CONFIRMED" = "UNCERTAIN",
): void {
  const ledger: Ledger = openLedger(path);
  const planned = ledger.plan({
    operationId,
    serverId: SERVER_ID,
    toolName: "pay",
    argumentHash: argumentHash(hashed),
    classification: {
      mutating: true,
      effectClass: "irreversible",
      policy: "fail_closed",
      carrier: "none",
      source: "default",
      trustLevel: "UNKNOWN",
    },
  });
  const at = () => new Date().toISOString();
  ledger.apply(
    transition({
      operationId,
      from: planned.record.state,
      fromOutcome: null,
      to: "DISPATCHED",
      attempt: 0,
      reason: "dispatch",
      at: at(),
    }),
  );
  ledger.apply(
    transition({
      operationId,
      from: "DISPATCHED",
      fromOutcome: null,
      to: state,
      attempt: 1,
      reason: state === "UNCERTAIN" ? "timeout" : "success",
      at: at(),
    }),
  );
  ledger.close();
  const raw = new Database(path);
  raw.exec("DROP TABLE identity_rules;");
  raw.pragma("user_version = 6");
  raw.close();
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function formatOf(path: string): number {
  const raw = new Database(path, { readonly: true });
  try {
    return raw.pragma("user_version", { simple: true }) as number;
  } finally {
    raw.close();
  }
}

describe("milestone two thirteenth review: ledgers from earlier development builds", () => {
  it.each([
    ["M2R13-M1", "arg:operation_id", "K", { amount: 5, memo: "m1" }],
    ["M2R13-M2", "arg:memo", "m1", { amount: 5, operation_id: "K" }],
    [
      "M2R13-M4",
      "arg:operation_id",
      newOperationId(),
      { amount: 5, memo: "m1", operation_id: "K" },
    ],
  ] as const)(
    "%s a format 6 ledger with an unsettled call (declaration %s) is refused; the file is unchanged; nothing is sent; ops list and ops resolve say why; moved aside, a new ledger works",
    async (_name, decls, operationId, hashed) => {
      const dir = join(tempDir(), "a space");
      const path = join(dir, "runtime.db");
      mkdirSync(dir, { recursive: true });
      formatSixLedger(path, operationId, hashed);
      const hashBefore = sha256(path);

      let refused = "";
      try {
        await declaringRuntime(dir, { decls, serverId: SERVER_ID });
      } catch (error) {
        refused = (error as Error).message;
      }
      expect(refused).toContain("server exited (1)");
      expect(refused).toContain(
        "was written by a pre-release development build of RetrySafe (format 6)",
      );
      expect(refused).toContain("it has not been changed");
      expect(refused).not.toContain("    at ");
      expect(refused).toContain(`mv '${path}' '${path}.old'`);
      expect(refused).toContain("no longer protects the operations in the old file");
      expect(formatOf(path)).toBe(6);
      expect(sha256(path)).toBe(hashBefore);
      expect(existsSync(join(dir, "effects.txt")), "nothing was sent").toBe(false);

      const listed = await runCli(["ops", "list", "--ledger", path]);
      expect(listed.code).toBe(1);
      expect(listed.err).toContain("pre-release development build");
      expect(listed.err).not.toContain("    at ");
      const resolved = await runCli([
        "ops",
        "resolve",
        operationId,
        "--confirmed",
        "--note",
        NOTE,
        "--ledger",
        path,
      ]);
      expect(resolved.code).toBe(1);
      expect(resolved.err).toContain("pre-release development build");
      expect(resolved.err).not.toContain("    at ");
      expect(formatOf(path)).toBe(6);
      expect(sha256(path)).toBe(hashBefore);

      // The second way forward: move it aside. The new ledger works.
      renameSync(path, `${path}.old`);
      const run = await declaringRuntime(dir, { decls, serverId: SERVER_ID });
      await run.list();
      const call = await run.client.call("pay", { amount: 5, memo: "m1", operation_id: "K" });
      expect(call.text).toBe("paid 5");
      expect(run.count()).toBe(1);
      await run.client.close();
    },
    60_000,
  );

  it("M2R13-M5 a format 6 ledger with nothing unsettled is refused too, and left byte for byte as it was", async () => {
    const dir = join(tempDir(), "a space");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "runtime.db");
    formatSixLedger(path, "K", { amount: 5, memo: "m1" }, "CONFIRMED");
    const hashBefore = sha256(path);
    let refused = "";
    try {
      await declaringRuntime(dir, { decls: "arg:operation_id", serverId: SERVER_ID });
    } catch (error) {
      refused = (error as Error).message;
    }
    expect(refused).toContain("pre-release development build");
    expect(formatOf(path)).toBe(6);
    expect(sha256(path)).toBe(hashBefore);
  }, 60_000);

  it("M2R13-M6 a format 7 ledger, as the last development builds wrote it, is refused like any other pre-release ledger, unchanged; moved aside as the message says, a new ledger works", async () => {
    const dir = join(tempDir(), "a space");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "runtime.db");
    formatSixLedger(path, "K", { amount: 5, memo: "m1" });
    // What those builds wrote: the empty rules table, and the number 7.
    const raw = new Database(path);
    raw.exec(
      "CREATE TABLE identity_rules (server_id TEXT NOT NULL, tool_name TEXT NOT NULL, rule TEXT NOT NULL, source TEXT NOT NULL, frozen_at TEXT NOT NULL, PRIMARY KEY (server_id, tool_name));",
    );
    raw.pragma("user_version = 7");
    raw.close();
    const hashBefore = sha256(path);

    let refused = "";
    try {
      await declaringRuntime(dir, { decls: "arg:operation_id", serverId: SERVER_ID });
    } catch (error) {
      refused = (error as Error).message;
    }
    expect(refused).toContain(
      "was written by a pre-release development build of RetrySafe (format 7)",
    );
    expect(refused).toContain("it has not been changed");
    expect(refused).not.toContain("was upgraded by an earlier development build");
    expect(existsSync(join(dir, "effects.txt")), "nothing was sent").toBe(false);
    expect(formatOf(path)).toBe(7);
    expect(sha256(path)).toBe(hashBefore);

    const resolved = await runCli([
      "ops",
      "resolve",
      "K",
      "--confirmed",
      "--note",
      NOTE,
      "--ledger",
      path,
    ]);
    expect(resolved.code).toBe(1);
    expect(resolved.err).toContain("pre-release development build");
    expect(sha256(path)).toBe(hashBefore);

    // Move it aside, with the -wal and -shm files the refusal's own look created next to it.
    expect(refused).toContain(`mv '${path}-wal' '${path}.old-wal'`);
    expect(refused).toContain(`mv '${path}-shm' '${path}.old-shm'`);
    for (const suffix of ["", "-wal", "-shm"]) {
      if (existsSync(`${path}${suffix}`)) renameSync(`${path}${suffix}`, `${path}.old${suffix}`);
    }
    const run = await declaringRuntime(dir, { decls: "arg:operation_id", serverId: SERVER_ID });
    await run.list();
    expect((await run.client.call("pay", { amount: 6, memo: "m2", operation_id: "Z" })).text).toBe(
      "paid 6",
    );
    await run.client.close();
  }, 60_000);
});

describe("milestone two thirteenth review: warning words", () => {
  it("M2R13-W a rule kept from an earlier carrier setting is described as that, never as a declaration the server dropped", async () => {
    const dir = join(tempDir(), "a space");
    let run = await declaringRuntime(dir, { decls: "", carrier: ":carrier=arg:memo" });
    await run.list();
    await run.client.close();
    run = await declaringRuntime(dir, { decls: "" });
    await run.list();
    const stderr = run.stderr();
    expect(stderr).not.toContain("no longer declares");
    expect(stderr).toContain(
      "tool pay: no carrier is set for this tool now, but an earlier carrier setting of yours fixed how RetrySafe reads its calls",
    );
    expect(stderr).toContain("The server's tool listing declares no operation ID argument");
    await run.client.close();
  }, 60_000);
});
