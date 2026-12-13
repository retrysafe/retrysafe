import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { nodeArgsFor, StdioClient, tempDir } from "../../../sdk/test/support/child.js";
import { createResendServer } from "../src/index.js";
import { DAY_MS } from "./fake-resend.js";
import { EMAIL, type ResendHarness, resendHarness } from "./harness.js";

function repeatMarker(reply: { raw: Record<string, unknown> }): unknown {
  const result = reply.raw.result as { _meta?: Record<string, unknown> } | undefined;
  return result?._meta?.["com.retrysafe/repeat"];
}

const BIN = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
const SLOW = 60_000;
const PROFILES = fileURLToPath(new URL("../../../../profiles", import.meta.url));

let harness: ResendHarness | undefined;
async function setup(): Promise<ResendHarness> {
  harness = await resendHarness();
  return harness;
}
afterEach(async () => {
  await harness?.stop();
  harness = undefined;
});

describe("hardened Resend server: tools", () => {
  it(
    "offers send-email, list-emails and get-email, and never claims a send is idempotent",
    async () => {
      const h = await setup();
      const client = await h.start();
      const reply = await client.request("tools/list");
      const tools = (reply.result as { tools: Record<string, unknown>[] }).tools;
      expect(tools.map((t) => t.name)).toEqual(["send-email", "list-emails", "get-email"]);
      const send = tools[0] as {
        annotations: Record<string, boolean>;
        inputSchema: { required: string[] };
      };
      expect(send.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false });
      expect(send.inputSchema.required).toEqual(["from", "to", "subject"]);
      expect((tools[1] as { annotations: Record<string, boolean> }).annotations.readOnlyHint).toBe(
        true,
      );
    },
    SLOW,
  );
});

describe("hardened Resend server: sending", () => {
  it(
    "success returns the email id from the response, with the operation id as the Idempotency-Key",
    async () => {
      const h = await setup();
      const client = await h.start();
      const reply = await client.call("send-email", { ...EMAIL, operation_id: "op-success" });
      expect(reply.isError).toBe(false);
      const sent = h.fake.provider.effects({ operation: "send-email" });
      expect(sent).toHaveLength(1);
      expect(reply.structured).toMatchObject({ id: sent[0]?.id, operation_id: "op-success" });
      expect(reply.structured.retrysafe).toBeUndefined();
      // R4-8 a proper sentence, not "The email done".
      expect(reply.text).toBe(`The email was sent (id ${sent[0]?.id}). Operation ID: op-success.`);
      const request = h.fake.sends[0];
      expect(request?.headers["idempotency-key"]).toBe("op-success");
      expect(request?.headers["content-type"]).toBe("application/json");
      expect(JSON.parse(request?.body ?? "{}")).toEqual({
        ...EMAIL,
        tags: [{ name: "retrysafe_operation", value: "op-success" }],
      });
      // The ledger recorded the id as the receipt: asking again is answered without sending.
      const again = await client.call("send-email", { ...EMAIL, operation_id: "op-success" });
      expect(again.isError).toBe(false);
      expect(again.structured).toMatchObject({ id: sent[0]?.id });
      expect(again.structured.retrysafe).toBeUndefined();
      expect(repeatMarker(again)).toMatchObject({ deduplicated: true });
      expect(h.fake.sends).toHaveLength(1);
      // The API key is never echoed or logged.
      expect(JSON.stringify([reply.raw, again.raw, client.stderr])).not.toContain(h.fake.apiKey);
    },
    SLOW,
  );

  it(
    "reads the operation id from _meta when the argument is absent",
    async () => {
      const h = await setup();
      const client = await h.start();
      const reply = await client.call("send-email", { ...EMAIL }, { idempotencyKey: "from-meta" });
      expect(reply.structured.operation_id).toBe("from-meta");
      expect(h.fake.sends[0]?.headers["idempotency-key"]).toBe("from-meta");
    },
    SLOW,
  );

  it(
    "makes an operation id when none is given and returns it, so the caller can retry with it",
    async () => {
      const h = await setup();
      h.fake.faults.push(
        { kind: "drop-response", commit: true },
        { kind: "drop-response", commit: true },
      );
      h.fake.listMode = "lag";
      const client = await h.start();
      const first = await client.call("send-email", { ...EMAIL });
      expect(first.isError).toBe(true);
      expect(first.structured.code).toBe("retrysafe.uncertain");
      const minted = String(first.structured.operation_id);
      expect(minted).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      const retry = await client.call("send-email", { ...EMAIL, operation_id: minted });
      expect(retry.isError).toBe(false);
      expect(h.fake.emailCount).toBe(1);
      expect(retry.structured.id).toBe(h.fake.provider.effects()[0]?.id);
    },
    SLOW,
  );

  it(
    "a reply lost once is recovered in the same call by replaying the same key: one email, original id",
    async () => {
      const h = await setup();
      h.fake.faults.push({ kind: "drop-response", commit: true });
      const client = await h.start();
      const reply = await client.call("send-email", { ...EMAIL, operation_id: "op-lost-once" });
      expect(reply.isError).toBe(false);
      expect(h.fake.emailCount).toBe(1);
      expect(reply.structured.id).toBe(h.fake.provider.effects()[0]?.id);
      expect(h.fake.sends.map((r) => r.headers["idempotency-key"])).toEqual([
        "op-lost-once",
        "op-lost-once",
      ]);
    },
    SLOW,
  );

  it(
    "a reply lost, then lost again: the call is uncertain, and a retry with the same operation id recovers the original id",
    async () => {
      const h = await setup();
      h.fake.faults.push(
        { kind: "drop-response", commit: true },
        { kind: "drop-response", commit: true },
      );
      h.fake.listMode = "lag"; // the list does not show the email yet, so only replay can find it
      const client = await h.start();
      const first = await client.call("send-email", { ...EMAIL, operation_id: "op-lost" });
      expect(first.isError).toBe(true);
      expect(first.structured).toMatchObject({
        code: "retrysafe.uncertain",
        operation_id: "op-lost",
      });
      expect(first.structured.next_actions).toEqual(expect.any(Array));
      expect(first.text).toContain("may or may not have happened");
      // The refusal names the exact command that records what the person found.
      expect(first.text).toContain("retrysafe ops resolve op-lost --confirmed --note");
      expect(first.text).toContain("retrysafe ops resolve op-lost --not-executed --note");
      expect(first.text).toContain("with a new operation ID");
      expect(h.fake.emailCount).toBe(1);

      const retry = await client.call("send-email", { ...EMAIL, operation_id: "op-lost" });
      expect(retry.isError).toBe(false);
      expect(h.fake.emailCount).toBe(1);
      expect(retry.structured.id).toBe(h.fake.provider.effects()[0]?.id);
      expect(retry.structured.retrysafe).toBeUndefined();
      expect(repeatMarker(retry)).toMatchObject({ deduplicated: true });
      // Every request the server made carried the one key.
      expect(new Set(h.fake.sends.map((r) => r.headers["idempotency-key"]))).toEqual(
        new Set(["op-lost"]),
      );
    },
    SLOW,
  );

  it(
    "when the replay is lost too, the call stays uncertain and the recent list is never read",
    async () => {
      const h = await setup();
      h.fake.faults.push(
        { kind: "drop-response", commit: true },
        { kind: "drop-response", commit: true },
      );
      const client = await h.start();
      const reply = await client.call("send-email", { ...EMAIL, operation_id: "op-inline-scan" });
      expect(reply.isError).toBe(true);
      expect(reply.structured.code).toBe("retrysafe.uncertain");
      expect(h.fake.emailCount).toBe(1);
      expect(h.fake.requests.some((r) => r.method === "GET" && r.path === "/emails")).toBe(false);
    },
    SLOW,
  );

  it(
    "a timeout after the send is ambiguous and recovered by replay",
    async () => {
      const h = await setup();
      h.fake.faults.push({ kind: "hang", commit: true });
      // The fake never answers the first request, so it times out whatever the timeout is. The
      // same timeout also covers the replay that follows, which must answer in time even when the
      // full suite loads the machine: 400 ms was too short under load, so the margin is wide.
      const client = await h.start({ timeoutMs: 3000 });
      const reply = await client.call("send-email", { ...EMAIL, operation_id: "op-timeout" });
      expect(reply.isError).toBe(false);
      expect(h.fake.emailCount).toBe(1);
      expect(reply.structured.id).toBe(h.fake.provider.effects()[0]?.id);
    },
    SLOW,
  );

  it(
    "the same operation id with a changed email is refused locally as a mismatch and sends nothing",
    async () => {
      const h = await setup();
      const client = await h.start();
      await client.call("send-email", { ...EMAIL, operation_id: "op-mismatch" });
      const sendsBefore = h.fake.sends.length;
      const changed = await client.call("send-email", {
        ...EMAIL,
        subject: "A different subject",
        operation_id: "op-mismatch",
      });
      expect(changed.isError).toBe(true);
      expect(changed.structured).toMatchObject({
        code: "idempotency_key_conflict",
        operation_id: "op-mismatch",
      });
      expect(h.fake.sends).toHaveLength(sendsBefore);
      expect(h.fake.emailCount).toBe(1);
    },
    SLOW,
  );

  it(
    "Resend's own 409 invalid_idempotent_request surfaces as a mismatch (a server with no memory of the key)",
    async () => {
      const h = await setup();
      const first = await h.start();
      await first.call("send-email", { ...EMAIL, operation_id: "op-provider-mismatch" });
      // A second server with a brand-new ledger knows nothing about the key; Resend does.
      const second = await h.start({ ledger: join(h.dir, "other-ledger.db") });
      const changed = await second.call("send-email", {
        ...EMAIL,
        subject: "Changed",
        operation_id: "op-provider-mismatch",
      });
      expect(changed.isError).toBe(true);
      expect(changed.structured.code).toBe("idempotency_key_conflict");
      expect(h.fake.emailCount).toBe(1);
      expect(h.fake.sends.at(-1)?.headers["idempotency-key"]).toBe("op-provider-mismatch");
      // R4-8 the request reached Resend and Resend refused it: the words must not say it was not sent.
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
      h.fake.faults.push(
        { kind: "drop-response", commit: true },
        { kind: "drop-response", commit: true },
      );
      h.fake.listMode = "lag";
      const client = await h.start();
      const first = await client.call("send-email", { ...EMAIL, operation_id: "op-expired" });
      expect(first.structured.code).toBe("retrysafe.uncertain");
      const sendsBefore = h.fake.sends.length;

      h.clock.advance(DAY_MS + 3_600_000);
      const retry = await client.call("send-email", { ...EMAIL, operation_id: "op-expired" });
      expect(retry.isError).toBe(true);
      expect(retry.structured.code).toBe("retrysafe.uncertain");
      expect(h.fake.emailCount).toBe(1);
      expect(h.fake.sends).toHaveLength(sendsBefore);
      // R4-9 nothing can check any more, so the reply must not promise that RetrySafe will.
      const actions = (retry.structured.next_actions as string[]).join("\n");
      expect(actions).not.toContain("will check");
      expect(actions).toContain("A person should check with the provider");
      expect(actions).toContain("ops resolve for operation op-expired");
      expect(retry.text).toContain("retrysafe ops resolve op-expired --confirmed --note");
      // Inside the key's life it was different: the first reply promised another check.
      expect((first.structured.next_actions as string[]).join("\n")).toContain(
        "RetrySafe will check with the provider again",
      );
    },
    SLOW,
  );

  it(
    "after the key expired, an email in the recent list is not taken as proof: the send stays uncertain",
    async () => {
      const h = await setup();
      h.fake.faults.push(
        { kind: "drop-response", commit: true },
        { kind: "drop-response", commit: true },
      );
      h.fake.listMode = "lag";
      const client = await h.start();
      const first = await client.call("send-email", { ...EMAIL, operation_id: "op-scan" });
      expect(first.structured.code).toBe("retrysafe.uncertain");
      h.fake.listMode = "ok";
      const sendsBefore = h.fake.sends.length;

      h.clock.advance(DAY_MS + 3_600_000);
      const retry = await client.call("send-email", { ...EMAIL, operation_id: "op-scan" });
      expect(retry.isError).toBe(true);
      expect(retry.structured.code).toBe("retrysafe.uncertain");
      expect(h.fake.emailCount).toBe(1);
      // No replay, no new send, and no list read.
      expect(h.fake.sends).toHaveLength(sendsBefore);
      expect(h.fake.requests.some((r) => r.method === "GET" && r.path === "/emails")).toBe(false);
    },
    SLOW,
  );

  it(
    "a deliberate second email with the same content stays uncertain after a lost reply, never matched to the first",
    async () => {
      const h = await setup();
      const client = await h.start();
      // Operation A sends the same message normally.
      const a = await client.call("send-email", { ...EMAIL, operation_id: "op-a" });
      expect(a.isError).toBe(false);
      // Operation B is a deliberate second email with the same content; its reply is lost twice.
      h.fake.faults.push(
        { kind: "drop-response", commit: true },
        { kind: "drop-response", commit: true },
      );
      const b = await client.call("send-email", { ...EMAIL, operation_id: "op-b" });
      expect(b.structured.code).toBe("retrysafe.uncertain");
      expect(h.fake.emailCount).toBe(2);
      h.clock.advance(DAY_MS + 3_600_000);
      const retry = await client.call("send-email", { ...EMAIL, operation_id: "op-b" });
      expect(retry.isError).toBe(true);
      expect(retry.structured.code).toBe("retrysafe.uncertain");
      expect(h.fake.emailCount).toBe(2);
    },
    SLOW,
  );

  it("RS-1 reviewer reproduction: the send never reaches Resend, another system's email has the same to and subject, and the result is uncertain, never confirmed", async () => {
    const dir = tempDir("retrysafe-resend-false-match-");
    let posts = 0;
    let lists = 0;
    const other = {
      id: "em_other_system",
      from: "billing@other.example",
      to: ["pat@example.com"],
      subject: "Your invoice",
      created_at: new Date().toISOString(),
    };
    const fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (init?.method === "POST") {
        posts++;
        throw new Error("ECONNRESET network down");
      }
      lists++;
      return new Response(JSON.stringify({ object: "list", has_more: false, data: [other] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const running = createResendServer({
      apiKey: "re_probe",
      ledgerPath: join(dir, "ledger.db"),
      fetch,
      profilesDir: PROFILES,
    });
    try {
      const reply = (await running.server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "send-email",
          arguments: {
            from: "me@example.com",
            to: "pat@example.com",
            subject: "Your invoice",
            text: "Body B, never sent",
            operation_id: "op-b",
          },
          _meta: {},
        },
      })) as { result: { isError?: boolean; structuredContent?: Record<string, unknown> } };
      expect(posts).toBeGreaterThan(0);
      expect(reply.result.isError).toBe(true);
      expect(reply.result.structuredContent?.code).toBe("retrysafe.uncertain");
      expect(reply.result.structuredContent?.id).toBeUndefined();
      const record = running.ledger.get("op-b");
      expect(record?.receipt ?? null).toBeNull();
      expect(record?.state).not.toBe("CONFIRMED");
      expect(record?.outcome ?? null).not.toBe("confirmed");
      expect(lists).toBe(0);
    } finally {
      running.close();
    }
  });

  it(
    "every send carries its operation ID as the retrysafe_operation tag, visible when the email is read back",
    async () => {
      const h = await setup();
      const client = await h.start();
      const reply = await client.call("send-email", { ...EMAIL, operation_id: "op-tagged" });
      expect(reply.isError).toBe(false);
      const body = JSON.parse(h.fake.sends[0]?.body ?? "{}") as { tags?: unknown };
      expect(body.tags).toEqual([{ name: "retrysafe_operation", value: "op-tagged" }]);
      const read = await client.call("get-email", { id: String(reply.structured.id) });
      expect(read.structured.tags).toEqual([{ name: "retrysafe_operation", value: "op-tagged" }]);
      // An operation ID outside Resend's tag rules is sent without a tag, so Resend never refuses it.
      const odd = await client.call("send-email", { ...EMAIL, operation_id: "order.42" });
      expect(odd.isError).toBe(false);
      const oddBody = JSON.parse(h.fake.sends[1]?.body ?? "{}") as { tags?: unknown };
      expect(oddBody.tags).toBeUndefined();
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
      h.fake.listMode = "lag";
      const client = await h.start();
      const reply = await client.call("send-email", { ...EMAIL, operation_id: "op-500" });
      expect(reply.isError).toBe(true);
      expect(reply.structured.code).toBe("retrysafe.uncertain");
      expect(h.fake.emailCount).toBe(0);
      expect(h.fake.sends.map((r) => r.headers["idempotency-key"])).toEqual(["op-500", "op-500"]);
      // Asking again with the same id checks first and then goes through exactly once.
      const retry = await client.call("send-email", { ...EMAIL, operation_id: "op-500" });
      expect(retry.isError).toBe(false);
      expect(h.fake.emailCount).toBe(1);
    },
    SLOW,
  );

  it(
    "a 500 that happened after the email was sent still ends with exactly one email",
    async () => {
      const h = await setup();
      h.fake.faults.push(
        { kind: "status", status: 500, commit: true },
        { kind: "status", status: 500, commit: true },
      );
      h.fake.listMode = "lag";
      const client = await h.start();
      const reply = await client.call("send-email", { ...EMAIL, operation_id: "op-500-after" });
      expect(reply.structured.code).toBe("retrysafe.uncertain");
      const retry = await client.call("send-email", { ...EMAIL, operation_id: "op-500-after" });
      expect(retry.isError).toBe(false);
      expect(h.fake.emailCount).toBe(1);
      expect(retry.structured.id).toBe(h.fake.provider.effects()[0]?.id);
    },
    SLOW,
  );

  it(
    "a 429 is a safe failure, and the same operation id can then go through",
    async () => {
      const h = await setup();
      h.fake.faults.push({ kind: "status", status: 429, commit: false });
      const client = await h.start();
      const refused = await client.call("send-email", { ...EMAIL, operation_id: "op-429" });
      expect(refused.isError).toBe(true);
      expect(refused.structured.code).toBe("retrysafe.failed_safe");
      expect(h.fake.emailCount).toBe(0);
      const retry = await client.call("send-email", { ...EMAIL, operation_id: "op-429" });
      expect(retry.isError).toBe(false);
      expect(h.fake.emailCount).toBe(1);
    },
    SLOW,
  );

  it(
    "nothing leaves the machine when Resend cannot be reached: a safe failure",
    async () => {
      const h = await setup();
      const deadUrl = h.fake.url;
      await h.fake.close();
      const client = await h.start({ baseUrl: deadUrl });
      const reply = await client.call("send-email", { ...EMAIL, operation_id: "op-refused" });
      expect(reply.isError).toBe(true);
      expect(reply.structured.code).toBe("retrysafe.failed_safe");
      expect(reply.text).toContain("did not leave this machine");
    },
    SLOW,
  );

  it(
    "a crash right after sending: the restarted server marks it uncertain and a retry recovers the original",
    async () => {
      const h = await setup();
      h.fake.faults.push({ kind: "hang", commit: true });
      const client = await h.start({ timeoutMs: 20_000 });
      const pending = client.call("send-email", { ...EMAIL, operation_id: "op-crash" });
      pending.catch(() => {});
      for (let i = 0; i < 100 && h.fake.sends.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(h.fake.emailCount).toBe(1);
      client.kill();
      await client.exited;

      const restarted = await h.start();
      const retry = await restarted.call("send-email", { ...EMAIL, operation_id: "op-crash" });
      expect(retry.isError).toBe(false);
      expect(h.fake.emailCount).toBe(1);
      expect(retry.structured.id).toBe(h.fake.provider.effects()[0]?.id);
      expect(restarted.stderr.join("")).toContain("in flight");
    },
    SLOW,
  );

  it(
    "asks for a body and checks arguments before anything is sent",
    async () => {
      const h = await setup();
      const client = await h.start();
      const noBody = await client.call("send-email", {
        from: EMAIL.from,
        to: EMAIL.to,
        subject: EMAIL.subject,
      });
      expect(noBody.isError).toBe(true);
      expect(noBody.structured.code).toBe("invalid_arguments");
      const badTo = await client.call("send-email", { ...EMAIL, to: [] });
      expect(badTo.structured.rpcError).toMatchObject({ code: -32602 });
      expect(h.fake.sends).toHaveLength(0);
    },
    SLOW,
  );
});

describe("hardened Resend server: reading", () => {
  it(
    "get-email and list-emails read back what was sent",
    async () => {
      const h = await setup();
      const client = await h.start();
      const sent = await client.call("send-email", { ...EMAIL, operation_id: "op-read" });
      const id = String(sent.structured.id);
      const one = await client.call("get-email", { id });
      expect(one.isError).toBe(false);
      expect(one.structured).toMatchObject({ id, subject: EMAIL.subject, to: [EMAIL.to] });
      const list = await client.call("list-emails", { limit: 10 });
      expect((list.structured.data as { id: string }[]).map((e) => e.id)).toEqual([id]);
      const missing = await client.call("get-email", { id: "nope" });
      expect(missing.isError).toBe(true);
    },
    SLOW,
  );
});

describe("hardened Resend server: start-up", () => {
  it("a second server on the same ledger is refused before it opens the ledger", () => {
    const dir = tempDir("retrysafe-resend-lock-");
    const ledgerPath = join(dir, "ledger.db");
    const first = createResendServer({ apiKey: "re_test_x", ledgerPath });
    expect(() => createResendServer({ apiKey: "re_test_x", ledgerPath })).toThrow(
      /in use by process .*set RETRYSAFE_LEDGER to a different file/,
    );
    first.close();
    createResendServer({ apiKey: "re_test_x", ledgerPath }).close();
  });

  it("refuses to start without an API key and says what to do", async () => {
    const dir = tempDir("retrysafe-resend-start-");
    const client = new StdioClient(process.execPath, nodeArgsFor(BIN), {
      RESEND_API_KEY: "",
      RETRYSAFE_LEDGER: join(dir, "ledger.db"),
    });
    expect(await client.exited).toBe(1);
    expect(client.stderr.join("")).toContain("RESEND_API_KEY is not set");
    expect(existsSync(join(dir, "ledger.db"))).toBe(false);
  });
});
