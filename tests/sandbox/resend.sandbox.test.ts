/**
 * EG-051 and EG-053 against Resend, run end to end through the
 * hardened server's stdio process, sending only to delivered@resend.dev.
 *
 * A local forwarding proxy sits between the server and api.resend.com. For the faulted send it
 * forwards the request, waits for Resend's real answer, then destroys the socket toward the
 * server, so the reply is lost after Resend accepted the email. Runs only with RETRYSAFE_SANDBOX=1.
 *
 * Send budget for this file: two POSTs for EG-051 (the original and the replay), one for EG-053.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nodeArgsFor, StdioClient, tempDir } from "../../packages/sdk/test/support/child.ts";
import {
  budgetUsed,
  callApi,
  type ForwardingProxy,
  leaksSecret,
  record,
  requireBudget,
  SANDBOX_ENABLED,
  sandboxKeys,
  sleep,
  startForwardingProxy,
  writeResults,
} from "./support.ts";

const BIN = fileURLToPath(new URL("../../packages/servers/resend/src/bin.ts", import.meta.url));
const RECIPIENT = "delivered@resend.dev";
const SENDER = "RetrySafe Sandbox <onboarding@resend.dev>";

const results: Record<string, unknown> = { provider: "resend", recipient: RECIPIENT };
let key = "";
let proxy: ForwardingProxy;
let dir = "";
const clients: StdioClient[] = [];
const runId = Math.random().toString(16).slice(2, 10);
const operationId = `sandbox-eg051-${runId}`;
const subject = `RetrySafe sandbox ${runId}`;
const send = {
  from: SENDER,
  to: RECIPIENT,
  subject,
  text: "RetrySafe sandbox test. Safe to ignore.",
};
let eg051Done = false;
let emailId = "";

async function startServer(ledger: string): Promise<StdioClient> {
  const client = new StdioClient(process.execPath, nodeArgsFor(BIN), {
    RESEND_API_KEY: key,
    RESEND_BASE_URL: proxy.url,
    RETRYSAFE_LEDGER: ledger,
    RETRYSAFE_HTTP_TIMEOUT_MS: "20000",
  });
  clients.push(client);
  await client.initialize();
  return client;
}

/** Counts emails in the recent list with this run's subject. Read-only; polls for list lag. */
async function listedWithSubject(
  wanted: number,
): Promise<{ count: number; seconds: number; ids: string[] }> {
  const began = Date.now();
  let ids: string[] = [];
  for (let attempt = 0; attempt < 40; attempt++) {
    const reply = await callApi("resend", key, "GET", "/emails?limit=100");
    expect(reply.status, JSON.stringify(reply.json)).toBe(200);
    const data = record(reply.json).data;
    ids = Array.isArray(data)
      ? (data as Record<string, unknown>[])
          .filter((e) => e.subject === subject)
          .map((e) => String(e.id))
      : [];
    if (ids.length >= wanted) break;
    await sleep(1500);
  }
  return { count: ids.length, seconds: Math.round((Date.now() - began) / 100) / 10, ids };
}

describe.skipIf(!SANDBOX_ENABLED)(
  "Resend: fault-injected sends through the hardened server",
  () => {
    beforeAll(() => {
      requireBudget("resend", 3);
      key = sandboxKeys().resend;
      if (key === "") throw new Error("RESEND_API_KEY is not set in .env.");
      dir = tempDir("retrysafe-sandbox-resend-");
    });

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
      results.resendSendsToday = budgetUsed().resend;
      writeResults("resend", results);
      if (dir !== "") rmSync(dir, { recursive: true, force: true });
    });

    it("EG-051: send, response dropped, replay with the same key recovers the original id", async () => {
      proxy = await startForwardingProxy("resend");
      proxy.dropNextPostResponses(1);
      const client = await startServer(join(dir, "ledger-a.db"));
      const reply = await client.call("send-email", { ...send, operation_id: operationId });
      expect(reply.isError, reply.text).toBe(false);

      const posts = proxy.posts();
      expect(posts).toHaveLength(2);
      const [first, second] = posts;
      expect(first?.dropped).toBe(true);
      expect(first?.status).toBe(200);
      expect(first?.idempotencyKey).toBe(operationId);
      expect(second?.dropped).toBe(false);
      expect(second?.status).toBe(200);
      expect(second?.idempotencyKey).toBe(operationId);

      emailId = String(record(first?.json).id);
      expect(emailId.length).toBeGreaterThan(8);
      expect(record(second?.json).id).toBe(emailId);
      expect(reply.structured.id).toBe(emailId);

      // Read-only checks: the email exists, and the recent list holds exactly one with this subject.
      await sleep(700);
      const one = await callApi("resend", key, "GET", `/emails/${emailId}`);
      expect(one.status, JSON.stringify(one.json)).toBe(200);
      expect(record(one.json).subject).toBe(subject);
      await sleep(700);
      const listed = await listedWithSubject(1);
      // Wait a little longer so a late duplicate would also show.
      await sleep(3000);
      const settled = await listedWithSubject(1);
      expect(settled.ids).toEqual([emailId]);

      expect(leaksSecret([reply.raw, client.stderr, proxy.log])).toBe(false);
      results.eg051 = {
        result: "pass",
        operationId,
        emailId,
        postsToResend: posts.length,
        firstResponseDropped: true,
        replayStatus: second?.status,
        replayHeaderObserved: second?.replayedHeader ?? null,
        getEmailStatus: one.status,
        getEmailLastEvent: record(one.json).last_event ?? null,
        listLagSeconds: listed.seconds,
        listCountWithSubject: settled.count,
        resendRequestIds: [first?.requestId, second?.requestId],
      };
      eg051Done = true;
    }, 240_000);

    it("EG-051b: the retrysafe_operation tag set on the send is visible when the email is read back", async (ctx) => {
      // Read-only: one GET, no send. Needs the email from EG-051.
      if (emailId === "") ctx.skip("EG-051 did not produce an email, so there is nothing to read");
      const one = await callApi("resend", key, "GET", `/emails/${emailId}`);
      expect(one.status, JSON.stringify(one.json)).toBe(200);
      const body = record(one.json);
      // The tag is sent as { name, value }. Retrieve could show a list of those, or an object.
      const tags: unknown = body.tags;
      if (tags === undefined || tags === null) {
        results.eg051bTag = {
          result: "skipped",
          reason: "GET /emails/{id} returned no tags field",
        };
        ctx.skip(
          "Resend's GET /emails/{id} returned no tags field, so whether the retrysafe_operation tag is visible on read-back is not established by this run. Not a failure: the hardened server does not rely on it.",
        );
      }
      const shown = Array.isArray(tags)
        ? (tags as Record<string, unknown>[]).find((t) => t.name === "retrysafe_operation")?.value
        : record(tags).retrysafe_operation;
      results.eg051bTag = { result: "pass", seen: shown ?? null };
      expect(shown).toBe(operationId);
    }, 60_000);

    it("EG-053: same key, changed payload: Resend answers 409 invalid_idempotent_request, surfaced as a mismatch", async () => {
      // Never run this without a completed EG-051: a fresh key would send a real email.
      expect(eg051Done).toBe(true);
      const postsBefore = proxy.posts().length;
      const fresh = await startServer(join(dir, "ledger-b.db"));
      const changed = await fresh.call("send-email", {
        ...send,
        text: "A different body under the same key.",
        operation_id: operationId,
      });
      expect(changed.isError).toBe(true);
      expect(changed.structured.code).toBe("idempotency_key_conflict");
      const posts = proxy.posts();
      expect(posts).toHaveLength(postsBefore + 1);
      const answer = posts.at(-1);
      expect(answer?.status).toBe(409);
      expect(answer?.idempotencyKey).toBe(operationId);
      expect(record(answer?.json).name).toBe("invalid_idempotent_request");

      await sleep(3000);
      const listed = await listedWithSubject(1);
      expect(listed.ids).toEqual([emailId]);
      expect(leaksSecret([changed.raw, fresh.stderr, proxy.log])).toBe(false);
      results.eg053 = {
        result: "pass",
        operationId,
        resendStatus: answer?.status,
        resendErrorName: record(answer?.json).name,
        surfacedCode: changed.structured.code,
        emailsWithSubjectAfter: listed.count,
        resendRequestId: answer?.requestId,
      };
    }, 120_000);
  },
);
