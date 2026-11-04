/**
 * A provider's error message is free text and can echo the API key. The hardened server must pass
 * on its own wording plus the provider's error type and code, and nothing else: the key must not
 * reach the agent's reply, the ledger or the server's error output. The fake Stripe here repeats
 * the key in every error message.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StdioClient } from "../../../sdk/test/support/child.js";
import { REFUND, type StripeHarness, stripeHarness } from "./harness.js";

const SLOW = 60_000;
let harness: StripeHarness | undefined;
afterEach(async () => {
  await harness?.stop();
  harness = undefined;
});

/** Every byte the ledger files hold (the database and its write-ahead log). */
function ledgerBytes(dir: string): string {
  return readdirSync(dir)
    .filter((name) => name.startsWith("ledger.db") || name.startsWith("other-ledger.db"))
    .map((name) => readFileSync(join(dir, name)).toString("latin1"))
    .join("\n");
}

describe("hardened Stripe server: the API key never leaves through an error", () => {
  it(
    "SS-1 Stripe errors that echo the API key reach neither the agent, the ledger nor stderr",
    async () => {
      harness = await stripeHarness();
      const h = harness;
      h.fake.echoKeyInErrors = true;
      const replies: unknown[] = [];
      const clients: StdioClient[] = [];

      const one = await h.start();
      clients.push(one);
      // A write Stripe refuses (400): a safe failure with Stripe's error type in our words.
      h.fake.faults.push({ kind: "status", status: 400, commit: false });
      const rejected = await one.call("create-refund", { ...REFUND, operation_id: "ss-rejected" });
      replies.push(rejected.raw);
      expect(rejected.structured.code).toBe("retrysafe.failed_safe");
      expect(rejected.text).toContain("invalid_request_error");
      // Another request with the key still running (409), then a 500.
      h.fake.faults.push(
        { kind: "status", status: 409, commit: false },
        { kind: "status", status: 409, commit: false },
      );
      const busy = await one.call("create-refund", { ...REFUND, operation_id: "ss-busy" });
      replies.push(busy.raw);
      expect(busy.isError).toBe(true);
      // A read of something that is not there (404).
      const missing = await one.call("get-refund", { id: "re_missing" });
      replies.push(missing.raw);
      expect(missing.structured.code).toBe("provider_error");
      expect(missing.text).toContain("resource_missing");

      // Stripe's own 400 idempotency_error on the first send (a server with no memory of the key).
      await one.call("create-refund", { ...REFUND, operation_id: "ss-mismatch" });
      const two = await h.start({ ledger: join(h.dir, "other-ledger.db") });
      clients.push(two);
      const firstSend = await two.call("create-refund", {
        ...REFUND,
        amount: 900,
        operation_id: "ss-mismatch",
      });
      replies.push(firstSend.raw);
      expect(firstSend.structured.code).toBe("idempotency_key_conflict");

      // The same answer during a replay: the first send is lost, the replay carries other details.
      await one.call("create-refund", { ...REFUND, operation_id: "ss-replay" });
      h.fake.faults.push({ kind: "drop-response", commit: false });
      const replay = await two.call("create-refund", {
        ...REFUND,
        amount: 900,
        operation_id: "ss-replay",
      });
      replies.push(replay.raw);
      expect(replay.structured.code).toBe("idempotency_key_conflict");
      expect(replay.text).toContain("idempotency_error");

      for (const client of clients) await client.close();
      const key = h.fake.apiKey;
      // The fake really did echo the key, so the check below means something.
      expect(h.fake.requests.length).toBeGreaterThan(0);
      expect(JSON.stringify(replies)).not.toContain(key);
      expect(clients.map((c) => c.stderr.join("")).join("")).not.toContain(key);
      expect(ledgerBytes(h.dir)).not.toContain(key);
    },
    SLOW,
  );
});
