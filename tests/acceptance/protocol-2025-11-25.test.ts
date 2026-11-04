/**
 * The hardened servers and both runtimes accept MCP 2025-11-25
 * as well as 2026-07-28, so the official TypeScript client (`@modelcontextprotocol/sdk` 1.32.1,
 * which knows versions up to 2025-11-25) connects to them with no help. These tests use that
 * client for real. Nothing rewrites the version it is told at `initialize`.
 *
 *   P-A  the client connects to each hardened server (Stripe, Resend, against their fake APIs)
 *        and lists its tools
 *   P-B  it connects through the stdio runtime and the HTTP runtime, each in front of a hardened
 *        server and in front of a plain server built with the official SDK's server
 *   P-C  a lost reply, then the client calling again with the same operation ID (tool argument or
 *        `_meta.idempotencyKey`): exactly one effect at the provider, through each hardened server
 *        and each runtime
 *   P-D  every RetrySafe answer the client sees (uncertain, blocked, repeat with and without a
 *        kept result) passes the client's own output-schema checks
 *   P-E  a client that asks for 2026-07-28 still gets 2026-07-28
 *   P-F  a client that asks for a version nobody knows gets 2026-07-28
 *   P-G  the HTTP runtime carries a 2025-11-25 session: the protocol header and the session id on
 *        every request, and the session's GET stream and DELETE
 *   P-H  the official client's own stdio transport starts the BUILT Stripe and Resend server
 *        binaries: 2025-11-25, a lost reply, then the same ID: one effect and the kept result
 *   P-I  "URL elicitation required" (-32042) through the stdio runtime (the CLI's run command):
 *        the client sees the link, the retry with the same ID pays once; on a re-send of an
 *        uncertain call it stays blocked and the link is still shown
 *
 * P-B and P-C put each hardened server (Stripe and Resend) behind each runtime, with the reply
 * lost twice behind the server so the runtime itself sees an uncertain answer. The session-level
 * cases of the HTTP runtime (an ended session, questions during a call, resumed streams) are in
 * protocol-2025-11-25-http.test.ts.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  type CallToolResult,
  UrlElicitationRequiredError,
} from "@modelcontextprotocol/sdk/types.js";
import { ANSWER_META_KEY, openLedger, REPEAT_META_KEY, replayStrategy } from "@retrysafe/core";
import { loadProfile } from "@retrysafe/profiles";
import { type HttpProxy, startHttpProxy, startStdioProxy } from "@retrysafe/proxy";
import {
  createMcpServer,
  createServerGuard,
  intentArguments,
  loadHardenedProfile,
  type McpServer,
  OPERATION_ID_ARGUMENT,
  openServerLedger,
  runGuarded,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  serveStdio,
  type ToolDefinition,
} from "@retrysafe/sdk";
import { afterEach, describe, expect, it } from "vitest";
import { startFakeHttpUpstream } from "../../packages/proxy/test/http-upstream.ts";
import { nodeArgsFor } from "../../packages/sdk/test/support/child.ts";
import { createResendServer } from "../../packages/servers/resend/src/index.ts";
import { startFakeResend } from "../../packages/servers/resend/test/fake-resend.ts";
import { createStripeServer } from "../../packages/servers/stripe/src/index.ts";
import { startFakeStripe } from "../../packages/servers/stripe/test/fake-stripe.ts";
import {
  connectReference,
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

function textOf(result: CallToolResult): string {
  return (result.content as Array<{ text?: string }>).map((item) => item.text ?? "").join("\n");
}

function answerOf(result: CallToolResult): Record<string, unknown> | undefined {
  return result._meta?.[ANSWER_META_KEY] as Record<string, unknown> | undefined;
}

const PLAIN = fileURLToPath(new URL("./helpers/sdk-plain-server.mjs", import.meta.url));
const SCHEMA_CHARGE = fileURLToPath(new URL("./helpers/schema-charge-server.mjs", import.meta.url));
const STRIPE_BIN = fileURLToPath(
  new URL("../../packages/servers/stripe/src/bin.ts", import.meta.url),
);
const RESEND_BIN = fileURLToPath(
  new URL("../../packages/servers/resend/src/bin.ts", import.meta.url),
);
const BUILT_BINS = {
  stripe: fileURLToPath(new URL("../../packages/servers/stripe/dist/bin.js", import.meta.url)),
  resend: fileURLToPath(new URL("../../packages/servers/resend/dist/bin.js", import.meta.url)),
} as const;
const CHARGE = { amount: 500, currency: "usd" } as const;
const INTENT = { amount: 700, currency: "usd" } as const;
const EMAIL = {
  from: "Shop <orders@example.com>",
  to: "buyer@example.com",
  subject: "Your order",
  text: "Thanks for your order.",
} as const;
const LATEST = "2026-07-28";
const OLDER = "2025-11-25";

// ---------------------------------------------------------------------------------------------
// Hardened servers, in process, against their fake provider APIs, over the stdio wire.

interface HardenedRig {
  readonly session: ReferenceSession;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  /** How many effects the provider made. */
  effects(): number;
  /** The id of the first effect. */
  firstEffectId(): string | undefined;
}

async function serveKit(server: McpServer): Promise<ReferenceSession> {
  const input = new PassThrough();
  const output = new PassThrough();
  const served = serveStdio(server, { input, output });
  const session = await connectReference(new StreamTransport(input, output));
  cleanups.push(async () => {
    await session.close();
    input.end();
    await served;
  });
  return session;
}

async function hardenedRig(kind: "stripe" | "resend"): Promise<HardenedRig> {
  const ledgerPath = join(tempDir("retrysafe-p-"), "ledger.db");
  if (kind === "stripe") {
    const fake = await startFakeStripe();
    cleanups.push(() => fake.close());
    fake.faults.push({ kind: "drop-response", commit: true });
    fake.faults.push({ kind: "drop-response", commit: true });
    const running = createStripeServer({ apiKey: fake.apiKey, baseUrl: fake.url, ledgerPath });
    cleanups.push(() => running.close());
    const session = await serveKit(running.server);
    return {
      session,
      tool: "create-payment-intent",
      args: { ...INTENT },
      effects: () => fake.count("create-payment-intent"),
      firstEffectId: () => fake.provider.effects()[0]?.id,
    };
  }
  const fake = await startFakeResend();
  cleanups.push(() => fake.close());
  fake.faults.push({ kind: "drop-response", commit: true });
  fake.faults.push({ kind: "drop-response", commit: true });
  // The list does not show the email yet, so only sending the same key again can find it.
  fake.listMode = "lag";
  const running = createResendServer({ apiKey: fake.apiKey, baseUrl: fake.url, ledgerPath });
  cleanups.push(() => running.close());
  const session = await serveKit(running.server);
  return {
    session,
    tool: "send-email",
    args: { ...EMAIL },
    effects: () => fake.emailCount,
    firstEffectId: () => fake.provider.effects()[0]?.id,
  };
}

describe("P-A the official client connects to each hardened server", () => {
  it.each([
    [
      "Stripe",
      "stripe",
      ["create-refund", "create-payment-intent", "create-customer", "get-refund", "list-events"],
    ],
    ["Resend", "resend", ["send-email", "list-emails", "get-email"]],
  ] as const)("P-A %s: connects at 2025-11-25 and lists its tools", async (_name, kind, tools) => {
    const rig = await hardenedRig(kind);
    expect(rig.session.transport.negotiatedVersion).toBe(OLDER);
    const listed = await rig.session.client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toEqual(tools);
  });
});

describe("P-C a lost reply, then the same operation ID again: one effect, through each hardened server", () => {
  it.each(["stripe", "resend"] as const)(
    "P-C %s: the operation ID as a tool argument",
    async (kind) => {
      const rig = await hardenedRig(kind);
      // The reply is lost, and lost again when the server asks the provider with the same key.
      const first = await rig.session.call(rig.tool, { ...rig.args, operation_id: "OP-P-C-ARG" });
      expect(first.isError).toBe(true);
      expect(answerOf(first)).toMatchObject({ code: "retrysafe.uncertain" });
      expect(rig.effects()).toBe(1);
      const again = await rig.session.call(rig.tool, { ...rig.args, operation_id: "OP-P-C-ARG" });
      expect(again.isError).not.toBe(true);
      expect(again.structuredContent).toMatchObject({ id: rig.firstEffectId() });
      expect(rig.effects()).toBe(1);
    },
  );

  it.each(["stripe", "resend"] as const)(
    "P-C %s: the operation ID only in _meta.idempotencyKey",
    async (kind) => {
      const rig = await hardenedRig(kind);
      const meta = { idempotencyKey: "OP-P-C-META" };
      const first = await rig.session.call(rig.tool, { ...rig.args }, meta);
      expect(first.isError).toBe(true);
      expect(answerOf(first)).toMatchObject({ code: "retrysafe.uncertain" });
      expect(rig.effects()).toBe(1);
      const again = await rig.session.call(rig.tool, { ...rig.args }, meta);
      expect(again.isError).not.toBe(true);
      expect(again.structuredContent).toMatchObject({ id: rig.firstEffectId() });
      expect(rig.effects()).toBe(1);
    },
  );
});

// ---------------------------------------------------------------------------------------------
// The BUILT server binaries (packages/servers/*/dist), started by the official client's own
// stdio transport, exactly as a user's MCP client starts them. CI builds before this suite runs;
// a missing build is built here once, so the test never passes on source alone.

function ensureBuilt(): void {
  if (existsSync(BUILT_BINS.stripe) && existsSync(BUILT_BINS.resend)) return;
  execFileSync(
    "pnpm",
    [
      "--filter",
      "@retrysafe/server-stripe...",
      "--filter",
      "@retrysafe/server-resend...",
      "run",
      "build",
    ],
    { cwd: fileURLToPath(new URL("../..", import.meta.url)), stdio: "ignore" },
  );
}

describe("P-H the official client's own stdio transport against the built server binaries", () => {
  it.each([
    ["Stripe", "stripe", "operation ID as a tool argument"],
    ["Stripe", "stripe", "operation ID in _meta.idempotencyKey"],
    ["Resend", "resend", "operation ID as a tool argument"],
    ["Resend", "resend", "operation ID in _meta.idempotencyKey"],
  ] as const)(
    "P-H %s: connects at 2025-11-25; a lost reply, then the same ID (%s): one effect, and the kept result",
    async (_name, kind, how) => {
      ensureBuilt();
      const provider = await lossyProvider(kind);
      const dir = tempDir(`retrysafe-p-h-${kind}-`);
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [BUILT_BINS[kind]],
        env: {
          ...(process.env as Record<string, string>),
          ...provider.env,
          RETRYSAFE_LEDGER: join(dir, "ledger.db"),
        },
        stderr: "ignore",
      });
      const session = await connectReference(transport as unknown as Transport);
      cleanups.push(() => session.close());
      expect(session.transport.negotiatedVersion).toBe(OLDER);
      const inArgs = how === "operation ID as a tool argument";
      const args = inArgs ? { ...provider.args, operation_id: "OP-P-H" } : { ...provider.args };
      const meta = inArgs ? {} : { idempotencyKey: "OP-P-H" };
      const first = await session.call(provider.tool, args, meta);
      expect(first.isError).toBe(true);
      expect(answerOf(first)).toMatchObject({ code: "retrysafe.uncertain" });
      expect(provider.effects()).toBe(1);
      const again = await session.call(provider.tool, args, meta);
      expect(again.isError).not.toBe(true);
      expect(again.structuredContent).toMatchObject({ id: provider.firstEffectId() });
      expect(provider.effects()).toBe(1);
    },
  );
});

// ---------------------------------------------------------------------------------------------
// A hardened server with an output schema, over the stdio wire. The two hardened servers declare
// none, so this is the rig for the client's output-schema checks on a hardened server.

interface Rig {
  readonly name: string;
  readonly session: ReferenceSession;
  readonly tool: string;
  /** How many charges the provider made. */
  charges(): number;
  /** The operation ID goes in the tool argument (true) or in `_meta.idempotencyKey` (false). */
  readonly idInArguments: boolean;
}

async function kitSchemaRig(options: { lose?: boolean } = {}): Promise<Rig> {
  const dir = tempDir("retrysafe-p-kit-");
  const opened = openServerLedger(join(dir, "ledger.db"));
  cleanups.push(() => opened.close());
  const guard = createServerGuard(opened.ledger, "widget-server");
  const profile = loadHardenedProfile("stripe", "payment_intents.create", {
    toolName: "create-widget",
  });
  /** The provider: one widget per idempotency key. */
  const made = new Map<string, { id: string; size: number }>();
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
  const session = await serveKit(
    createMcpServer({ name: "widget-server", version: "0", tools: [tool] }),
  );
  return {
    name: "hardened server",
    session,
    tool: "create-widget",
    charges: () => made.size,
    idInArguments: true,
  };
}

// ---------------------------------------------------------------------------------------------
// The runtimes in front of a plain server built with the official SDK's server.

function waitForPort(child: ChildProcess): Promise<number> {
  return new Promise((ok, fail) => {
    if (child.stdout === null) {
      fail(new Error("no stdout"));
      return;
    }
    createInterface({ input: child.stdout }).on("line", (line) => {
      const match = /^PORT (\d+)$/.exec(line);
      if (match?.[1] !== undefined) ok(Number(match[1]));
    });
    child.once("exit", (code) => fail(new Error(`the plain server exited (${code})`)));
  });
}

function chargeCount(dir: string): number {
  const file = join(dir, "charges.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
}

function recordedRequests(dir: string): Array<{
  method: string;
  headers: Record<string, string | undefined>;
  body?: { method?: string };
}> {
  const file = join(dir, "requests.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function plainStdioRig(options: { lose?: boolean } = {}): Promise<Rig> {
  const dir = tempDir("retrysafe-p-stdio-");
  const input = new PassThrough();
  const output = new PassThrough();
  const proxy = await startStdioProxy({
    command: process.execPath,
    args: [PLAIN, dir, "stdio", ...(options.lose === true ? ["lose"] : [])],
    ledgerPath: join(dir, "ledger.db"),
    serverId: "sdk-plain-stdio",
    input,
    output,
    childStderr: "ignore",
    callTimeoutMs: 500,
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
    tool: "create_charge",
    charges: () => chargeCount(dir),
    idInArguments: false,
  };
}

interface PlainHttp {
  readonly dir: string;
  readonly proxy: HttpProxy;
  readonly rig: Rig;
}

async function plainHttpRig(options: { lose?: boolean } = {}): Promise<PlainHttp> {
  const dir = tempDir("retrysafe-p-http-");
  const child = spawn(
    process.execPath,
    [PLAIN, dir, "http", ...(options.lose === true ? ["lose"] : [])],
    {
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  cleanups.push(() => {
    child.kill();
  });
  const port = await waitForPort(child);
  const proxy = await startHttpProxy({
    upstreamUrl: `http://127.0.0.1:${port}/mcp`,
    listen: { port: 0 },
    ledgerPath: join(dir, "ledger.db"),
    serverId: "sdk-plain-http",
    callTimeoutMs: 500,
    shutdownGraceMs: 2_000,
  });
  cleanups.push(() => proxy.stop());
  const session = await connectReference(httpTransport(proxy.url));
  cleanups.push(() => session.close());
  return {
    dir,
    proxy,
    rig: {
      name: "HTTP runtime",
      session,
      tool: "create_charge",
      charges: () => chargeCount(dir),
      idInArguments: false,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The runtimes in front of a hardened server. Hardened servers speak stdio, so for HTTP a small
// adapter hands each POST to the server's own `handle`.

type HardenedKind = "stripe" | "resend";

/**
 * A fake provider for a hardened server, with the reply lost twice on the way back: once for the
 * server's first send and once for its own re-send with the same key. The server then answers
 * "may or may not have happened", so a runtime in front of it sees an uncertain answer.
 */
async function lossyProvider(kind: HardenedKind): Promise<{
  readonly env: Record<string, string>;
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  effects(): number;
  firstEffectId(): string | undefined;
}> {
  if (kind === "stripe") {
    const fake = await startFakeStripe();
    cleanups.push(() => fake.close());
    fake.faults.push({ kind: "drop-response", commit: true });
    fake.faults.push({ kind: "drop-response", commit: true });
    return {
      env: { STRIPE_SECRET_KEY: fake.apiKey, STRIPE_BASE_URL: fake.url },
      apiKey: fake.apiKey,
      baseUrl: fake.url,
      tool: "create-payment-intent",
      args: { ...INTENT },
      effects: () => fake.count("create-payment-intent"),
      firstEffectId: () => fake.provider.effects()[0]?.id,
    };
  }
  const fake = await startFakeResend();
  cleanups.push(() => fake.close());
  fake.faults.push({ kind: "drop-response", commit: true });
  fake.faults.push({ kind: "drop-response", commit: true });
  // The list does not show the email yet, so only sending the same key again can find it.
  fake.listMode = "lag";
  return {
    env: { RESEND_API_KEY: fake.apiKey, RESEND_BASE_URL: fake.url },
    apiKey: fake.apiKey,
    baseUrl: fake.url,
    tool: "send-email",
    args: { ...EMAIL },
    effects: () => fake.emailCount,
    firstEffectId: () => fake.provider.effects()[0]?.id,
  };
}

async function hardenedBehindStdioRuntime(kind: HardenedKind): Promise<HardenedRig> {
  const provider = await lossyProvider(kind);
  const dir = tempDir(`retrysafe-p-${kind}-stdio-`);
  const input = new PassThrough();
  const output = new PassThrough();
  const proxy = await startStdioProxy({
    command: process.execPath,
    args: nodeArgsFor(kind === "stripe" ? STRIPE_BIN : RESEND_BIN),
    env: {
      ...process.env,
      ...provider.env,
      RETRYSAFE_LEDGER: join(dir, "server-ledger.db"),
    },
    ledgerPath: join(dir, "runtime-ledger.db"),
    serverId: `${kind}-behind-stdio`,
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
    session,
    tool: provider.tool,
    args: provider.args,
    effects: provider.effects,
    firstEffectId: provider.firstEffectId,
  };
}

async function hardenedBehindHttpRuntime(kind: HardenedKind): Promise<HardenedRig> {
  const provider = await lossyProvider(kind);
  const dir = tempDir(`retrysafe-p-${kind}-http-`);
  const ledgerPath = join(dir, "server-ledger.db");
  const running =
    kind === "stripe"
      ? createStripeServer({ apiKey: provider.apiKey, baseUrl: provider.baseUrl, ledgerPath })
      : createResendServer({ apiKey: provider.apiKey, baseUrl: provider.baseUrl, ledgerPath });
  cleanups.push(() => running.close());
  const connection = running.server.connect();
  const adapter = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      void connection.handle(JSON.parse(Buffer.concat(chunks).toString("utf8"))).then((reply) => {
        if (reply === undefined) {
          res.writeHead(202).end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(reply));
      });
    });
  });
  await new Promise<void>((ok) => adapter.listen({ host: "127.0.0.1", port: 0 }, ok));
  cleanups.push(async () => {
    adapter.closeAllConnections();
    await new Promise<void>((ok) => adapter.close(() => ok()));
  });
  const proxy = await startHttpProxy({
    upstreamUrl: `http://127.0.0.1:${(adapter.address() as AddressInfo).port}/mcp`,
    listen: { port: 0 },
    ledgerPath: join(dir, "runtime-ledger.db"),
    serverId: `${kind}-behind-http`,
    shutdownGraceMs: 2_000,
  });
  cleanups.push(() => proxy.stop());
  const session = await connectReference(httpTransport(proxy.url));
  cleanups.push(() => session.close());
  return {
    session,
    tool: provider.tool,
    args: provider.args,
    effects: provider.effects,
    firstEffectId: provider.firstEffectId,
  };
}

describe.each([
  ["stdio runtime", "Stripe", "stripe"],
  ["HTTP runtime", "Stripe", "stripe"],
  ["stdio runtime", "Resend", "resend"],
  ["HTTP runtime", "Resend", "resend"],
] as const)("P-B and P-C the %s in front of the hardened %s server", (runtime, _server, kind) => {
  const build = () =>
    runtime === "stdio runtime"
      ? hardenedBehindStdioRuntime(kind)
      : hardenedBehindHttpRuntime(kind);

  it("P-B connects at 2025-11-25 and lists the hardened tools", async () => {
    const rig = await build();
    expect(rig.session.transport.negotiatedVersion).toBe(OLDER);
    const listed = await rig.session.client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toContain(rig.tool);
  });

  it("P-C the reply is lost twice behind the server, so the runtime sees an uncertain answer; the same operation ID again is blocked: one effect", async () => {
    const rig = await build();
    const meta = { idempotencyKey: "OP-P-C-RUNTIME" };
    const first = await rig.session.call(rig.tool, { ...rig.args }, meta);
    // The server could not tell, so neither can the runtime: its own uncertain answer, which
    // passes on the server's known reason code.
    expect(first.isError).toBe(true);
    expect(answerOf(first)).toMatchObject({
      code: "retrysafe.uncertain",
      operation_id: "OP-P-C-RUNTIME",
      server_reason_code: "retrysafe.uncertain",
    });
    expect(rig.effects()).toBe(1);
    // The runtime has no key carrier for this tool, so it never sends the call again: blocked
    // until someone checks (README, "the plain wrap command").
    const again = await rig.session.call(rig.tool, { ...rig.args }, meta);
    expect(again.isError).toBe(true);
    expect(answerOf(again)).toMatchObject({
      code: "retrysafe.uncertain",
      operation_id: "OP-P-C-RUNTIME",
    });
    expect(textOf(again)).toContain("retrysafe ops resolve OP-P-C-RUNTIME");
    expect(rig.effects()).toBe(1);
  });
});

const PLAIN_RIGS = [
  ["stdio runtime", plainStdioRig],
  ["HTTP runtime", async (options?: { lose?: boolean }) => (await plainHttpRig(options)).rig],
] as const;

describe.each(PLAIN_RIGS)(
  "P-B P-C P-D the %s in front of a plain server built with the official SDK",
  (_name, build) => {
    const args = { ...CHARGE };

    it("P-B connects at 2025-11-25, lists the tool and makes one charge", async () => {
      const rig = await build();
      expect(rig.session.transport.negotiatedVersion).toBe(OLDER);
      const listed = await rig.session.client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(["create_charge"]);
      const made = await rig.session.call(rig.tool, args);
      expect(made.isError).not.toBe(true);
      expect(made.structuredContent).toMatchObject({ id: "ch_1", amount: 500 });
      expect(rig.charges()).toBe(1);
    });

    it("P-C a lost reply, then the same _meta.idempotencyKey again: one charge", async () => {
      const rig = await build({ lose: true });
      const meta = { idempotencyKey: "OP-P-C-PLAIN" };
      const first = await rig.session.call(rig.tool, args, meta);
      expect(rig.charges()).toBe(1);
      // P-D uncertain: no SDK error, an error result with no structured content
      expect(first.isError).toBe(true);
      expect(first.structuredContent).toBeUndefined();
      expect(answerOf(first)).toMatchObject({ code: "retrysafe.uncertain" });
      const again = await rig.session.call(rig.tool, args, meta);
      // P-D blocked: the same
      expect(again.isError).toBe(true);
      expect(again.structuredContent).toBeUndefined();
      expect(textOf(again)).toContain("retrysafe ops resolve");
      expect(rig.charges()).toBe(1);
    });

    it("P-D a repeat with a kept result hands back the one charge, marked; a repeat of the ID without one is refused in words", async () => {
      const rig = await build();
      const first = await rig.session.call(rig.tool, args);
      expect(first.isError).not.toBe(true);
      // The client's timeout fired as the reply arrived: it cancels and sends the same call again.
      await rig.session.cancelLatest();
      const kept = await rig.session.call(rig.tool, args);
      expect(kept.isError).not.toBe(true);
      expect(kept.structuredContent).toEqual(first.structuredContent);
      expect(kept._meta?.[REPEAT_META_KEY]).toMatchObject({ repeat_of_earlier_call: true });
      expect(rig.charges()).toBe(1);

      const meta = { idempotencyKey: "OP-P-D-REPEAT" };
      const second = await rig.session.call(rig.tool, { ...args, amount: 600 }, meta);
      expect(second.isError).not.toBe(true);
      expect(rig.charges()).toBe(2);
      const without = await rig.session.call(rig.tool, { ...args, amount: 600 }, meta);
      expect(without.isError).toBe(true);
      expect(without.structuredContent).toBeUndefined();
      expect(without._meta?.[REPEAT_META_KEY]).toMatchObject({
        operation_id: "OP-P-D-REPEAT",
        repeat_of_earlier_call: true,
      });
      expect(textOf(without)).toContain("The action itself succeeded");
      expect(rig.charges()).toBe(2);
    });
  },
);

describe("P-C P-D the hardened server kit with an output schema, over the stdio wire", () => {
  it("P-C a lost reply, then the same operation ID again: one widget", async () => {
    const rig = await kitSchemaRig({ lose: true });
    expect(rig.session.transport.negotiatedVersion).toBe(OLDER);
    const first = await rig.session.call(rig.tool, { size: 3, operation_id: "OP-P-C-KIT" });
    expect(first.isError).toBe(true);
    expect(answerOf(first)).toMatchObject({ code: "retrysafe.uncertain" });
    const again = await rig.session.call(rig.tool, { size: 3, operation_id: "OP-P-C-KIT" });
    expect(again.isError).toBe(true);
    expect(rig.charges()).toBe(1);
  });

  it("P-D uncertain, blocked and repeat answers all pass the client's output-schema checks", async () => {
    const lost = await kitSchemaRig({ lose: true });
    const uncertain = await lost.session.call(lost.tool, { size: 3 });
    expect(uncertain.isError).toBe(true);
    expect(uncertain.structuredContent).toBeUndefined();
    const blocked = await lost.session.call(lost.tool, { size: 3 });
    expect(blocked.isError).toBe(true);
    expect(blocked.structuredContent).toBeUndefined();

    const ok = await kitSchemaRig();
    const first = await ok.session.call(ok.tool, { size: 3, operation_id: "OP-P-D-KIT" });
    expect(first.isError).not.toBe(true);
    expect(first.structuredContent).toMatchObject({ id: "wid_1", operation_id: "OP-P-D-KIT" });
    // The same ID again after the reply was delivered: no kept result, refused in words.
    const without = await ok.session.call(ok.tool, { size: 3, operation_id: "OP-P-D-KIT" });
    expect(without.isError).toBe(true);
    expect(without.structuredContent).toBeUndefined();
    expect(without._meta?.[REPEAT_META_KEY]).toMatchObject({ repeat_of_earlier_call: true });
    // The client cancels a reply it is about to discard, and sends the call again: the kept result.
    const second = await ok.session.call(ok.tool, { size: 4, operation_id: "OP-P-D-KIT-2" });
    expect(second.isError).not.toBe(true);
    await ok.session.cancelLatest();
    const kept = await ok.session.call(ok.tool, { size: 4, operation_id: "OP-P-D-KIT-2" });
    expect(kept.isError).not.toBe(true);
    expect(kept.structuredContent).toEqual(second.structuredContent);
    expect(kept._meta?.[REPEAT_META_KEY]).toMatchObject({ repeat_of_earlier_call: true });
    expect(ok.charges()).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------
// Version negotiation, asked directly.

function initializeMessage(version: string | undefined): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      ...(version === undefined ? {} : { protocolVersion: version }),
      capabilities: {},
      clientInfo: { name: "raw", version: "0" },
      _meta: {},
    },
  };
}

function versionOf(reply: unknown): unknown {
  return (reply as { result?: { protocolVersion?: unknown } }).result?.protocolVersion;
}

const REQUESTS: ReadonlyArray<readonly [string, string | undefined, string]> = [
  ["asks for 2026-07-28", LATEST, LATEST],
  ["asks for 2025-11-25", OLDER, OLDER],
  ["asks for a version nobody knows", "2099-01-01", LATEST],
  ["asks for an older version the servers do not speak", "2025-06-18", OLDER],
  ["asks for 2024-11-05, older still", "2024-11-05", OLDER],
  ["asks for a version between the two", "2026-01-01", LATEST],
  ["names no version", undefined, LATEST],
];

describe("P-E P-F version negotiation", () => {
  it("lists exactly the two supported versions, newest first", () => {
    expect([...SUPPORTED_MCP_PROTOCOL_VERSIONS]).toEqual([LATEST, OLDER]);
  });

  describe.each(REQUESTS)("a client that %s", (_label, requested, expected) => {
    it("gets the right version from each hardened server", async () => {
      const dir = tempDir("retrysafe-p-neg-");
      const stripe = await startFakeStripe();
      const resend = await startFakeResend();
      cleanups.push(() => stripe.close());
      cleanups.push(() => resend.close());
      const servers = [
        createStripeServer({
          apiKey: stripe.apiKey,
          baseUrl: stripe.url,
          ledgerPath: join(dir, "s.db"),
        }),
        createResendServer({
          apiKey: resend.apiKey,
          baseUrl: resend.url,
          ledgerPath: join(dir, "r.db"),
        }),
      ];
      for (const server of servers) {
        cleanups.push(() => server.close());
        expect(versionOf(await server.server.handle(initializeMessage(requested)))).toBe(expected);
      }
    });

    it("gets the right version over the stdio wire of a hardened server, and from the stdio runtime", async () => {
      // A hardened server's own wire.
      const stripe = await startFakeStripe();
      cleanups.push(() => stripe.close());
      const running = createStripeServer({
        apiKey: stripe.apiKey,
        baseUrl: stripe.url,
        ledgerPath: join(tempDir("retrysafe-p-neg-w-"), "ledger.db"),
      });
      cleanups.push(() => running.close());
      const wireIn = new PassThrough();
      const wireOut = new PassThrough();
      const served = serveStdio(running.server, { input: wireIn, output: wireOut });
      const firstLine = (stream: PassThrough) =>
        new Promise<unknown>((ok) =>
          createInterface({ input: stream }).once("line", (line) => ok(JSON.parse(line))),
        );
      const wireReply = firstLine(wireOut);
      wireIn.write(`${JSON.stringify(initializeMessage(requested))}\n`);
      expect(versionOf(await wireReply)).toBe(expected);
      wireIn.end();
      await served;

      // The stdio runtime in front of a server that negotiates: it passes the answer through.
      const dir = tempDir("retrysafe-p-neg-s-");
      const input = new PassThrough();
      const output = new PassThrough();
      const proxy = await startStdioProxy({
        command: process.execPath,
        args: [SCHEMA_CHARGE, dir],
        ledgerPath: join(dir, "ledger.db"),
        serverId: "schema-charge-neg",
        input,
        output,
        childStderr: "ignore",
        shutdownGraceMs: 2_000,
      });
      const proxied = firstLine(output);
      input.write(`${JSON.stringify(initializeMessage(requested))}\n`);
      expect(versionOf(await proxied)).toBe(expected);
      input.end();
      await proxy.done;
    });

    it("gets the right version through the HTTP runtime", async () => {
      const upstream = await startFakeHttpUpstream({ requireMeta: false });
      cleanups.push(() => upstream.close());
      const proxy = await startHttpProxy({
        upstreamUrl: upstream.url,
        listen: { port: 0 },
        ledgerPath: join(tempDir("retrysafe-p-neg-h-"), "ledger.db"),
        serverId: "fake-neg",
        shutdownGraceMs: 2_000,
      });
      cleanups.push(() => proxy.stop());
      const response = await fetch(proxy.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(initializeMessage(requested)),
      });
      expect(versionOf(await response.json())).toBe(expected);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// The HTTP runtime and a 2025-11-25 session.

describe("P-G the HTTP runtime carries a 2025-11-25 session", () => {
  it("P-G the protocol header and the session id reach the server on every request, and the session's GET and DELETE are relayed", async () => {
    const { dir, proxy, rig } = await plainHttpRig();
    const sessionId = (rig.session.transport.sessionId as string | undefined) ?? "";
    expect(sessionId).not.toBe("");
    await rig.session.client.listTools();
    const made = await rig.session.call(rig.tool, { ...CHARGE });
    expect(made.isError).not.toBe(true);

    // The client opens the session's stream after it initializes. Give it a moment.
    for (let i = 0; i < 100 && !recordedRequests(dir).some((r) => r.method === "GET"); i += 1) {
      await new Promise((ok) => setTimeout(ok, 20));
    }
    const seen = recordedRequests(dir);
    const afterInit = seen.filter((request) => request.body?.method !== "initialize");
    expect(afterInit.length).toBeGreaterThanOrEqual(4);
    for (const request of afterInit) {
      expect(request.headers["mcp-session-id"]).toBe(sessionId);
      expect(request.headers["mcp-protocol-version"]).toBe(OLDER);
    }
    expect(seen.some((request) => request.method === "GET")).toBe(true);
    // The guarded charge went through with the session, too.
    const charge = seen.find((request) => request.body?.method === "tools/call");
    expect(charge?.headers["mcp-session-id"]).toBe(sessionId);

    // Ending the session reaches the server. A DELETE with no session is refused, as in 2026-07-28.
    const end = await fetch(proxy.url, {
      method: "DELETE",
      headers: { "mcp-session-id": sessionId },
    });
    expect(end.status).toBeLessThan(300);
    expect(recordedRequests(dir).some((request) => request.method === "DELETE")).toBe(true);
    const bare = await fetch(proxy.url, { method: "DELETE" });
    expect(bare.status).toBe(405);
    const bareGet = await fetch(proxy.url, { method: "GET" });
    expect(bareGet.status).toBe(405);
  });
});

// ---------------------------------------------------------------------------------------------
// P-I: "URL elicitation required" (-32042) through the stdio runtime.

const CLI_BIN = fileURLToPath(new URL("../../packages/cli/dist/bin.js", import.meta.url));
const URL_SERVER = fileURLToPath(new URL("./helpers/url-elicitation-server.mjs", import.meta.url));
const RESEND_SERVER = fileURLToPath(new URL("./helpers/url-resend-server.mjs", import.meta.url));

function ensureCliBuilt(): void {
  if (existsSync(CLI_BIN)) return;
  execFileSync("pnpm", ["--filter", "retrysafe...", "run", "build"], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
    stdio: "ignore",
  });
}

function lineCount(file: string): number {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
}

function ledgerStates(ledgerPath: string): Map<string, { state: string; events: string[] }> {
  const ledger = openLedger(ledgerPath);
  try {
    const out = new Map<string, { state: string; events: string[] }>();
    for (const state of [
      "PLANNED",
      "DISPATCHED",
      "CONFIRMED",
      "FAILED_SAFE",
      "UNCERTAIN",
      "RECONCILED",
    ] as const) {
      for (const r of ledger.listByState(state)) {
        out.set(r.operationId, {
          state: r.state,
          events: ledger.events(r.operationId).map((e) => e.to),
        });
      }
    }
    return out;
  } finally {
    ledger.close();
  }
}

describe("P-I 'URL elicitation required' (-32042) through the stdio runtime", () => {
  it("P-I the official client, through the CLI's run command, sees the server's error with its link; nothing is blocked; after the user confirms, the retry with the same ID pays once (the reviewer's probeD)", async () => {
    ensureCliBuilt();
    const dir = tempDir("retrysafe-p-i-");
    const ledger = join(dir, "ledger.db");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        CLI_BIN,
        "run",
        "--ledger",
        ledger,
        "--server-id",
        "p-i",
        "--",
        process.execPath,
        URL_SERVER,
        dir,
      ],
      stderr: "ignore",
    });
    const client = new Client(
      { name: "p-i", version: "0" },
      { capabilities: { elicitation: { url: {} } } },
    );
    await client.connect(transport as unknown as Transport);
    cleanups.push(() => client.close());
    await client.listTools();
    const call = () =>
      client.callTool({
        name: "payment_confirm",
        arguments: { cartId: "cart-9" },
        _meta: { idempotencyKey: "OP-P-I" },
      });
    const first = await call().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(first).toBeInstanceOf(UrlElicitationRequiredError);
    expect((first as UrlElicitationRequiredError).code).toBe(-32042);
    expect((first as UrlElicitationRequiredError).elicitations[0]?.url).toBe(
      "https://pay.example.test/confirm?cart=cart-9",
    );
    expect(lineCount(join(dir, "charges"))).toBe(0);

    // The user finishes at the link; the client sends the call again with the same ID.
    writeFileSync(join(dir, "confirmed"), "cart-9\n");
    const second = (await call()) as CallToolResult;
    expect(second.isError).not.toBe(true);
    expect(textOf(second)).toBe("paid cart-9");
    expect(lineCount(join(dir, "charges"))).toBe(1);
    await client.close();
    expect(ledgerStates(ledger).get("OP-P-I")?.state).toBe("CONFIRMED");
  });

  it("P-I a re-send of an uncertain call that gets -32042 proves nothing about the first send: it stays blocked, and the client still gets the link", async () => {
    const dir = tempDir("retrysafe-p-i-resend-");
    const ledger = join(dir, "ledger.db");
    const input = new PassThrough();
    const output = new PassThrough();
    const proxy = await startStdioProxy({
      command: process.execPath,
      args: [RESEND_SERVER, dir],
      ledgerPath: ledger,
      serverId: "p-i-resend",
      callTimeoutMs: 300,
      profiles: {
        "resend/emails.send": loadProfile(
          fileURLToPath(new URL("../../profiles/resend/emails.send.yaml", import.meta.url)),
        ),
      },
      toolProfileMap: { send_email: "resend/emails.send" },
      keyCarriers: { send_email: { kind: "arg", name: "idempotency_key" } },
      input,
      output,
      cwd: dir,
      childStderr: "ignore",
      shutdownGraceMs: 1_000,
    });
    cleanups.push(async () => {
      input.end();
      await proxy.done;
    });
    const waiting = new Map<number, (message: Record<string, unknown>) => void>();
    createInterface({ input: output }).on("line", (text) => {
      const message = JSON.parse(text) as Record<string, unknown>;
      waiting.get(message.id as number)?.(message);
    });
    const request = (id: number, method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((ok) => {
        waiting.set(id, ok);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    const send = (id: number) =>
      request(id, "tools/call", {
        name: "send_email",
        arguments: { to: "a@example.com" },
        _meta: { idempotencyKey: "OP-P-I-RESEND" },
      });
    await request(1, "tools/list", {});

    // The first send runs, and its reply is lost; so is the runtime's own re-send: uncertain.
    writeFileSync(join(dir, "mode"), "lose");
    const lost = await send(2);
    expect(JSON.stringify(lost)).toContain("retrysafe.uncertain");
    const effectsBefore = lineCount(join(dir, "effects"));
    expect(effectsBefore).toBeGreaterThanOrEqual(1);

    // The same ID again: the re-send is answered "URL elicitation required".
    writeFileSync(join(dir, "mode"), "url");
    const refused = await send(3);
    expect(refused.id).toBe(3);
    expect(refused.error).toMatchObject({
      code: -32042,
      message: "URL elicitation required",
      data: { elicitations: [{ url: "https://pay.example.test/c" }] },
    });
    // It proves nothing about the first send: still uncertain, never "did not run".
    const op = ledgerStates(ledger).get("OP-P-I-RESEND");
    expect(op?.state).toBe("UNCERTAIN");
    expect(op?.events).not.toContain("FAILED_SAFE");
    expect(lineCount(join(dir, "effects"))).toBe(effectsBefore);
  });
});
