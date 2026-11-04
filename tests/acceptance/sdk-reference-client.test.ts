/**
 * RetrySafe's answers, as the official MCP TypeScript SDK client (`Client.callTool`) sees them.
 *
 * For a tool that declares an `outputSchema` that client (a) throws if a result that is not an
 * error has no `structuredContent`, and (b) validates any `structuredContent` that is present
 * against the schema, EVEN WHEN `isError` is true. These tests call the real client against both
 * runtimes (stdio and HTTP) and against a hardened server built with the kit, so a broken rule
 * shows as a thrown McpError.
 *
 *   SDK-1  a re-issue after a lost reply is accepted and hands back the one charge
 *   SDK-2  the same ID again with no kept result: no SDK error, isError true, one charge
 *   SDK-3  an uncertain answer (the server charged, then never replied): no SDK error; the agent
 *          reads the refusal and the resolve commands; one charge
 *   SDK-4  a tool with no output schema still gets structured content
 *   SDK-5  the HTTP runtime restarted while the client kept its session and its schemas, with no
 *          listing since: no SDK error
 *
 * Nothing rewrites the client's `initialize`: the client asks for 2025-11-25, the newest version
 * it knows, and every server and runtime here answers with it, so these tests run at 2025-11-25
 * (SDK-0 below checks that).
 * The 2026-07-28 wire is covered by the other acceptance files, which speak it directly.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ANSWER_META_KEY, REPEAT_META_KEY, replayStrategy } from "@retrysafe/core";
import { type HttpProxy, startHttpProxy, startStdioProxy } from "@retrysafe/proxy";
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
import {
  connectReference,
  DirectTransport,
  httpTransport,
  type ReferenceSession,
  StreamTransport,
} from "./helpers/sdk-client.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

interface Rig {
  readonly name: string;
  readonly session: ReferenceSession;
  /** How many charges the provider made. */
  charges(): number;
}

interface RigOptions {
  /** The tool declares no output schema. */
  readonly noSchema?: boolean;
  /** The provider records the first charge and the reply never arrives. */
  readonly lose?: boolean;
}

const CALL = { amount: 500, currency: "usd" } as const;
const SERVER = fileURLToPath(new URL("./helpers/schema-charge-server.mjs", import.meta.url));

function textOf(result: CallToolResult): string {
  return (result.content as Array<{ text?: string }>).map((item) => item.text ?? "").join("\n");
}

function answerOf(result: CallToolResult): Record<string, unknown> | undefined {
  return result._meta?.[ANSWER_META_KEY] as Record<string, unknown> | undefined;
}

// ---------------------------------------------------------------------------------------------
// Rigs

async function stdioRig(options: RigOptions = {}): Promise<Rig> {
  const dir = tempDir("retrysafe-sdk-s-");
  const input = new PassThrough();
  const output = new PassThrough();
  const proxy = await startStdioProxy({
    command: process.execPath,
    args: [
      SERVER,
      dir,
      ...(options.lose === true ? ["crash-after-charge"] : []),
      ...(options.noSchema === true ? ["no-schema"] : []),
    ],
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
  const session = await connectReference(new StreamTransport(input, output));
  cleanups.push(() => session.close());
  return {
    name: "stdio runtime",
    session,
    charges: () =>
      existsSync(join(dir, "charges.jsonl"))
        ? readFileSync(join(dir, "charges.jsonl"), "utf8").split("\n").filter(Boolean).length
        : 0,
  };
}

const HTTP_TOOL_INPUT = {
  type: "object",
  properties: { amount: { type: "integer" }, currency: { type: "string" } },
  required: ["amount", "currency"],
};
const HTTP_TOOL_OUTPUT = {
  type: "object",
  properties: {
    id: { type: "string" },
    amount: { type: "integer" },
    currency: { type: "string" },
  },
  required: ["id", "amount", "currency"],
  additionalProperties: false,
};

async function startHttpRig(options: RigOptions = {}) {
  let charges = 0;
  const tool = {
    name: "create_charge",
    description: "Create a charge.",
    inputSchema: HTTP_TOOL_INPUT,
    ...(options.noSchema === true ? {} : { outputSchema: HTTP_TOOL_OUTPUT }),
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
        // The charge is made; the reply never arrives.
        if (options.lose === true && charges === 1) {
          res.destroy();
          return true;
        }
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
  const ledgerPath = join(tempDir("retrysafe-sdk-h-"), "ledger.db");
  const start = (port: number): Promise<HttpProxy> =>
    startHttpProxy({
      upstreamUrl: upstream.url,
      listen: { port },
      ledgerPath,
      serverId: "schema-charge-http",
      shutdownGraceMs: 2_000,
    });
  return { upstream, start, charges: () => charges };
}

async function httpRig(options: RigOptions = {}): Promise<Rig> {
  const base = await startHttpRig(options);
  const proxy = await base.start(0);
  cleanups.push(() => proxy.stop());
  const session = await connectReference(httpTransport(proxy.url));
  cleanups.push(() => session.close());
  return { name: "HTTP runtime", session, charges: base.charges };
}

async function kitRig(options: RigOptions = {}): Promise<Rig> {
  const dir = tempDir("retrysafe-sdk-k-");
  const opened = openServerLedger(join(dir, "ledger.db"));
  cleanups.push(() => opened.close());
  const guard = createServerGuard(opened.ledger, "widget-server");
  const profile = loadHardenedProfile("stripe", "payment_intents.create", {
    toolName: "create-widget",
  });
  /** The provider: one charge per idempotency key. */
  const made = new Map<string, { id: string; size: number }>();
  const tool: ToolDefinition = {
    name: "create-widget",
    description: "Create a widget.",
    inputSchema: {
      type: "object",
      properties: { size: { type: "integer" }, operation_id: { type: "string" } },
      required: ["size"],
    },
    ...(options.noSchema === true
      ? {}
      : {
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
        }),
    operationIdArgument: OPERATION_ID_ARGUMENT,
    // The tool never says whether it declares a schema: the kit knows, from the definition.
    handler: (args, context) =>
      runGuarded({
        guard,
        toolName: "create-widget",
        args: intentArguments(args),
        operationId: context.operationId,
        hardened: profile,
        strategies: [replayStrategy()],
        dispatch: async (ctx) => {
          let object = made.get(ctx.idempotencyKey);
          if (object === undefined) {
            object = { id: `wid_${made.size + 1}`, size: args.size as number };
            made.set(ctx.idempotencyKey, object);
          }
          if (options.lose === true) return { kind: "ambiguous", error: "the reply was lost" };
          return {
            kind: "success",
            result: { object, idempotent_replayed: false },
            receipt: { field: "id", value: object.id, observedAt: new Date().toISOString() },
          };
        },
        noun: "The widget",
        did: "created",
        context,
      }),
  };
  const server = createMcpServer({ name: "widget-server", version: "0", tools: [tool] });
  const session = await connectReference(new DirectTransport((message) => server.handle(message)));
  cleanups.push(() => session.close());
  return { name: "hardened server", session, charges: () => made.size };
}

type Builder = (options?: RigOptions) => Promise<Rig>;
const RIGS: ReadonlyArray<readonly [string, Builder, string]> = [
  ["stdio runtime", stdioRig, "create_charge"],
  ["HTTP runtime", httpRig, "create_charge"],
  ["hardened server", kitRig, "create-widget"],
];

// ---------------------------------------------------------------------------------------------

describe.each(RIGS)("the official MCP client against the %s", (_name, build, tool) => {
  const args = (rig: Rig) => (rig.name === "hardened server" ? { size: 3 } : { ...CALL });

  it("SDK-0 runs at 2025-11-25, the version the client asks for (nothing rewrites it)", async () => {
    const rig = await build();
    expect(rig.session.transport.negotiatedVersion).toBe("2025-11-25");
  });

  it("SDK-1 a re-issue after a lost reply is accepted by the SDK and hands back the one charge", async () => {
    const rig = await build();
    const first = await rig.session.call(tool, args(rig));
    expect(first.isError).not.toBe(true);
    expect(first.structuredContent).toBeDefined();
    // The client's timeout fired as the reply arrived: it cancels and sends the same call again.
    await rig.session.cancelLatest();
    const repeat = await rig.session.call(tool, args(rig));
    expect(repeat.isError).not.toBe(true);
    expect(repeat.structuredContent).toEqual(first.structuredContent);
    expect(repeat._meta?.[REPEAT_META_KEY]).toMatchObject({ repeat_of_earlier_call: true });
    expect(rig.charges()).toBe(1);
  });

  it("SDK-2 the same operation ID again, with no kept result, is no SDK error: isError true, no structured content, one charge", async () => {
    const rig = await build();
    const operationArgs =
      rig.name === "hardened server" ? { ...args(rig), operation_id: "OP-SDK-2" } : args(rig);
    const meta = rig.name === "hardened server" ? {} : { idempotencyKey: "OP-SDK-2" };
    const first = await rig.session.call(tool, operationArgs, meta);
    expect(first.isError).not.toBe(true);
    const repeat = await rig.session.call(tool, operationArgs, meta);
    expect(repeat.isError).toBe(true);
    expect(repeat.structuredContent).toBeUndefined();
    expect(repeat._meta?.[REPEAT_META_KEY]).toMatchObject({
      operation_id: "OP-SDK-2",
      repeat_of_earlier_call: true,
    });
    expect(textOf(repeat)).toContain("The action itself succeeded");
    expect(textOf(repeat)).toContain("Do not send it again unless you want it done a second time");
    expect(rig.charges()).toBe(1);
  });

  it("SDK-3 an uncertain answer is no SDK error: the agent reads the refusal and the resolve commands; one charge", async () => {
    const rig = await build({ lose: true });
    const answer = await rig.session.call(tool, args(rig));
    expect(rig.charges()).toBe(1);
    expect(answer.isError).toBe(true);
    // Nothing structured for a tool that declares a schema; the payload is in _meta.
    expect(answer.structuredContent).toBeUndefined();
    expect(answerOf(answer)).toMatchObject({ code: "retrysafe.uncertain" });
    const words = textOf(answer);
    expect(words).toContain("retrysafe ops resolve");
    expect(words).toContain("new operation ID");
    // And a retry stays blocked, still without an SDK error. (The stdio runtime ends with the
    // wrapped server, so there is nobody left to ask.)
    if (rig.name !== "stdio runtime") {
      const again = await rig.session.call(tool, args(rig));
      expect(again.isError).toBe(true);
      expect(again.structuredContent).toBeUndefined();
      expect(rig.charges()).toBe(1);
    }
  });

  it("SDK-4 a tool with no output schema still gets structured content on RetrySafe's own answers", async () => {
    const rig = await build({ lose: true, noSchema: true });
    const answer = await rig.session.call(tool, args(rig));
    expect(rig.charges()).toBe(1);
    expect(answer.isError).toBe(true);
    expect(answer.structuredContent).toMatchObject({ code: "retrysafe.uncertain" });
    expect(answerOf(answer)).toEqual(answer.structuredContent);
  });
});

describe("the official MCP client and a tool that declares no output schema", () => {
  it("SDK-4b a repeat with no kept result is a plain success when the runtime knows there is no schema", async () => {
    for (const build of [stdioRig, httpRig]) {
      const rig = await build({ noSchema: true });
      const meta = { idempotencyKey: "OP-SDK-4B" };
      await rig.session.call("create_charge", { ...CALL }, meta);
      const repeat = await rig.session.call("create_charge", { ...CALL }, meta);
      expect(repeat.isError).not.toBe(true);
      expect(repeat._meta?.[REPEAT_META_KEY]).toMatchObject({ repeat_of_earlier_call: true });
      expect(rig.charges()).toBe(1);
    }
  });
});

describe("the official MCP client and an HTTP runtime that restarted", () => {
  it("SDK-5 a runtime restarted while the client kept its session and its schemas, with no listing since, causes no SDK error", async () => {
    const base = await startHttpRig({ lose: true });
    const first = await base.start(0);
    const port = first.port;
    const session = await connectReference(httpTransport(first.url));
    cleanups.push(() => session.close());

    // Before the restart: one completed call under an ID.
    const meta = { idempotencyKey: "OP-SDK-5" };
    // The first call's reply is lost: uncertain, one charge. Settle nothing; the ID stays blocked.
    const lost = await session.call("create_charge", { ...CALL }, meta);
    expect(lost.isError).toBe(true);
    expect(base.charges()).toBe(1);

    // The runtime restarts on the same port and the same ledger. The client keeps its session
    // and its cached schemas, and sends no new listing.
    await first.stop();
    const second = await base.start(port);
    cleanups.push(() => second.stop());

    // A blocked call from before the restart: the runtime has not seen the tool listed.
    const blocked = await session.call("create_charge", { ...CALL }, meta);
    expect(blocked.isError).toBe(true);
    expect(blocked.structuredContent).toBeUndefined();
    expect(answerOf(blocked)).toMatchObject({ code: "retrysafe.uncertain" });
    expect(base.charges()).toBe(1);

    // A fresh call goes through and is accepted; then the same ID again has no kept result, and
    // the runtime, which does not know the schema, answers with an error and no structured content.
    const fresh = await session.call("create_charge", { ...CALL }, { idempotencyKey: "OP-SDK-5B" });
    expect(fresh.isError).not.toBe(true);
    expect(fresh.structuredContent).toMatchObject({ id: "ch_2" });
    const repeat = await session.call(
      "create_charge",
      { ...CALL },
      { idempotencyKey: "OP-SDK-5B" },
    );
    expect(repeat.isError).toBe(true);
    expect(repeat.structuredContent).toBeUndefined();
    expect(repeat._meta?.[REPEAT_META_KEY]).toMatchObject({ repeat_of_earlier_call: true });
    expect(base.charges()).toBe(2);
  });
});
