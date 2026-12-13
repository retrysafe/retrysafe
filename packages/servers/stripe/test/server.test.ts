import { existsSync } from "node:fs";
import { join } from "node:path";
import { LedgerLockedError } from "@retrysafe/core";
import { afterEach, describe, expect, it } from "vitest";
import { nodeArgsFor, StdioClient, tempDir } from "../../../sdk/test/support/child.js";
import { createStripeServer, isTestKey, LiveKeyError } from "../src/index.js";
import { DAY_MS } from "./fake-stripe.js";
import { BIN, REFUND, type StripeHarness, stripeHarness } from "./harness.js";

function repeatMarker(reply: { raw: Record<string, unknown> }): unknown {
  const result = reply.raw.result as { _meta?: Record<string, unknown> } | undefined;
  return result?._meta?.["com.retrysafe/repeat"];
}

const SLOW = 60_000;

let harness: StripeHarness | undefined;
async function setup(): Promise<StripeHarness> {
  harness = await stripeHarness();
  return harness;
}
afterEach(async () => {
  await harness?.stop();
  harness = undefined;
});

const lostTwice = [
  { kind: "drop-response", commit: true },
  { kind: "drop-response", commit: true },
] as const;

describe("hardened Stripe server: tools", () => {
  it(
    "offers the five tools, and the refund tool says what the official server's retry flow is not",
    async () => {
      const h = await setup();
      const client = await h.start();
      const reply = await client.request("tools/list");
      const tools = (reply.result as { tools: Record<string, unknown>[] }).tools;
      expect(tools.map((t) => t.name)).toEqual([
        "create-refund",
        "create-payment-intent",
        "create-customer",
        "get-refund",
        "list-events",
      ]);
      const refund = tools[0] as { description: string; annotations: Record<string, boolean> };
      expect(refund.description).toContain("operation_id is required");
      expect(refund.description).toContain("sends operation_id to Stripe as the Idempotency-Key");
      expect(refund.description).not.toContain("official Stripe MCP server");
      expect(refund.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false });
      for (const tool of tools.slice(3)) {
        expect((tool as { annotations: Record<string, boolean> }).annotations.readOnlyHint).toBe(
          true,
        );
      }
    },
    SLOW,
  );
});

describe("hardened Stripe server: refunds", () => {
  it(
    "success returns the refund id, sent form-encoded with the operation id as the Idempotency-Key",
    async () => {
      const h = await setup();
      const client = await h.start();
      const reply = await client.call("create-refund", { ...REFUND, operation_id: "op-refund" });
      expect(reply.isError).toBe(false);
      const effects = h.fake.provider.effects({ operation: "create-refund" });
      expect(effects).toHaveLength(1);
      expect(reply.structured).toMatchObject({
        id: effects[0]?.id,
        object: "refund",
        amount: 500,
        operation_id: "op-refund",
        idempotent_replayed: false,
      });
      const post = h.fake.posts("/v1/refunds")[0];
      expect(post?.headers["idempotency-key"]).toBe("op-refund");
      expect(post?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
      expect(post?.body).toBe("charge=ch_test_1&amount=500");
      expect(post?.headers.authorization).toBe(`Bearer ${h.fake.apiKey}`);
      expect(JSON.stringify([reply.raw, client.stderr])).not.toContain(h.fake.apiKey);
      // R4-8 a proper sentence, not "The refund done".
      expect(reply.text).toBe(
        `The refund was created (id ${effects[0]?.id}). Operation ID: op-refund.`,
      );
    },
    SLOW,
  );

  it(
    "refuses a refund without an operation id, in plain words, and sends nothing",
    async () => {
      const h = await setup();
      const client = await h.start();
      const reply = await client.call("create-refund", { ...REFUND });
      expect(reply.isError).toBe(true);
      expect(reply.structured.code).toBe("operation_id_required");
      expect(reply.text).toContain("needs an operation_id");
      expect(reply.text).toContain("No refund was made");
      expect(h.fake.requests).toHaveLength(0);
      expect(h.fake.count("create-refund")).toBe(0);
    },
    SLOW,
  );

  it(
    "accepts the operation id the caller's runtime put in _meta",
    async () => {
      const h = await setup();
      const client = await h.start();
      const reply = await client.call(
        "create-refund",
        { ...REFUND },
        {
          "com.retrysafe/operation": { id: "from-runtime", attempt: 1 },
          idempotencyKey: "from-runtime",
        },
      );
      expect(reply.isError).toBe(false);
      expect(h.fake.posts("/v1/refunds")[0]?.headers["idempotency-key"]).toBe("from-runtime");
    },
    SLOW,
  );

  it(
    "RF-1 accepts a refund named only by _meta.idempotencyKey, and the same key again never refunds twice",
    async () => {
      const h = await setup();
      const client = await h.start();
      const meta = { idempotencyKey: "runtime-assigned-1" };
      const first = await client.call("create-refund", { ...REFUND }, meta);
      expect(first.isError).toBe(false);
      expect(h.fake.posts("/v1/refunds")[0]?.headers["idempotency-key"]).toBe("runtime-assigned-1");
      const again = await client.call("create-refund", { ...REFUND }, meta);
      expect(again.isError).toBe(false);
      expect(again.structured.id).toBe(first.structured.id);
      expect(h.fake.count("create-refund")).toBe(1);
    },
    SLOW,
  );

  it(
    "needs exactly one of charge and payment_intent",
    async () => {
      const h = await setup();
      const client = await h.start();
      const neither = await client.call("create-refund", { operation_id: "op-x" });
      expect(neither.structured.code).toBe("invalid_arguments");
      const both = await client.call("create-refund", {
        charge: "ch_1",
        payment_intent: "pi_1",
        operation_id: "op-y",
      });
      expect(both.structured.code).toBe("invalid_arguments");
      expect(h.fake.requests).toHaveLength(0);
    },
    SLOW,
  );

  it(
    "a reply lost once is recovered in the same call by replaying the key: one refund, original id, replay marker seen",
    async () => {
      const h = await setup();
      h.fake.faults.push({ kind: "drop-response", commit: true });
      const client = await h.start();
      const reply = await client.call("create-refund", { ...REFUND, operation_id: "op-lost-once" });
      expect(reply.isError).toBe(false);
      expect(h.fake.count("create-refund")).toBe(1);
      expect(reply.structured.id).toBe(h.fake.provider.effects()[0]?.id);
      expect(reply.structured.idempotent_replayed).toBe(true);
      expect(h.fake.posts("/v1/refunds").map((r) => r.headers["idempotency-key"])).toEqual([
        "op-lost-once",
        "op-lost-once",
      ]);
    },
    SLOW,
  );

  it(
    "a reply lost twice is uncertain; a retry with the same operation id recovers the original refund",
    async () => {
      const h = await setup();
      h.fake.faults.push(...lostTwice);
      const client = await h.start();
      const first = await client.call("create-refund", { ...REFUND, operation_id: "op-lost" });
      expect(first.isError).toBe(true);
      expect(first.structured).toMatchObject({
        code: "retrysafe.uncertain",
        operation_id: "op-lost",
      });
      expect(first.structured.next_actions).toEqual(expect.any(Array));
      // The refusal names the exact command that records what the person found.
      expect(first.text).toContain("retrysafe ops resolve op-lost --confirmed --note");
      expect(first.text).toContain("retrysafe ops resolve op-lost --not-executed --note");
      expect(first.text).toContain("with a new operation ID");
      expect(h.fake.count("create-refund")).toBe(1);
      // Inside the key's life a retry does check again, and the reply says so.
      expect((first.structured.next_actions as string[]).join("\n")).toContain(
        "RetrySafe will check with the provider again",
      );

      const retry = await client.call("create-refund", { ...REFUND, operation_id: "op-lost" });
      expect(retry.isError).toBe(false);
      expect(retry.structured.id).toBe(h.fake.provider.effects()[0]?.id);
      expect(retry.structured.idempotent_replayed).toBe(true);
      expect(h.fake.count("create-refund")).toBe(1);
    },
    SLOW,
  );

  it(
    "a timeout after the refund is ambiguous and recovered by replay",
    async () => {
      const h = await setup();
      h.fake.faults.push({ kind: "hang", commit: true });
      // The fake never answers the first request, so it times out whatever the timeout is. The
      // same timeout also covers the replay that follows, which must answer in time even when the
      // full suite loads the machine: 400 ms was too short under load, so the margin is wide.
      const client = await h.start({ timeoutMs: 3000 });
      const reply = await client.call("create-refund", { ...REFUND, operation_id: "op-timeout" });
      expect(reply.isError).toBe(false);
      expect(h.fake.count("create-refund")).toBe(1);
      expect(reply.structured.idempotent_replayed).toBe(true);
    },
    SLOW,
  );

  it(
    "same key with a changed amount is refused locally as a mismatch and sends nothing (EG-052)",
    async () => {
      const h = await setup();
      const client = await h.start();
      await client.call("create-refund", { ...REFUND, operation_id: "op-mismatch" });
      const postsBefore = h.fake.allPosts.length;
      const changed = await client.call("create-refund", {
        ...REFUND,
        amount: 900,
        operation_id: "op-mismatch",
      });
      expect(changed.isError).toBe(true);
      expect(changed.structured).toMatchObject({
        code: "idempotency_key_conflict",
        operation_id: "op-mismatch",
      });
      expect(h.fake.allPosts).toHaveLength(postsBefore);
      expect(h.fake.count("create-refund")).toBe(1);
    },
    SLOW,
  );

  it(
    "Stripe's own 400 idempotency_error surfaces as a mismatch (a server with no memory of the key)",
    async () => {
      const h = await setup();
      const first = await h.start();
      await first.call("create-refund", { ...REFUND, operation_id: "op-provider-mismatch" });
      const second = await h.start({ ledger: join(h.dir, "other-ledger.db") });
      const changed = await second.call("create-refund", {
        ...REFUND,
        amount: 900,
        operation_id: "op-provider-mismatch",
      });
      expect(changed.isError).toBe(true);
      expect(changed.structured.code).toBe("idempotency_key_conflict");
      expect(h.fake.count("create-refund")).toBe(1);
      expect(h.fake.allPosts.at(-1)?.headers["idempotency-key"]).toBe("op-provider-mismatch");
      // R4-8 the request reached Stripe and Stripe refused it: the words must not say it was not sent.
      expect(changed.text).not.toContain("Nothing was sent");
      expect(changed.text).toContain(
        "reached the provider and it refused it, so nothing new was done",
      );
    },
    SLOW,
  );

  it(
    "a lost reply after the key expired sends nothing again and stays uncertain",
    async () => {
      const h = await setup();
      h.fake.faults.push(...lostTwice);
      const client = await h.start();
      const first = await client.call("create-refund", { ...REFUND, operation_id: "op-expired" });
      expect(first.structured.code).toBe("retrysafe.uncertain");
      const postsBefore = h.fake.allPosts.length;

      h.clock.advance(DAY_MS + 3_600_000);
      const retry = await client.call("create-refund", { ...REFUND, operation_id: "op-expired" });
      expect(retry.isError).toBe(true);
      expect(retry.structured.code).toBe("retrysafe.uncertain");
      expect(h.fake.count("create-refund")).toBe(1);
      expect(h.fake.allPosts).toHaveLength(postsBefore);
      // R4-9 nothing can check any more, so the reply must not promise that RetrySafe will.
      const actions = (retry.structured.next_actions as string[]).join("\n");
      expect(actions).not.toContain("will check");
      expect(actions).toContain("A person should check with the provider");
      expect(actions).toContain("ops resolve for operation op-expired");
      expect(retry.text).toContain("retrysafe ops resolve op-expired --confirmed --note");
    },
    SLOW,
  );

  it(
    "after the key expired, a refund event for the same key is not proof: it stays uncertain and the events list is never read",
    async () => {
      const h = await setup();
      h.fake.faults.push(...lostTwice);
      h.fake.eventsMode = "ok";
      const client = await h.start();
      const first = await client.call("create-refund", { ...REFUND, operation_id: "op-events" });
      expect(first.structured.code).toBe("retrysafe.uncertain");
      const postsBefore = h.fake.allPosts.length;

      h.clock.advance(DAY_MS + 3_600_000);
      const retry = await client.call("create-refund", { ...REFUND, operation_id: "op-events" });
      expect(retry.isError).toBe(true);
      expect(retry.structured.code).toBe("retrysafe.uncertain");
      expect(retry.text).toContain("retrysafe ops resolve op-events");
      // The refund did happen at Stripe, and an event for it exists. It is still not read.
      expect(h.fake.count("create-refund")).toBe(1);
      expect(h.fake.allPosts).toHaveLength(postsBefore);
      expect(
        h.fake.requests.filter((r) => r.method === "GET" && r.path === "/v1/events"),
      ).toHaveLength(0);
    },
    SLOW,
  );

  it(
    "a 500 is uncertain, never a blind retry: only the same key is ever sent again",
    async () => {
      const h = await setup();
      h.fake.faults.push(
        { kind: "status", status: 500, commit: false },
        { kind: "status", status: 500, commit: false },
      );
      const client = await h.start();
      const reply = await client.call("create-refund", { ...REFUND, operation_id: "op-500" });
      expect(reply.isError).toBe(true);
      expect(reply.structured.code).toBe("retrysafe.uncertain");
      expect(h.fake.count("create-refund")).toBe(0);
      expect(h.fake.allPosts.map((r) => r.headers["idempotency-key"])).toEqual([
        "op-500",
        "op-500",
      ]);
      const retry = await client.call("create-refund", { ...REFUND, operation_id: "op-500" });
      expect(retry.isError).toBe(false);
      expect(h.fake.count("create-refund")).toBe(1);
    },
    SLOW,
  );

  it(
    "a stored 500 that replays as a 500 is uncertain, and still ends with one refund",
    async () => {
      const h = await setup();
      h.fake.faults.push(
        { kind: "status", status: 500, commit: true },
        { kind: "status", status: 500, commit: true },
      );
      const client = await h.start();
      const reply = await client.call("create-refund", {
        ...REFUND,
        operation_id: "op-500-stored",
      });
      expect(reply.structured.code).toBe("retrysafe.uncertain");
      expect(h.fake.count("create-refund")).toBe(1);
      const retry = await client.call("create-refund", {
        ...REFUND,
        operation_id: "op-500-stored",
      });
      expect(retry.isError).toBe(false);
      expect(retry.structured.id).toBe(h.fake.provider.effects()[0]?.id);
      expect(h.fake.count("create-refund")).toBe(1);
    },
    SLOW,
  );

  it(
    "a 429 and an ordinary 400 are safe failures (Stripe does not store them)",
    async () => {
      const h = await setup();
      h.fake.faults.push(
        { kind: "status", status: 429, commit: false },
        { kind: "status", status: 400, commit: false },
      );
      const client = await h.start();
      for (const id of ["op-429", "op-400"]) {
        const refused = await client.call("create-refund", { ...REFUND, operation_id: id });
        expect(refused.isError).toBe(true);
        expect(refused.structured.code).toBe("retrysafe.failed_safe");
      }
      expect(h.fake.count("create-refund")).toBe(0);
      const retry = await client.call("create-refund", { ...REFUND, operation_id: "op-429" });
      expect(retry.isError).toBe(false);
      expect(h.fake.count("create-refund")).toBe(1);
    },
    SLOW,
  );

  it(
    "nothing leaves the machine when Stripe cannot be reached: a safe failure",
    async () => {
      const h = await setup();
      const deadUrl = h.fake.url;
      await h.fake.close();
      const client = await h.start({ baseUrl: deadUrl });
      const reply = await client.call("create-refund", { ...REFUND, operation_id: "op-refused" });
      expect(reply.structured.code).toBe("retrysafe.failed_safe");
      expect(reply.text).toContain("did not leave this machine");
    },
    SLOW,
  );

  it(
    "a crash right after the refund: the restarted server marks it uncertain and a retry recovers the original",
    async () => {
      const h = await setup();
      h.fake.faults.push({ kind: "hang", commit: true });
      const client = await h.start({ timeoutMs: 20_000 });
      const pending = client.call("create-refund", { ...REFUND, operation_id: "op-crash" });
      pending.catch(() => {});
      for (let i = 0; i < 100 && h.fake.allPosts.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(h.fake.count("create-refund")).toBe(1);
      client.kill();
      await client.exited;

      const restarted = await h.start();
      const retry = await restarted.call("create-refund", { ...REFUND, operation_id: "op-crash" });
      expect(retry.isError).toBe(false);
      expect(retry.structured.id).toBe(h.fake.provider.effects()[0]?.id);
      expect(h.fake.count("create-refund")).toBe(1);
      expect(restarted.stderr.join("")).toContain("in flight");
    },
    SLOW,
  );
});

describe("hardened Stripe server: payment intents and customers", () => {
  it(
    "create-payment-intent works without an operation id, makes one, and recovers a lost reply with it",
    async () => {
      const h = await setup();
      h.fake.faults.push(...lostTwice);
      const client = await h.start();
      const first = await client.call("create-payment-intent", { amount: 2000, currency: "usd" });
      expect(first.structured.code).toBe("retrysafe.uncertain");
      const minted = String(first.structured.operation_id);
      expect(minted).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      const retry = await client.call("create-payment-intent", {
        amount: 2000,
        currency: "usd",
        operation_id: minted,
      });
      expect(retry.isError).toBe(false);
      expect(retry.structured).toMatchObject({ object: "payment_intent", amount: 2000 });
      expect(h.fake.count("create-payment-intent")).toBe(1);
      expect(h.fake.posts("/v1/payment_intents")[0]?.body).toBe("amount=2000&currency=usd");
    },
    SLOW,
  );

  it(
    "create-customer creates one customer per operation id",
    async () => {
      const h = await setup();
      const client = await h.start();
      const args = { email: "a@example.com", name: "Ada", operation_id: "op-cus" };
      const one = await client.call("create-customer", args);
      const two = await client.call("create-customer", args);
      expect(one.isError).toBe(false);
      expect(two.structured).toMatchObject({ id: one.structured.id });
      expect(two.structured.retrysafe).toBeUndefined();
      expect(repeatMarker(two)).toMatchObject({ deduplicated: true });
      expect(h.fake.count("create-customer")).toBe(1);
      expect(h.fake.posts("/v1/customers")[0]?.body).toBe("email=a%40example.com&name=Ada");
    },
    SLOW,
  );

  it(
    "two different operation ids with the same arguments are two customers",
    async () => {
      const h = await setup();
      const client = await h.start();
      const args = { email: "a@example.com", name: "Ada" };
      await client.call("create-customer", { ...args, operation_id: "op-1" });
      await client.call("create-customer", { ...args, operation_id: "op-2" });
      expect(h.fake.count("create-customer")).toBe(2);
    },
    SLOW,
  );
});

describe("hardened Stripe server: reading", () => {
  it(
    "get-refund and list-events read back what happened",
    async () => {
      const h = await setup();
      const client = await h.start();
      const made = await client.call("create-refund", { ...REFUND, operation_id: "op-read" });
      const id = String(made.structured.id);
      const one = await client.call("get-refund", { id });
      expect(one.structured).toMatchObject({ id, object: "refund", amount: 500 });
      const events = await client.call("list-events", { type: "refund.created", limit: 5 });
      const data = events.structured.data as { request: { idempotency_key: string } }[];
      expect(data.map((e) => e.request.idempotency_key)).toEqual(["op-read"]);
      const missing = await client.call("get-refund", { id: "re_nope" });
      expect(missing.isError).toBe(true);
    },
    SLOW,
  );
});

describe("hardened Stripe server: start-up", () => {
  it.each([
    "sk_live_abcdefghijklmnop",
    "rk_live_abcdefghijklmnop",
    "SK_LIVE_abcdefghijklmnop",
    "SK_TEST_abcdefghijklmnop",
    "sk_org_live_abcdefghijklmnop",
    "pk_test_abcdefghijklmnop",
    "whsec_abcdefghijklmnop",
  ])(
    "refuses to start with any key that is not sk_test_ or rk_test_ (%s) and never prints it",
    async (key) => {
      const dir = tempDir("retrysafe-stripe-live-");
      const client = new StdioClient(process.execPath, nodeArgsFor(BIN), {
        STRIPE_SECRET_KEY: key,
        RETRYSAFE_LEDGER: join(dir, "ledger.db"),
      });
      expect(await client.exited).toBe(1);
      const stderr = client.stderr.join("");
      expect(stderr).toContain("live Stripe key");
      expect(stderr).toContain("test mode only");
      expect(stderr).not.toContain(key);
      expect(existsSync(join(dir, "ledger.db"))).toBe(false);
    },
  );

  it("refuses to start without a key, and says to use a test key", async () => {
    const dir = tempDir("retrysafe-stripe-nokey-");
    const client = new StdioClient(process.execPath, nodeArgsFor(BIN), {
      STRIPE_SECRET_KEY: "",
      RETRYSAFE_LEDGER: join(dir, "ledger.db"),
    });
    expect(await client.exited).toBe(1);
    expect(client.stderr.join("")).toContain("STRIPE_SECRET_KEY is not set");
  });

  it(
    "a second server on the same ledger refuses to start with a plain message, and the first keeps working",
    async () => {
      const h = await setup();
      const ledger = join(h.dir, "shared.db");
      const first = await h.start({ ledger });
      const second = new StdioClient(process.execPath, nodeArgsFor(BIN), {
        STRIPE_SECRET_KEY: h.fake.apiKey,
        STRIPE_BASE_URL: h.fake.url,
        RETRYSAFE_LEDGER: ledger,
      });
      expect(await second.exited).toBe(1);
      const stderr = second.stderr.join("");
      expect(stderr).toContain("is in use by process");
      expect(stderr).toContain("Only one RetrySafe server or runtime may use a ledger at a time");
      expect(stderr).toContain("set RETRYSAFE_LEDGER to a different file");
      expect(stderr).not.toContain(h.fake.apiKey);
      const done = await first.call("create-payment-intent", { amount: 700, currency: "usd" });
      expect(done.isError).toBe(false);
      expect(h.fake.count("create-payment-intent")).toBe(1);
    },
    SLOW,
  );

  it("in one process too: the second server is refused before it opens the ledger, and closing frees it", async () => {
    const dir = tempDir("retrysafe-stripe-lock-");
    const ledgerPath = join(dir, "ledger.db");
    const first = createStripeServer({ apiKey: "sk_test_x", ledgerPath });
    expect(() => createStripeServer({ apiKey: "sk_test_x", ledgerPath })).toThrow(
      LedgerLockedError,
    );
    first.close();
    first.close();
    expect(existsSync(`${ledgerPath}.lock`)).toBe(false);
    createStripeServer({ apiKey: "sk_test_x", ledgerPath }).close();
  });

  it("keeps its ledger in the per-user state folder by default, not the folder it starts in", async () => {
    const dir = tempDir("retrysafe-stripe-state-");
    const work = tempDir("retrysafe-stripe-cwd-");
    const client = new StdioClient(
      process.execPath,
      nodeArgsFor(BIN),
      { STRIPE_SECRET_KEY: "sk_test_x", RETRYSAFE_LEDGER: "", XDG_STATE_HOME: dir },
      { cwd: work },
    );
    await client.initialize();
    expect(existsSync(join(dir, "retrysafe", "retrysafe-stripe.db"))).toBe(true);
    expect(existsSync(join(work, ".retrysafe"))).toBe(false);
    await client.close();
  });

  it("the library refuses a live key too, before it opens a ledger", () => {
    const dir = tempDir("retrysafe-stripe-lib-");
    const ledgerPath = join(dir, "ledger.db");
    expect(() => createStripeServer({ apiKey: " sk_live_x ", ledgerPath })).toThrow(LiveKeyError);
    expect(existsSync(ledgerPath)).toBe(false);
  });

  it("SK-1 the key check is an allow list: only sk_test_ and rk_test_, case-sensitive", () => {
    for (const key of ["sk_test_abc", "rk_test_abc", "  sk_test_abc  "]) {
      expect(isTestKey(key)).toBe(true);
    }
    for (const key of [
      "SK_LIVE_abc",
      "sk_live_abc",
      "rk_live_abc",
      "Sk_test_abc",
      "SK_TEST_abc",
      "xk_test_abc",
      "sk_testabc",
      "sk_org_live_abc",
      "",
    ]) {
      expect(isTestKey(key)).toBe(false);
      const dir = tempDir("retrysafe-stripe-allow-");
      const ledgerPath = join(dir, "ledger.db");
      let message = "";
      try {
        createStripeServer({ apiKey: key, ledgerPath });
      } catch (error) {
        expect(error).toBeInstanceOf(LiveKeyError);
        message = (error as Error).message;
      }
      expect(message).toContain("test mode only");
      if (key !== "") expect(message).not.toContain(key);
      expect(existsSync(ledgerPath)).toBe(false);
    }
  });
});
