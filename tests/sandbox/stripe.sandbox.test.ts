/**
 * EG-050 and EG-052 against Stripe TEST MODE, run end to end
 * through the hardened server's stdio process.
 *
 * A local forwarding proxy sits between the server and api.stripe.com. For the faulted call it
 * forwards the request, waits for Stripe's real answer, then destroys the socket toward the
 * server, so the reply is lost after Stripe committed. Runs only with RETRYSAFE_SANDBOX=1.
 *
 * Mutation budget for this file: at most one PaymentIntent (only if no usable charge exists),
 * two POSTs for EG-050 (the original and the replay) and one for EG-052. Every refund is 100 cents.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nodeArgsFor, StdioClient, tempDir } from "../../packages/sdk/test/support/child.ts";
import {
  assertStripeTestKey,
  budgetUsed,
  callApi,
  type ForwardingProxy,
  leaksSecret,
  record,
  SANDBOX_ENABLED,
  sandboxKeys,
  scrub,
  sleep,
  startForwardingProxy,
  writeResults,
} from "./support.ts";

const BIN = fileURLToPath(new URL("../../packages/servers/stripe/src/bin.ts", import.meta.url));
const REFUND_CENTS = 100;

const results: Record<string, unknown> = { provider: "stripe", mode: "test" };
let key = "";
let proxy: ForwardingProxy;
let dir = "";
let chargeId = "";
let chargeSource = "";
const clients: StdioClient[] = [];
const runId = Math.random().toString(16).slice(2, 10);
const operationId = `sandbox-eg050-${runId}`;
let eg050Done = false;
let refundId = "";
let startedAt = 0;
let directPosts = 0;

async function startServer(ledger: string): Promise<StdioClient> {
  const client = new StdioClient(process.execPath, nodeArgsFor(BIN), {
    STRIPE_SECRET_KEY: key,
    STRIPE_BASE_URL: proxy.url,
    RETRYSAFE_LEDGER: ledger,
    RETRYSAFE_HTTP_TIMEOUT_MS: "20000",
  });
  clients.push(client);
  await client.initialize();
  return client;
}

async function refundsOnCharge(): Promise<Record<string, unknown>[]> {
  const reply = await callApi("stripe", key, "GET", `/v1/refunds?charge=${chargeId}&limit=100`);
  expect(reply.status).toBe(200);
  const data = record(reply.json).data;
  return Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
}

interface EventsFacts {
  readonly path: string;
  readonly status: number;
  readonly foundAfterSeconds: number | null;
  readonly attempts: number;
  readonly eventTypesCarryingTheKey: string[];
  readonly requestObjectKeys: string[];
  readonly requestIdempotencyKeyMatches: boolean;
  readonly refundCreatedObjectIdIsRefundId: boolean;
}

/** Read-only GETs that record Stripe Events facts for the profile; the hardened server does not use an Events scan. Not mutations. */
async function eventsFacts(
  since: number,
  expectKey: string,
  expectId: string,
): Promise<EventsFacts> {
  const query = new URLSearchParams({
    type: "refund.created",
    "created[gte]": String(since - 60),
    limit: "100",
  });
  const path = `/v1/events?${query}`;
  let status = 0;
  let found: Record<string, unknown> | undefined;
  let attempts = 0;
  const began = Date.now();
  for (; attempts < 45 && found === undefined; ) {
    attempts += 1;
    const reply = await callApi("stripe", key, "GET", path);
    status = reply.status;
    const data = record(reply.json).data;
    if (Array.isArray(data)) {
      found = (data as Record<string, unknown>[]).find(
        (event) => record(event.request).idempotency_key === expectKey,
      );
    }
    if (found === undefined) await sleep(1000);
  }
  const everything = await callApi(
    "stripe",
    key,
    "GET",
    `/v1/events?${new URLSearchParams({ "created[gte]": String(since - 60), limit: "100" })}`,
  );
  const all = record(everything.json).data;
  const carrying = Array.isArray(all)
    ? (all as Record<string, unknown>[])
        .filter((event) => record(event.request).idempotency_key === expectKey)
        .map((event) => String(event.type))
    : [];
  const requestObject = record(found?.request);
  return {
    path: path.split("?")[0] ?? path,
    status,
    foundAfterSeconds: found === undefined ? null : Math.round((Date.now() - began) / 100) / 10,
    attempts,
    eventTypesCarryingTheKey: [...new Set(carrying)].sort(),
    requestObjectKeys: Object.keys(requestObject).sort(),
    requestIdempotencyKeyMatches: requestObject.idempotency_key === expectKey,
    refundCreatedObjectIdIsRefundId: record(record(found?.data).object).id === expectId,
  };
}

describe.skipIf(!SANDBOX_ENABLED)(
  "Stripe test mode: fault-injected refunds through the hardened server",
  () => {
    beforeAll(async () => {
      key = sandboxKeys().stripe;
      assertStripeTestKey(key);
      startedAt = Math.floor(Date.now() / 1000);
      dir = tempDir("retrysafe-sandbox-stripe-");
      proxy = await startForwardingProxy("stripe");

      // Reuse a confirmed test charge if the account has one. Prefer one we tagged earlier.
      const listed = await callApi("stripe", key, "GET", "/v1/charges?limit=100");
      expect(listed.status).toBe(200);
      const charges = (record(listed.json).data as Record<string, unknown>[]) ?? [];
      const usable = charges.filter(
        (c) =>
          c.status === "succeeded" &&
          c.paid === true &&
          c.livemode === false &&
          c.disputed !== true &&
          Number(c.amount) - Number(c.amount_refunded) >= 1000,
      );
      const tagged = usable.find((c) => record(c.metadata).retrysafe_sandbox === "1");
      const reuse = tagged ?? usable[0];
      if (reuse !== undefined) {
        chargeId = String(reuse.id);
        chargeSource =
          tagged !== undefined ? "reused (tagged retrysafe_sandbox)" : "reused (existing)";
      } else {
        directPosts += 1;
        const created = await callApi("stripe", key, "POST", "/v1/payment_intents", {
          form: {
            amount: "5000",
            currency: "usd",
            payment_method: "pm_card_visa",
            confirm: "true",
            "automatic_payment_methods[enabled]": "true",
            "automatic_payment_methods[allow_redirects]": "never",
            "metadata[retrysafe_sandbox]": "1",
          },
          idempotencyKey: `retrysafe-sandbox-setup-${new Date().toISOString().slice(0, 10)}-${runId}`,
        });
        expect(
          created.status,
          scrub(JSON.stringify(record(created.json).error ?? "no error")),
        ).toBe(200);
        const body = record(created.json);
        expect(body.status).toBe("succeeded");
        expect(body.livemode).toBe(false);
        chargeId = String(body.latest_charge);
        chargeSource = `created PaymentIntent ${String(body.id)} (5000 usd, pm_card_visa)`;
        results.paymentIntentId = body.id;
      }
      results.chargeId = chargeId;
      results.chargeSource = chargeSource;
    }, 120_000);

    afterAll(async () => {
      for (const client of clients) {
        try {
          await client.close();
        } catch {
          client.kill();
        }
      }
      await proxy?.close();
      results.proxyPosts = proxy?.posts().length ?? 0;
      results.directPosts = directPosts;
      results.stripeMutationsToday = budgetUsed().stripe;
      writeResults("stripe", results);
      if (dir !== "") rmSync(dir, { recursive: true, force: true });
    });

    it("EG-050: refund, response dropped, replay with the same key recovers the original refund", async () => {
      const before = await refundsOnCharge();
      proxy.dropNextPostResponses(1);
      const client = await startServer(join(dir, "ledger-a.db"));
      const reply = await client.call("create-refund", {
        charge: chargeId,
        amount: REFUND_CENTS,
        operation_id: operationId,
      });
      expect(reply.isError, reply.text).toBe(false);

      const posts = proxy.posts();
      expect(posts).toHaveLength(2);
      const [first, second] = posts;
      expect(first?.dropped).toBe(true);
      expect(first?.status).toBe(200);
      expect(first?.idempotencyKey).toBe(operationId);
      expect(first?.replayedHeader).toBeUndefined();
      expect(second?.dropped).toBe(false);
      expect(second?.idempotencyKey).toBe(operationId);
      expect(second?.status).toBe(200);
      expect(second?.replayedHeader).toBe("true");

      refundId = String(record(first?.json).id);
      expect(refundId).toMatch(/^re_/);
      expect(record(second?.json).id).toBe(refundId);
      expect(reply.structured.id).toBe(refundId);
      expect(reply.structured.idempotent_replayed).toBe(true);
      expect(reply.structured.amount).toBe(REFUND_CENTS);

      // Read-only check: exactly one new refund on the charge.
      const after = await refundsOnCharge();
      expect(after.length).toBe(before.length + 1);
      expect(after.filter((r) => r.id === refundId)).toHaveLength(1);
      expect(after.filter((r) => r.id === refundId)[0]?.amount).toBe(REFUND_CENTS);

      expect(leaksSecret([reply.raw, client.stderr, proxy.log])).toBe(false);
      results.eg050 = {
        result: "pass",
        operationId,
        refundId,
        postsToStripe: posts.length,
        firstResponseDropped: true,
        originalResponseHadReplayHeader: first?.replayedHeader ?? null,
        replayHeaderObserved: second?.replayedHeader,
        serverReportedReplayed: reply.structured.idempotent_replayed,
        refundsOnChargeBefore: before.length,
        refundsOnChargeAfter: after.length,
        stripeRequestIds: [first?.requestId, second?.requestId],
      };
      eg050Done = true;
    }, 180_000);

    it("EG-052: same key, changed amount: refused locally, then 400 idempotency_error from Stripe surfaced as a mismatch", async () => {
      // Never run this without a completed EG-050: a fresh key would make a real refund.
      expect(eg050Done).toBe(true);
      const before = await refundsOnCharge();
      const postsBefore = proxy.posts().length;

      // (a) Same server and ledger: the guard refuses locally and sends nothing.
      const sameLedger = clients[0] as StdioClient;
      const local = await sameLedger.call("create-refund", {
        charge: chargeId,
        amount: REFUND_CENTS * 2,
        operation_id: operationId,
      });
      expect(local.isError).toBe(true);
      expect(local.structured.code).toBe("idempotency_key_conflict");
      expect(proxy.posts()).toHaveLength(postsBefore);

      // (b) A server with no memory of the key: Stripe itself answers 400 idempotency_error.
      const fresh = await startServer(join(dir, "ledger-b.db"));
      const changed = await fresh.call("create-refund", {
        charge: chargeId,
        amount: REFUND_CENTS * 2,
        operation_id: operationId,
      });
      expect(changed.isError).toBe(true);
      expect(changed.structured.code).toBe("idempotency_key_conflict");
      const posts = proxy.posts();
      expect(posts).toHaveLength(postsBefore + 1);
      const answer = posts.at(-1);
      expect(answer?.status).toBe(400);
      expect(answer?.idempotencyKey).toBe(operationId);
      expect(record(record(answer?.json).error).type).toBe("idempotency_error");

      const after = await refundsOnCharge();
      expect(after.length).toBe(before.length);
      expect(leaksSecret([local.raw, changed.raw, fresh.stderr, proxy.log])).toBe(false);
      results.eg052 = {
        result: "pass",
        operationId,
        localRefusalCode: local.structured.code,
        stripeStatus: answer?.status,
        stripeErrorType: record(record(answer?.json).error).type,
        surfacedCode: changed.structured.code,
        refundsOnChargeUnchanged: after.length === before.length,
        stripeRequestId: answer?.requestId,
      };
    }, 120_000);

    it("Events facts: path, event names and request.idempotency_key (read-only)", async () => {
      expect(eg050Done).toBe(true);
      const facts = await eventsFacts(startedAt, operationId, refundId);
      results.events = facts;
      expect(facts.status).toBe(200);
    }, 120_000);
  },
);
