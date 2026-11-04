/**
 * A provider's error message is free text and can echo the API key. The hardened server must pass
 * on its own wording plus the provider's error name, and nothing else: the key must not reach the
 * agent's reply, the ledger or the server's error output. The fake Resend here repeats the key in
 * every error message.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StdioClient } from "../../../sdk/test/support/child.js";
import { EMAIL, type ResendHarness, resendHarness } from "./harness.js";

const SLOW = 60_000;
let harness: ResendHarness | undefined;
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

describe("hardened Resend server: the API key never leaves through an error", () => {
  it(
    "SS-2 Resend errors that echo the API key reach neither the agent, the ledger nor stderr",
    async () => {
      harness = await resendHarness();
      const h = harness;
      h.fake.echoKeyInErrors = true;
      const replies: unknown[] = [];
      const clients: StdioClient[] = [];

      const one = await h.start();
      clients.push(one);
      // A send Resend refuses (422): a safe failure with Resend's error name in our words.
      h.fake.faults.push({ kind: "status", status: 422, commit: false });
      const failed = await one.call("send-email", { ...EMAIL, operation_id: "ss-422" });
      replies.push(failed.raw);
      expect(failed.structured.code).toBe("retrysafe.failed_safe");
      expect(failed.text).toContain("application_error");
      // A read of something that is not there (404).
      const missing = await one.call("get-email", { id: "missing" });
      replies.push(missing.raw);
      expect(missing.structured.code).toBe("provider_error");
      expect(missing.text).toContain("not_found");

      // Resend's own 409 invalid_idempotent_request on the first send.
      await one.call("send-email", { ...EMAIL, operation_id: "ss-mismatch" });
      const two = await h.start({ ledger: join(h.dir, "other-ledger.db") });
      clients.push(two);
      const firstSend = await two.call("send-email", {
        ...EMAIL,
        subject: "Different",
        operation_id: "ss-mismatch",
      });
      replies.push(firstSend.raw);
      expect(firstSend.structured.code).toBe("idempotency_key_conflict");

      // The same answer during a replay: the first send is lost, the replay carries other details.
      await one.call("send-email", { ...EMAIL, operation_id: "ss-replay" });
      h.fake.faults.push({ kind: "drop-response", commit: false });
      const replay = await two.call("send-email", {
        ...EMAIL,
        subject: "Different",
        operation_id: "ss-replay",
      });
      replies.push(replay.raw);
      expect(replay.isError).toBe(true);

      for (const client of clients) await client.close();
      const key = h.fake.apiKey;
      expect(h.fake.requests.length).toBeGreaterThan(0);
      expect(JSON.stringify(replies)).not.toContain(key);
      expect(clients.map((c) => c.stderr.join("")).join("")).not.toContain(key);
      expect(ledgerBytes(h.dir)).not.toContain(key);
    },
    SLOW,
  );
});
