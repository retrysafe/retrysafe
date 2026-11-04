/**
 * The kit knows each tool's declaration exactly, so RetrySafe's own answers leave out `structuredContent` for a tool with an `outputSchema`, and always carry their
 * payload in `_meta["com.retrysafe/answer"]`.
 */
import { ANSWER_META_KEY } from "@retrysafe/core";
import { describe, expect, it } from "vitest";
import { answerResult, createMcpServer, type ToolDefinition } from "../src/index.js";

const OUTPUT = {
  type: "object",
  properties: { id: { type: "string" } },
  required: ["id"],
  additionalProperties: false,
} as const;

let declared: boolean | undefined;
const tools: ToolDefinition[] = [
  {
    name: "boom-schema",
    description: "Throws, declares a schema",
    inputSchema: { type: "object", properties: {} },
    outputSchema: OUTPUT,
    async handler(_args, context) {
      declared = context.declaresOutputSchema;
      throw new Error("secret detail");
    },
  },
  {
    name: "boom-plain",
    description: "Throws, declares none",
    inputSchema: { type: "object", properties: {} },
    async handler(_args, context) {
      declared = context.declaresOutputSchema;
      throw new Error("secret detail");
    },
  },
];
const server = createMcpServer({ name: "t", version: "1", tools });

async function call(name: string) {
  const reply = await server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: {}, _meta: {} },
  });
  return (reply as { result: Record<string, unknown> }).result;
}

describe("the kit and a tool's output schema", () => {
  it("KS-1 an internal error from a tool with an output schema has no structured content, and the payload is in _meta", async () => {
    const result = await call("boom-schema");
    expect(declared).toBe(true);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect((result._meta as Record<string, unknown>)[ANSWER_META_KEY]).toMatchObject({
      code: "internal_error",
    });
    expect(JSON.stringify(result)).not.toContain("secret detail");
  });

  it("KS-2 the same for a tool with none keeps structured content, equal to the payload in _meta", async () => {
    const result = await call("boom-plain");
    expect(declared).toBe(false);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: "internal_error" });
    expect((result._meta as Record<string, unknown>)[ANSWER_META_KEY]).toEqual(
      result.structuredContent,
    );
  });

  it("KS-3 answerResult follows the same rule", () => {
    expect(answerResult("words", { code: "x" }, true)).toEqual({
      isError: true,
      content: [{ type: "text", text: "words" }],
      _meta: { [ANSWER_META_KEY]: { code: "x" } },
    });
    expect(answerResult("words", { code: "x" }, false)).toEqual({
      isError: true,
      content: [{ type: "text", text: "words" }],
      structuredContent: { code: "x" },
      _meta: { [ANSWER_META_KEY]: { code: "x" } },
    });
  });
});
