/**
 * RetrySafe's own answers and the tool's output schema.
 *
 * The reference MCP client checks any `structuredContent` against a tool's output schema, even
 * on an error result. So RetrySafe's payload is always in `_meta["com.retrysafe/answer"]`, and in
 * `structuredContent` only when the runtime KNOWS the tool declares no output schema.
 */
import type { GuardResult } from "@retrysafe/core";
import { describe, expect, it } from "vitest";
import { ToolPolicy } from "../src/common.js";
import { guardResultToReply } from "../src/wire.js";

const ID = "01K00000000000000000000000";
const REF = { serverId: "srv", ledgerPath: "/tmp/retrysafe-wire-test/ledger.db" };

const uncertain = {
  status: "uncertain",
  operationId: ID,
  code: "retrysafe.uncertain",
  message: "It may have happened.",
  nextActions: ["Check with the provider."],
} as unknown as GuardResult;
const notExecuted = {
  status: "failed_safe",
  operationId: ID,
  cause: "rejected",
  error: "The server refused it.",
} as GuardResult;
const repeatNoResult = {
  status: "confirmed",
  operationId: ID,
  deduplicated: true,
  receipt: null,
  result: undefined,
} as unknown as GuardResult;

type Answer = {
  result: {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    _meta?: Record<string, unknown>;
  };
};

const reply = (result: GuardResult, schema: "declares" | "none" | "unknown"): Answer =>
  guardResultToReply(1, result, {}, true, REF, schema) as Answer;

describe("RetrySafe's own answers and the tool's output schema", () => {
  it.each([
    ["uncertain", uncertain, "retrysafe.uncertain"],
    ["not executed", notExecuted, "retrysafe.not_executed"],
  ] as const)(
    "OS-1 %s: the payload is in _meta always, and in structuredContent only for a tool known to declare no schema",
    (_name, input, code) => {
      for (const schema of ["declares", "unknown"] as const) {
        const out = reply(input, schema).result;
        expect(out.isError).toBe(true);
        expect(out.structuredContent).toBeUndefined();
        expect(out._meta?.["com.retrysafe/answer"]).toMatchObject({ code, operation_id: ID });
      }
      const none = reply(input, "none").result;
      expect(none.isError).toBe(true);
      expect(none.structuredContent).toMatchObject({ code, operation_id: ID });
      expect(none._meta?.["com.retrysafe/answer"]).toEqual(none.structuredContent);
    },
  );

  it("OS-2 a repeat with no kept result is a plain success for a tool known to declare no schema, and an error with no structured content otherwise", () => {
    const none = reply(repeatNoResult, "none").result;
    expect(none.isError).toBe(false);
    expect(none.structuredContent).toBeUndefined();
    expect(none._meta?.["com.retrysafe/repeat"]).toMatchObject({ repeat_of_earlier_call: true });
    for (const schema of ["declares", "unknown"] as const) {
      const out = reply(repeatNoResult, schema).result;
      expect(out.isError).toBe(true);
      expect(out.structuredContent).toBeUndefined();
      expect(out._meta?.["com.retrysafe/repeat"]).toMatchObject({ repeat_of_earlier_call: true });
      expect(out._meta?.["com.retrysafe/answer"]).toMatchObject({
        code: "retrysafe.repeat_without_result",
        operation_id: ID,
      });
    }
  });

  it("OS-3 with no knowledge given, a reply is treated as unknown", () => {
    const out = (guardResultToReply(1, uncertain, {}, true, REF) as Answer).result;
    expect(out.structuredContent).toBeUndefined();
  });

  it("OS-4 the policy knows only what a listing showed it: unknown before, then declares or none, and a later listing changes it", () => {
    const policy = new ToolPolicy({});
    expect(policy.outputSchemaKnowledge("pay")).toBe("unknown");
    policy.cacheTools({
      tools: [
        { name: "pay", inputSchema: { type: "object" }, outputSchema: { type: "object" } },
        { name: "ping", inputSchema: { type: "object" } },
      ],
    });
    expect(policy.outputSchemaKnowledge("pay")).toBe("declares");
    expect(policy.outputSchemaKnowledge("ping")).toBe("none");
    expect(policy.outputSchemaKnowledge("never-listed")).toBe("unknown");
    policy.cacheTools({ tools: [{ name: "pay", inputSchema: { type: "object" } }] });
    expect(policy.outputSchemaKnowledge("pay")).toBe("none");
  });
});
