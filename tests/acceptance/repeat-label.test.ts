/**
 * The repeat label.
 *
 * When an action's reply was lost and the client sends the call again, RetrySafe hands back the
 * earlier result instead of running it again. That repeat answer used to add a `retrysafe` key to
 * the result's `structuredContent`. A tool that promises a fixed result shape (an `outputSchema`
 * with `additionalProperties: false`) then got a result that no longer fit, and a strict client
 * rejected the reply.
 *
 * Now the marker is in the result's `_meta` under `com.retrysafe/repeat`, `structuredContent` is
 * exactly what the tool first returned, and the first text item says in plain words that this is
 * the earlier result. These tests use a client that applies the official MCP SDK's two rules for a
 * tool with an outputSchema (see LB-7, which pins them against the real SDK), and feed it the real
 * replies of the stdio runtime, the HTTP runtime and a hardened server built with the kit. The
 * same cases run through the real SDK client in sdk-reference-client.test.ts.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  ANSWER_META_KEY,
  REPEAT_META_KEY,
  REPEAT_OF_EARLIER_CALL_TEXT,
  REPEAT_OF_SAME_ID_TEXT,
  replayStrategy,
} from "@retrysafe/core";
import { startHttpProxy, startStdioProxy } from "@retrysafe/proxy";
import {
  createMcpServer,
  createServerGuard,
  intentArguments,
  loadHardenedProfile,
  OPERATION_ID_ARGUMENT,
  openServerLedger,
  runGuarded,
  type ToolDefinition,
} from "@retrysafe/sdk";
import { afterEach, describe, expect, it } from "vitest";
import { startFakeHttpUpstream } from "../../packages/proxy/test/http-upstream.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

// ---------------------------------------------------------------------------------------------
// A strict client: it applies the official SDK client's rules for a tool with an outputSchema.

type Schema = {
  type?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean;
  enum?: unknown[];
  items?: Schema;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What is wrong with `value` against `schema`, in words; an empty list when it fits. */
function problems(value: unknown, schema: Schema, path = "$"): string[] {
  const out: string[] = [];
  switch (schema.type) {
    case "object": {
      if (!isObject(value)) return [`${path} is not an object`];
      for (const name of schema.required ?? []) {
        if (!(name in value)) out.push(`${path}.${name} is required`);
      }
      const known = schema.properties ?? {};
      for (const [name, item] of Object.entries(value)) {
        const itemSchema = known[name];
        if (itemSchema === undefined) {
          if (schema.additionalProperties === false) out.push(`${path}.${name} is not allowed`);
        } else {
          out.push(...problems(item, itemSchema, `${path}.${name}`));
        }
      }
      break;
    }
    case "string":
      if (typeof value !== "string") out.push(`${path} is not a string`);
      break;
    case "integer":
      if (!Number.isInteger(value)) out.push(`${path} is not an integer`);
      break;
    case "number":
      if (typeof value !== "number") out.push(`${path} is not a number`);
      break;
    case "boolean":
      if (typeof value !== "boolean") out.push(`${path} is not a boolean`);
      break;
    case "array":
      if (!Array.isArray(value)) return [`${path} is not an array`];
      if (schema.items !== undefined) {
        value.forEach((item, i) => {
          out.push(...problems(item, schema.items as Schema, `${path}[${i}]`));
        });
      }
      break;
    default:
      break;
  }
  if (schema.enum !== undefined && !schema.enum.includes(value)) out.push(`${path} is not allowed`);
  return out;
}

interface Result {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

interface Reply {
  id?: number | string;
  result?: Result;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

/** How the strict client talks to whatever is under test. */
interface Transport {
  request(message: Record<string, unknown>): Promise<Reply>;
  notify(message: Record<string, unknown>): Promise<void>;
}

/**
 * Lists the tools once, then checks every tool result, exactly as the official MCP SDK client does
 * (`Client.callTool`): (a) a result that is not an error MUST carry structured content, and
 * (b) any structured content that is present must fit the schema, EVEN WHEN the result is an error.
 */
class StrictClient {
  readonly schemas = new Map<string, Schema>();
  #next = 1;
  constructor(private readonly transport: Transport) {}

  async list(): Promise<void> {
    const reply = await this.transport.request({
      jsonrpc: "2.0",
      id: this.#next++,
      method: "tools/list",
      params: { _meta: {} },
    });
    const tools = (reply.result as unknown as { tools?: Array<Record<string, unknown>> }).tools;
    for (const tool of tools ?? []) {
      if (isObject(tool.outputSchema)) this.schemas.set(String(tool.name), tool.outputSchema);
    }
  }

  /** Throws, as a strict client does, when the result does not fit the declared schema. */
  accept(tool: string, result: Result | undefined): Result {
    if (result === undefined) throw new Error("the reply has no result");
    const schema = this.schemas.get(tool);
    if (schema !== undefined) {
      if (result.structuredContent === undefined && result.isError !== true) {
        throw new Error(`${tool} declares an output schema but returned no structured content`);
      }
      if (result.structuredContent !== undefined) {
        const wrong = problems(result.structuredContent, schema);
        if (wrong.length > 0) {
          throw new Error(
            `${tool} returned structured content that does not fit: ${wrong.join("; ")}`,
          );
        }
      }
    }
    return result;
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    meta: Record<string, unknown> = {},
  ): Promise<{ id: number; result: Result }> {
    const id = this.#next++;
    const reply = await this.transport.request({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: tool, arguments: args, _meta: meta },
    });
    if (reply.error !== undefined) {
      throw new Error(`the call failed: ${reply.error.code} ${reply.error.message}`);
    }
    return { id, result: this.accept(tool, reply.result) };
  }

  cancel(requestId: number): Promise<void> {
    return this.transport.notify({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId, reason: "timed out" },
    });
  }
}

const CALL = { amount: 500, currency: "usd" } as const;

function firstText(result: Result): string | undefined {
  return result.content?.[0]?.text;
}

/** What a repeat answer must look like, wherever it came from. */
function expectRepeatLabel(result: Result, original: Result, text: string): void {
  // The marker is in _meta, under RetrySafe's own key.
  const marker = result._meta?.[REPEAT_META_KEY] as Record<string, unknown> | undefined;
  expect(marker).toMatchObject({ repeat_of_earlier_call: true, deduplicated: true });
  // Structured content is exactly what the tool first returned: no key added, none changed.
  expect(result.structuredContent).toEqual(original.structuredContent);
  expect(result.structuredContent).not.toHaveProperty("retrysafe");
  // The first text item says plainly that this is the earlier result and nothing ran again.
  expect(firstText(result)).toBe(text);
  expect(text).toContain("earlier");
  expect(text).toContain("RetrySafe did not run it again");
}

// ---------------------------------------------------------------------------------------------
// Stdio runtime

const SERVER = fileURLToPath(new URL("./helpers/schema-charge-server.mjs", import.meta.url));

async function stdioRig() {
  const dir = tempDir("retrysafe-laneb-s-");
  const input = new PassThrough();
  const output = new PassThrough();
  const proxy = await startStdioProxy({
    command: process.execPath,
    args: [SERVER, dir],
    ledgerPath: join(dir, "ledger.db"),
    serverId: "schema-charge",
    input,
    output,
    childStderr: "ignore",
    shutdownGraceMs: 2_000,
  });
  cleanups.push(async () => {
    input.end();
    await proxy.done;
  });
  const waiting = new Map<number, (reply: Reply) => void>();
  createInterface({ input: output }).on("line", (text) => {
    const reply = JSON.parse(text) as Reply;
    if (typeof reply.id === "number") waiting.get(reply.id)?.(reply);
  });
  const send = (message: unknown) => input.write(`${JSON.stringify(message)}\n`);
  const transport: Transport = {
    request: (message) =>
      new Promise<Reply>((ok) => {
        waiting.set(message.id as number, ok);
        send(message);
      }),
    notify: async (message) => {
      send(message);
    },
  };
  const client = new StrictClient(transport);
  await transport.request({
    jsonrpc: "2.0",
    id: 1000,
    method: "initialize",
    params: { _meta: {} },
  });
  await client.list();
  const charges = () =>
    existsSync(join(dir, "charges.jsonl"))
      ? readFileSync(join(dir, "charges.jsonl"), "utf8").split("\n").filter(Boolean).length
      : 0;
  return { client, charges };
}

describe("the repeat label does not break a strict client", () => {
  it("LB-1 stdio runtime: a re-issue after a lost reply is accepted by a strict client, labelled in _meta, with structured content unchanged", async () => {
    const rig = await stdioRig();
    const first = await rig.client.call("create_charge", CALL);
    expect(first.result.structuredContent).toEqual({ id: "ch_1", amount: 500, currency: "usd" });
    expect(first.result._meta).toBeUndefined();
    // The client's timeout fired as the reply arrived: it cancels and ignores the reply, then
    // sends the same call again with no operation ID.
    await rig.client.cancel(first.id);
    const repeat = await rig.client.call("create_charge", CALL);
    expectRepeatLabel(repeat.result, first.result, REPEAT_OF_EARLIER_CALL_TEXT);
    expect(rig.charges()).toBe(1);
    // That answer was written, so the next identical call is a new action, as the text says.
    await new Promise((ok) => setImmediate(ok));
    const again = await rig.client.call("create_charge", CALL);
    expect(again.result.structuredContent).toEqual({ id: "ch_2", amount: 500, currency: "usd" });
    expect(again.result._meta).toBeUndefined();
    expect(rig.charges()).toBe(2);
  });

  it("LB-2 stdio runtime: the same operation ID again, with no stored result, is not a made-up structured result", async () => {
    const rig = await stdioRig();
    const meta = { idempotencyKey: "OP-LB-2" };
    const first = await rig.client.call("create_charge", CALL, meta);
    expect(first.result.structuredContent?.id).toBe("ch_1");
    const repeat = await rig.client.call("create_charge", CALL, meta);
    expect(rig.charges()).toBe(1);
    // The tool promises a fixed shape and RetrySafe has no result to fill it with: the answer is
    // marked as an error, so a strict client does not check it, and says in words that the action
    // succeeded and was not run again.
    expect(repeat.result.isError).toBe(true);
    expect(repeat.result._meta?.[REPEAT_META_KEY]).toMatchObject({
      operation_id: "OP-LB-2",
      repeat_of_earlier_call: true,
    });
    expect(firstText(repeat.result)).toBe(REPEAT_OF_SAME_ID_TEXT);
    expect(firstText(repeat.result)).toContain("Sending it again with this same operation ID");
    expect(repeat.result.content?.[1]?.text).toContain("The action itself succeeded");
    // It adds nothing a schema could object to: no structured content at all. The code and the
    // operation ID are in _meta.
    expect(repeat.result.structuredContent).toBeUndefined();
    expect(repeat.result._meta?.[ANSWER_META_KEY]).toEqual({
      code: "retrysafe.repeat_without_result",
      operation_id: "OP-LB-2",
    });
  });

  // -------------------------------------------------------------------------------------------
  // HTTP runtime

  async function httpRig() {
    let charges = 0;
    const tool = {
      name: "create_charge",
      description: "Create a charge.",
      inputSchema: {
        type: "object",
        properties: { amount: { type: "integer" }, currency: { type: "string" } },
        required: ["amount", "currency"],
      },
      outputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          amount: { type: "integer" },
          currency: { type: "string" },
        },
        required: ["id", "amount", "currency"],
        additionalProperties: false,
      },
    };
    const upstream = await startFakeHttpUpstream({
      requireMeta: false,
      intercept: async (request, res) => {
        const body = request.body;
        if (body?.method === "tools/list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [tool] } }));
          return true;
        }
        if (body?.method === "tools/call") {
          charges += 1;
          const args = (body.params as { arguments: Record<string, unknown> }).arguments;
          const charge = { id: `ch_${charges}`, amount: args.amount, currency: args.currency };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                content: [{ type: "text", text: `charged ${charge.id}` }],
                structuredContent: charge,
              },
            }),
          );
          return true;
        }
        return false;
      },
    });
    cleanups.push(() => upstream.close());
    const proxy = await startHttpProxy({
      upstreamUrl: upstream.url,
      listen: { port: 0 },
      ledgerPath: join(tempDir("retrysafe-laneb-h-"), "ledger.db"),
      serverId: "schema-charge-http",
      shutdownGraceMs: 2_000,
    });
    cleanups.push(() => proxy.stop());
    const post = async (body: Record<string, unknown>): Promise<Reply> => {
      const params = body.params as { name?: string } | undefined;
      const response = await fetch(proxy.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": String(body.method ?? ""),
          ...(params?.name === undefined ? {} : { "mcp-name": params.name }),
        },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      return text === "" ? {} : (JSON.parse(text) as Reply);
    };
    const transport: Transport = {
      request: post,
      notify: async (message) => {
        await post(message);
      },
    };
    const client = new StrictClient(transport);
    await client.list();
    return { client, charges: () => charges };
  }

  it("LB-3 HTTP runtime: a re-issue after a lost reply is accepted by a strict client, labelled in _meta, with structured content unchanged", async () => {
    const rig = await httpRig();
    expect(rig.client.schemas.has("create_charge")).toBe(true);
    const first = await rig.client.call("create_charge", CALL);
    expect(first.result.structuredContent).toEqual({ id: "ch_1", amount: 500, currency: "usd" });
    await rig.client.cancel(first.id);
    const repeat = await rig.client.call("create_charge", CALL);
    expectRepeatLabel(repeat.result, first.result, REPEAT_OF_EARLIER_CALL_TEXT);
    expect(rig.charges()).toBe(1);
    // A deliberate identical call after that reply was written is a new action.
    const again = await rig.client.call("create_charge", CALL);
    expect(again.result.structuredContent).toEqual({ id: "ch_2", amount: 500, currency: "usd" });
    expect(again.result._meta).toBeUndefined();
    expect(rig.charges()).toBe(2);
  });

  it("LB-4 HTTP runtime: the same operation ID again, with no stored result, is not a made-up structured result", async () => {
    const rig = await httpRig();
    const meta = { idempotencyKey: "OP-LB-4" };
    await rig.client.call("create_charge", CALL, meta);
    const repeat = await rig.client.call("create_charge", CALL, meta);
    expect(rig.charges()).toBe(1);
    expect(repeat.result.isError).toBe(true);
    expect(repeat.result._meta?.[REPEAT_META_KEY]).toMatchObject({ repeat_of_earlier_call: true });
    expect(firstText(repeat.result)).toBe(REPEAT_OF_SAME_ID_TEXT);
    expect(repeat.result.content?.[1]?.text).toContain("The action itself succeeded");
  });

  // -------------------------------------------------------------------------------------------
  // A hardened server built with the kit

  function hardenedRig() {
    const dir = tempDir("retrysafe-laneb-k-");
    const opened = openServerLedger(join(dir, "ledger.db"));
    cleanups.push(() => opened.close());
    const guard = createServerGuard(opened.ledger, "widget-server");
    const profile = loadHardenedProfile("stripe", "payment_intents.create", {
      toolName: "create-widget",
    });
    let widgets = 0;
    const tool: ToolDefinition = {
      name: "create-widget",
      description: "Create a widget.",
      inputSchema: {
        type: "object",
        properties: { size: { type: "integer" }, operation_id: { type: "string" } },
        required: ["size"],
      },
      outputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          size: { type: "integer" },
          idempotent_replayed: { type: "boolean" },
          operation_id: { type: "string" },
        },
        required: ["id", "size", "operation_id"],
        additionalProperties: false,
      },
      operationIdArgument: OPERATION_ID_ARGUMENT,
      handler: (args, context) =>
        runGuarded({
          guard,
          toolName: "create-widget",
          args: intentArguments(args),
          operationId: context.operationId,
          hardened: profile,
          strategies: [replayStrategy()],
          dispatch: async () => {
            widgets += 1;
            const object = { id: `wid_${widgets}`, size: args.size as number };
            return {
              kind: "success",
              result: { object, idempotent_replayed: false },
              receipt: { field: "id", value: object.id, observedAt: new Date().toISOString() },
            };
          },
          noun: "The widget",
          did: "created",
          declaresOutputSchema: true,
          context,
        }),
    };
    const server = createMcpServer({ name: "widget-server", version: "0", tools: [tool] });
    const transport: Transport = {
      request: async (message) => (await server.handle(message)) as Reply,
      notify: async (message) => {
        await server.handle(message);
      },
    };
    return { server, client: new StrictClient(transport), widgets: () => widgets };
  }

  it("LB-5 hardened server: a re-issue after a lost reply is accepted by a strict client, labelled in _meta, with structured content unchanged", async () => {
    const rig = hardenedRig();
    await rig.client.list();
    expect(rig.client.schemas.has("create-widget")).toBe(true);
    const first = await rig.client.call("create-widget", { size: 3 });
    expect(first.result.structuredContent).toMatchObject({ id: "wid_1", size: 3 });
    expect(first.result._meta).toBeUndefined();
    // The client cancels after the reply was written, so it ignores that reply.
    await rig.client.cancel(first.id);
    const repeat = await rig.client.call("create-widget", { size: 3 });
    expectRepeatLabel(repeat.result, first.result, REPEAT_OF_EARLIER_CALL_TEXT);
    expect(rig.widgets()).toBe(1);
  });

  it("LB-6 hardened server: the same operation ID again, with no stored result, is not a made-up structured result", async () => {
    const rig = hardenedRig();
    await rig.client.list();
    const args = { size: 4, operation_id: "OP-LB-6" };
    const first = await rig.client.call("create-widget", args);
    expect(first.result.isError).not.toBe(true);
    const repeat = await rig.client.call("create-widget", args);
    expect(rig.widgets()).toBe(1);
    expect(repeat.result.isError).toBe(true);
    expect(repeat.result.structuredContent).toBeUndefined();
    expect(repeat.result._meta?.[REPEAT_META_KEY]).toMatchObject({
      operation_id: "OP-LB-6",
      repeat_of_earlier_call: true,
    });
    expect(firstText(repeat.result)).toBe(REPEAT_OF_SAME_ID_TEXT);
    expect(repeat.result.content?.[1]?.text).toContain("The action itself succeeded");
  });

  // -------------------------------------------------------------------------------------------
  // The strict client really is strict.

  it("LB-7 the real SDK client's rules: a non-error result needs structured content, structured content must fit even on an error, and an error with none is accepted", async () => {
    const sdk = await import("@modelcontextprotocol/sdk/client/index.js");
    const { DirectTransport } = await import("./helpers/sdk-client.ts");
    const schema = {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    };
    const scripted: Array<Record<string, unknown>> = [];
    const transport = new DirectTransport(async (message) => {
      const m = message as { id?: number; method?: string };
      if (m.id === undefined) return undefined;
      if (m.method === "initialize") {
        return {
          jsonrpc: "2.0",
          id: m.id,
          result: {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "scripted", version: "0" },
          },
        };
      }
      if (m.method === "tools/list") {
        return {
          jsonrpc: "2.0",
          id: m.id,
          result: {
            tools: [
              { name: "create_charge", inputSchema: { type: "object" }, outputSchema: schema },
            ],
          },
        };
      }
      return { jsonrpc: "2.0", id: m.id, result: scripted.shift() };
    });
    const client = new sdk.Client({ name: "ref", version: "0" }, { capabilities: {} });
    await client.connect(transport);
    await client.listTools();
    const call = () => client.callTool({ name: "create_charge", arguments: {} });
    const text = [{ type: "text", text: "x" }];

    // (a) a result that is not an error must carry structured content
    scripted.push({ content: text });
    await expect(call()).rejects.toThrow(/did not return structured content/);
    // (b) structured content that is present is validated, even when the result is an error
    scripted.push({
      isError: true,
      content: text,
      structuredContent: { code: "retrysafe.uncertain" },
    });
    await expect(call()).rejects.toThrow(/does not match the tool's output schema/);
    // the old repeat label inside structured content breaks it too
    scripted.push({
      content: text,
      structuredContent: { id: "ch_1", retrysafe: { repeat_of_earlier_call: true } },
    });
    await expect(call()).rejects.toThrow(/does not match the tool's output schema/);
    // an error with no structured content is accepted, and so is a result that fits
    scripted.push({ isError: true, content: text, _meta: { [ANSWER_META_KEY]: { code: "x" } } });
    await expect(call()).resolves.toMatchObject({ isError: true });
    scripted.push({ content: text, structuredContent: { id: "ch_1" } });
    await expect(call()).resolves.toMatchObject({ structuredContent: { id: "ch_1" } });
    await client.close();

    // And the test client above applies the same rules.
    const strict = new StrictClient({ request: async () => ({}), notify: async () => {} });
    strict.schemas.set("create_charge", schema);
    expect(() => strict.accept("create_charge", { content: text })).toThrow(
      /no structured content/,
    );
    expect(() =>
      strict.accept("create_charge", {
        isError: true,
        content: text,
        structuredContent: { code: "retrysafe.uncertain" },
      }),
    ).toThrow(/not allowed|is required/);
    expect(() => strict.accept("create_charge", { isError: true, content: text })).not.toThrow();
  });
});
