import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  CARRIER_META_KEY,
  createMcpServer,
  MCP_PROTOCOL_VERSION,
  negotiateProtocolVersion,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  serveStdio,
  type ToolDefinition,
  textResult,
  validateAgainstSchema,
} from "../src/index.js";

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

const seen: { args: unknown; meta: unknown }[] = [];
const echo: ToolDefinition = {
  name: "echo",
  description: "Echo",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" }, count: { type: "integer", minimum: 1 } },
    required: ["text"],
  },
  annotations: { readOnlyHint: true },
  async handler(args, context) {
    seen.push({ args, meta: context.meta });
    return textResult(String(args.text), { echoed: args.text });
  },
};
const boom: ToolDefinition = {
  name: "boom",
  description: "Throws",
  inputSchema: { type: "object", properties: {} },
  async handler() {
    throw new Error("secret detail sk_test_123");
  },
};

const server = createMcpServer({
  name: "t",
  version: "1",
  instructions: "hi",
  tools: [echo, boom],
});

describe("MCP server kit", () => {
  it("answers initialize with the newest protocol (2026-07-28) and its tools capability when none is asked for", async () => {
    const reply = await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { _meta: {} },
    });
    expect(reply).toMatchObject({
      id: 1,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "t", version: "1" },
        instructions: "hi",
      },
    });
    expect(MCP_PROTOCOL_VERSION).toBe("2026-07-28");
  });

  it("negotiates the protocol version: a supported one is echoed, an older date gets the oldest supported, any other gets the newest", async () => {
    expect([...SUPPORTED_MCP_PROTOCOL_VERSIONS]).toEqual(["2026-07-28", "2025-11-25"]);
    const asked = async (protocolVersion: unknown) =>
      (
        (await server.handle({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion, _meta: {} },
        })) as { result: { protocolVersion: string } }
      ).result.protocolVersion;
    expect(await asked("2026-07-28")).toBe("2026-07-28");
    expect(await asked("2025-11-25")).toBe("2025-11-25");
    // A date older than 2025-11-25 gets 2025-11-25 (older gateways ask for 2025-06-18 and drop a
    // newer answer); every other unknown value still gets 2026-07-28.
    expect(await asked("2025-06-18")).toBe("2025-11-25");
    expect(await asked("2024-11-05")).toBe("2025-11-25");
    expect(await asked("2025-11-24")).toBe("2025-11-25");
    expect(await asked("2025-11-26")).toBe("2026-07-28");
    expect(await asked("2026-01-01")).toBe("2026-07-28");
    expect(await asked("2025-6-18")).toBe("2026-07-28");
    expect(await asked("old")).toBe("2026-07-28");
    expect(await asked(null)).toBe("2026-07-28");
    expect(await asked("2099-01-01")).toBe("2026-07-28");
    expect(await asked(undefined)).toBe("2026-07-28");
    expect(await asked(20251125)).toBe("2026-07-28");
    expect(negotiateProtocolVersion("2025-11-25")).toBe("2025-11-25");
  });

  it("serves a tool call without _meta, as 2025-11-25 allows", async () => {
    const bare = await server.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "echo", arguments: { text: "hi" } },
    });
    expect(bare).toMatchObject({ result: { structuredContent: { echoed: "hi" } } });
  });

  it("lists tools with their schema and annotations", async () => {
    const reply = await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const tools = ((reply?.result ?? { tools: [] }) as { tools: Record<string, unknown>[] }).tools;
    expect(tools.map((t) => t.name)).toEqual(["echo", "boom"]);
    expect(tools[0]).toMatchObject({ annotations: { readOnlyHint: true } });
    expect(tools[1]?.annotations).toBeUndefined();
  });

  it("declares the carrier in _meta on a tool that takes an operation ID, and on no other", async () => {
    const withId = createMcpServer({
      name: "t",
      version: "1",
      tools: [{ ...echo, name: "act", operationIdArgument: "operation_id" }, echo],
    });
    const reply = await withId.handle({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const tools = ((reply?.result ?? { tools: [] }) as { tools: Record<string, unknown>[] }).tools;
    expect(tools[0]?._meta).toEqual({ [CARRIER_META_KEY]: "arg:operation_id" });
    expect(CARRIER_META_KEY).toBe("com.retrysafe/carrier");
    expect(tools[1]?._meta).toBeUndefined();
  });

  it("passes arguments and _meta to the handler and returns structured content", async () => {
    const meta = { "com.retrysafe/operation": { id: "OP1", attempt: 1 }, idempotencyKey: "OP1" };
    const reply = await server.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "echo", arguments: { text: "hello" }, _meta: meta },
    });
    expect(reply).toMatchObject({
      id: 3,
      result: {
        structuredContent: { echoed: "hello" },
        content: [{ type: "text", text: "hello" }],
      },
    });
    expect(seen.at(-1)?.meta).toEqual(meta);
  });

  it("treats a missing _meta as empty rather than failing", async () => {
    await server.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "echo", arguments: { text: "x" } },
    });
    expect(seen.at(-1)?.meta).toEqual({});
  });

  it("refuses bad arguments as invalid params (-32602), which proves the tool never ran", async () => {
    const before = seen.length;
    const reply = await server.handle({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "echo", arguments: { count: 0 } },
    });
    expect(reply).toMatchObject({ id: 5, error: { code: -32602 } });
    expect(JSON.stringify(reply)).toContain("text is required");
    expect(seen.length).toBe(before);
    const unknown = await server.handle({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "nope", arguments: {} },
    });
    expect(unknown).toMatchObject({ error: { code: -32602 } });
  });

  it("turns a throwing handler into a tool error that does not leak the cause", async () => {
    const reply = await server.handle({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "boom", arguments: {}, _meta: {} },
    });
    const result = reply?.result as { isError: boolean; structuredContent: { code: string } };
    expect(result.isError).toBe(true);
    expect(result.structuredContent.code).toBe("internal_error");
    expect(JSON.stringify(reply)).not.toContain("sk_test_123");
  });

  it("gives no reply to notifications, and method-not-found for unknown requests", async () => {
    expect(
      await server.handle({ jsonrpc: "2.0", method: "notifications/initialized" }),
    ).toBeUndefined();
    expect(await server.handle({ jsonrpc: "2.0", id: 8, method: "nope" })).toMatchObject({
      error: { code: -32601 },
    });
    expect(await server.handle({ jsonrpc: "2.0", id: 9, method: "ping" })).toMatchObject({
      result: {},
    });
  });

  it("serves newline-delimited JSON-RPC and runs overlapping calls at the same time", async () => {
    const held = gate();
    let running = 0;
    let peak = 0;
    const slow: ToolDefinition = {
      name: "slow",
      description: "Waits",
      inputSchema: { type: "object", properties: {} },
      async handler() {
        running += 1;
        peak = Math.max(peak, running);
        await held.promise;
        running -= 1;
        return textResult("done");
      },
    };
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.on("data", (chunk: Buffer) => lines.push(...String(chunk).split("\n").filter(Boolean)));
    const done = serveStdio(createMcpServer({ name: "s", version: "1", tools: [slow] }), {
      input,
      output,
    });
    for (const id of [1, 2]) {
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "slow", arguments: {}, _meta: {} } })}\n`,
      );
    }
    input.write("not json\n");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(peak).toBe(2);
    held.open();
    input.end();
    await done;
    const replies = lines.map((l) => JSON.parse(l) as { id: number | null });
    expect(replies.map((r) => r.id).sort()).toEqual([1, 2, null]);
  });
});

describe("reply delivery", () => {
  function tracked() {
    const held = gate();
    const events: string[] = [];
    let signal: AbortSignal | undefined;
    const tool: ToolDefinition = {
      name: "act",
      description: "Acts",
      inputSchema: { type: "object", properties: {} },
      async handler(_args, context) {
        signal = context.replySignal;
        context.onReplyLost(() => events.push(`lost:${String(context.requestId)}`));
        context.onReplyDelivered(() => events.push(`delivered:${String(context.requestId)}`));
        await held.promise;
        events.push(`answered aborted=${String(context.replySignal.aborted)}`);
        return textResult("done");
      },
    };
    return {
      server: createMcpServer({ name: "s", version: "1", tools: [tool] }),
      held,
      events,
      signal: () => signal,
    };
  }
  const call = (id: number) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "act", arguments: {}, _meta: {} },
  });
  const cancel = (requestId: number | string) => ({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId, reason: "timeout" },
  });

  it("a cancel during the call aborts its reply signal; one for another id does not", async () => {
    const t = tracked();
    const running = t.server.handle(call(1));
    await new Promise((ok) => setTimeout(ok, 5));
    expect(await t.server.handle(cancel("1"))).toBeUndefined();
    expect(t.signal()?.aborted).toBe(false);
    await t.server.handle(cancel(1));
    expect(t.signal()?.aborted).toBe(true);
    t.held.open();
    await running;
    expect(t.events).toEqual(["answered aborted=true"]);
  });

  it("a cancel after the answer, or a failed write, tells the tool its reply was lost, once", async () => {
    const t = tracked();
    t.held.open();
    await t.server.handle(call(7));
    await t.server.handle(cancel(7));
    await t.server.handle(cancel(7));
    expect(t.events).toEqual(["answered aborted=false", "lost:7"]);
    await t.server.handle(call(8));
    t.server.replyLost(8);
    expect(t.events.at(-1)).toBe("lost:8");
  });

  it("serveStdio: the client closing its input aborts running calls, and a failed write is reported", async () => {
    const t = tracked();
    const input = new PassThrough();
    const output = new PassThrough();
    const done = serveStdio(t.server, { input, output });
    input.write(`${JSON.stringify(call(1))}\n`);
    await new Promise((ok) => setTimeout(ok, 5));
    input.end();
    await new Promise((ok) => setTimeout(ok, 5));
    expect(t.signal()?.aborted).toBe(true);
    output.destroy();
    t.held.open();
    await done;
    await new Promise((ok) => setTimeout(ok, 5));
    expect(t.events).toEqual(["answered aborted=true", "lost:1"]);
  });
});

describe("reply delivery, fifth review", () => {
  it("a written reply is reported delivered once, a cancel that came first wins, and a later cancel still reports it lost", async () => {
    const events: string[] = [];
    const tool: ToolDefinition = {
      name: "act",
      description: "Acts",
      inputSchema: { type: "object", properties: {} },
      async handler(_args, context) {
        context.onReplyLost(() => events.push(`lost:${String(context.requestId)}`));
        context.onReplyDelivered(() => events.push(`delivered:${String(context.requestId)}`));
        return textResult("done");
      },
    };
    const server = createMcpServer({ name: "s", version: "1", tools: [tool] });
    const call = (id: number) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "act", arguments: {}, _meta: {} },
    });
    const cancel = (requestId: number) => ({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId },
    });
    await server.handle(call(1));
    server.replyDelivered(1);
    server.replyDelivered(1);
    await server.handle(cancel(1));
    expect(events).toEqual(["delivered:1", "lost:1"]);
    events.length = 0;
    await server.handle(call(2));
    await server.handle(cancel(2));
    server.replyDelivered(2);
    expect(events).toEqual(["lost:2"]);
  });

  it("each connection keeps its own request ids: a cancel on one never touches the other", async () => {
    const events: string[] = [];
    const tool: ToolDefinition = {
      name: "act",
      description: "Acts",
      inputSchema: { type: "object", properties: {} },
      async handler(_args, context) {
        context.onReplyLost(() => events.push("lost"));
        return textResult("done");
      },
    };
    const server = createMcpServer({ name: "s", version: "1", tools: [tool] });
    const a = server.connect();
    const b = server.connect();
    await a.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "act" } });
    await b.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
    b.clientGone();
    expect(events).toEqual([]);
    await a.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
    expect(events).toEqual(["lost"]);
  });
});

describe("argument check", () => {
  it("checks types, ranges, enums, lists and either-or shapes", () => {
    const schema = {
      type: "object",
      properties: {
        a: { type: "integer", minimum: 2 },
        b: { type: "string", enum: ["x", "y"] },
        c: {
          anyOf: [{ type: "string" }, { type: "array", items: { type: "string" }, minItems: 1 }],
        },
      },
      required: ["a"],
    } as const;
    expect(validateAgainstSchema(schema, { a: 2, b: "x", c: ["q"] })).toEqual([]);
    expect(validateAgainstSchema(schema, { a: 1 })).toHaveLength(1);
    expect(validateAgainstSchema(schema, { a: 2.5 })).toHaveLength(1);
    expect(validateAgainstSchema(schema, { a: 2, b: "z" })).toHaveLength(1);
    expect(validateAgainstSchema(schema, { a: 2, c: [] })).toHaveLength(1);
    expect(validateAgainstSchema(schema, { a: 2, c: 7 })).toHaveLength(1);
    expect(validateAgainstSchema(schema, {})).toEqual(["arguments.a is required"]);
  });
});
