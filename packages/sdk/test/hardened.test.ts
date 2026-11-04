import {
  REPEAT_OF_EARLIER_CALL_TEXT,
  REPEAT_OF_SAME_ID_TEXT,
  RetrySafeError,
} from "@retrysafe/core";
import { describe, expect, it } from "vitest";
import {
  createMcpServer,
  errorToToolResult,
  guardResultToToolResult,
  intentArguments,
  loadHardenedProfile,
  OPERATION_ID_ARGUMENT,
  type ToolCallContext,
} from "../src/index.js";

describe("hardened profile loading", () => {
  it("reads the Resend profile: header key under our control, 24 hour lifetime", () => {
    const loaded = loadHardenedProfile("resend", "emails.send", { toolName: "send-email" });
    expect(loaded.keyTtlMs).toBe(24 * 3_600_000);
    expect(loaded.classification).toMatchObject({
      mutating: true,
      policy: "reuse_key",
      carrier: "http_header",
      source: "profile",
    });
  });

  it("reads both Stripe profiles", () => {
    const refund = loadHardenedProfile("stripe", "refunds.create", { toolName: "create-refund" });
    const intent = loadHardenedProfile("stripe", "payment_intents.create", {
      toolName: "create-payment-intent",
    });
    expect(refund.classification.effectClass).toBe("irreversible");
    expect(intent.classification.effectClass).toBe("additive");
    expect(refund.keyTtlMs).toBe(86_400_000);
    expect(intent.classification.policy).toBe("reuse_key");
  });
});

describe("operation id", () => {
  // The server reads the ID with core's one reader, before the argument check, and refuses with
  // core's words. The handler only ever sees a valid ID or none.
  function server() {
    const seen: Array<string | undefined> = [];
    const mcp = createMcpServer({
      name: "t",
      version: "0",
      ledgerRef: { serverId: "t", ledgerPath: "/tmp/t/server.db" },
      tools: [
        {
          name: "act",
          description: "acts",
          inputSchema: {
            type: "object",
            properties: { operation_id: { type: "string" }, n: { type: "integer" } },
          },
          operationIdArgument: OPERATION_ID_ARGUMENT,
          async handler(_args, context: ToolCallContext) {
            seen.push(context.operationId);
            return { content: [{ type: "text", text: "ok" }] };
          },
        },
      ],
    });
    const call = async (args: Record<string, unknown>, meta: Record<string, unknown> = {}) =>
      (await mcp.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "act", arguments: args, _meta: meta },
      })) as { error?: { code: number; message: string; data?: Record<string, unknown> } };
    return { seen, call };
  }

  it("hands the handler the one ID given, in whichever place, or none", async () => {
    const { seen, call } = server();
    await call({ operation_id: "ARG" });
    await call({}, { "com.retrysafe/operation": { id: "META", attempt: 1 } });
    await call({}, { idempotencyKey: "KEY" });
    await call({ operation_id: "SAME" }, { idempotencyKey: "SAME" });
    await call({});
    expect(seen).toEqual(["ARG", "META", "KEY", "SAME", undefined]);
  });

  it("refuses a non-text ID, two different IDs, or a badly formed one, before the handler, with core's words", async () => {
    const { seen, call } = server();
    for (const [args, meta, reason] of [
      [{ operation_id: 7 }, {}, "not_text"],
      [{}, { idempotencyKey: 7 }, "not_text"],
      [{ operation_id: "K" }, { idempotencyKey: "J" }, "different_ids"],
      [{}, { "com.retrysafe/operation": { id: "L" }, idempotencyKey: "J" }, "different_ids"],
      [{ operation_id: "has space" }, {}, "bad_format"],
      [{ operation_id: "x".repeat(256) }, {}, "bad_format"],
    ] as const) {
      const reply = await call({ ...args }, { ...meta });
      expect(reply.error?.code).toBe(-32602);
      expect(reply.error?.data).toMatchObject({
        code: "idempotency_key_conflict",
        reason,
        operation_id: null,
      });
      expect(reply.error?.message).toContain(
        "Send the operation ID that was used before for this action, as text, in every place",
      );
      expect(reply.error?.message).toContain("retrysafe ops list --ledger /tmp/t/server.db");
      expect(reply.error?.message).not.toContain("must be a string");
    }
    expect(seen).toEqual([]);
  });

  it("leaves the id out of the arguments the ledger hashes", () => {
    expect(intentArguments({ operation_id: "a", amount: 5, note: undefined })).toEqual({
      amount: 5,
    });
  });
});

describe("guard results as tool results", () => {
  const receipt = { field: "id", value: "obj_1", observedAt: "2026-01-01T00:00:00.000Z" };

  it("a fresh success carries the id and the operation id", () => {
    const result = guardResultToToolResult(
      {
        status: "confirmed",
        operationId: "OP",
        receipt,
        deduplicated: false,
        result: { object: { id: "obj_1", amount: 5 }, idempotent_replayed: false },
      },
      "The thing",
    );
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      id: "obj_1",
      amount: 5,
      operation_id: "OP",
      idempotent_replayed: false,
    });
    expect(result.structuredContent?.retrysafe).toBeUndefined();
  });

  it("an already-done operation says so and still returns the id", () => {
    const result = guardResultToToolResult(
      { status: "confirmed", operationId: "OP", receipt, deduplicated: true },
      "The thing",
    );
    expect(result.structuredContent).toMatchObject({ id: "obj_1" });
    // The marker is in _meta; structured content gets no extra key.
    expect(result.structuredContent?.retrysafe).toBeUndefined();
    expect(result._meta?.["com.retrysafe/repeat"]).toMatchObject({
      operation_id: "OP",
      repeat_of_earlier_call: true,
      deduplicated: true,
    });
    // A repeat is never silent: the first line says so in plain words.
    expect(result.content[0]?.text).toBe(REPEAT_OF_SAME_ID_TEXT);
    expect(result.content[1]?.text).toContain("already done");
    const noId = guardResultToToolResult(
      { status: "confirmed", operationId: "OP", receipt, deduplicated: true },
      "The thing",
      false,
    );
    expect(noId.content[0]?.text).toBe(REPEAT_OF_EARLIER_CALL_TEXT);
  });

  it("uncertain is a structured error with plain next actions", () => {
    const result = guardResultToToolResult(
      {
        status: "uncertain",
        operationId: "OP",
        code: "retrysafe.uncertain",
        nextActions: ["Do not retry blindly."],
        message: "Blocked. Run retrysafe ops resolve OP.",
      },
      "The thing",
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      code: "retrysafe.uncertain",
      operation_id: "OP",
      next_actions: ["Do not retry blindly."],
    });
    // The text is the one refusal message; the details stay in the structured next actions.
    expect(result.content[0]?.text).toBe("Blocked. Run retrysafe ops resolve OP.");
  });

  it("a safe failure is an error with its own code", () => {
    const result = guardResultToToolResult(
      { status: "failed_safe", operationId: "OP", error: "No connection." },
      "The thing",
    );
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { code: "retrysafe.failed_safe", operation_id: "OP" },
    });
  });

  it("maps key conflicts and in-progress errors, and rethrows anything else", () => {
    expect(
      errorToToolResult(new RetrySafeError("idempotency_key_conflict", "x", "OP"))
        .structuredContent,
    ).toMatchObject({ code: "idempotency_key_conflict", operation_id: "OP" });
    expect(
      errorToToolResult(new RetrySafeError("idempotency_key_in_progress", "x", "OP"))
        .structuredContent,
    ).toMatchObject({ code: "idempotency_key_in_progress" });
    expect(() => errorToToolResult(new Error("other"))).toThrow("other");
  });

  it("R4-8 success and failure are proper sentences, never 'The refund done'", () => {
    const fresh = guardResultToToolResult(
      { status: "confirmed", operationId: "OP", receipt, deduplicated: false, result: {} },
      "The refund",
      true,
      "created",
    );
    expect(fresh.content[0]?.text).toBe("The refund was created (id obj_1). Operation ID: OP.");
    const repeat = guardResultToToolResult(
      { status: "confirmed", operationId: "OP", receipt, deduplicated: true },
      "The email",
      true,
      "sent",
    );
    expect(repeat.content[1]?.text).toBe(
      "The email was already sent (id obj_1). Operation ID: OP.",
    );
    const failed = guardResultToToolResult(
      { status: "failed_safe", operationId: "OP", error: "No connection." },
      "The email",
      true,
      "sent",
    );
    expect(failed.content[0]?.text).toBe("The email was not sent. No connection.");
    // With no verb given the default is still a sentence.
    const plain = guardResultToToolResult(
      { status: "confirmed", operationId: "OP", receipt, deduplicated: false, result: {} },
      "The thing",
    );
    expect(plain.content[0]?.text).toBe("The thing was done (id obj_1). Operation ID: OP.");
  });

  it("R4-8 a key the provider refused says the request reached it; one RetrySafe refused locally says nothing was sent", () => {
    const conflict = new RetrySafeError("idempotency_key_conflict", "x", "OP");
    const local = errorToToolResult(conflict);
    expect(local.content[0]?.text).toContain("sent nothing");
    const refused = errorToToolResult(conflict, true);
    const text = refused.content[0]?.text ?? "";
    expect(text).not.toContain("sent nothing");
    expect(text).toContain(
      "The request reached the provider and it refused it, so nothing new was done",
    );
    expect(refused.structuredContent).toMatchObject({
      code: "idempotency_key_conflict",
      operation_id: "OP",
    });
  });
});
