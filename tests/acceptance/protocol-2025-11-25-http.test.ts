/**
 * Protocol 2025-11-25 in the HTTP runtime, with the official TypeScript client 1.32.1
 * (`@modelcontextprotocol/sdk`) and an honest server built with the same SDK's server, with sessions. Nothing here rewrites what
 * either side says.
 *
 *   PX-1  an ended session: the server answers 404, the client sees the 404 and starts a new
 *         session, and the same operation ID there runs once
 *   PX-2  the same with the SDK example servers' 400 "No valid session" (sdk-plain-server.mjs)
 *   PX-3  a re-send of an uncertain operation that meets a 404 proves nothing: it stays
 *         uncertain, and the 404 is still passed to the client
 *   PX-4  a question the server asks during the call reaches the client, and its answer reaches
 *         the server: one charge, and the client gets the result
 *   PX-5  a server that ends the call's stream early with event ids is resumed by the runtime:
 *         one charge, and the client gets "charged"
 *   PX-6  a progress message reaches the client before the result
 *   PX-7  a client that takes longer to answer than the idle timeout does not make the call
 *         uncertain
 *   PX-8  an upstream stream that breaks with no event ids is uncertain, as before
 *   PX-9  the client loses the final event; it sends the call again with the same ID and gets
 *         the kept result: one charge
 *   LIMIT-HTTP-RESUME-1  no event ids reach the client on a guarded call's stream (docs/limits.md)
 *   LIMIT-HTTP-GET-1     a GET with no session id is refused with 405 (docs/limits.md)
 *   PX-10 stop does not wait for an open session stream (the official client keeps one open)
 *
 * Questions during a call, on the session stream:
 *   PX-11  a question on the SESSION stream (server.elicitInput) pauses the idle timer: answered
 *          after the idle timeout, the call is "charged", one charge, nothing uncertain
 *   PX-11b the same for sampling (server.createMessage)
 *   PX-11c two sessions whose questions have the same id do not release each other
 *   PX-11d a question in one session does not pause a call in another session
 *   PX-12  "URL elicitation required" (-32042): the client sees the server's error with its link,
 *          nothing is blocked, and the retry with the same ID pays once
 *   PX-13  the same error on a re-send of an uncertain call: it stays blocked, the link still shown
 *   LIMIT-HTTP-400-1  in a session, a 400 with any JSON-RPC error is recorded as not sent
 *   LIMIT-URL-1        a server that runs the action and then answers -32042 can have it run twice
 *   PX-14  an overall cap (callMaxMs) ends a call even while a question waits
 *   PX-15  a retry hint longer than the time limit ends the call uncertain without waiting
 *   PX-16  keep-alive comments reach the client and do not keep the call alive
 *   PX-17  a stream past 16 MB in total ends the call uncertain and closes the client's stream
 *   PX-18  once the overall cap has passed, the runtime's re-send with the same key is not sent
 *   LIMIT-HTTP-QUESTION-ID-1  two calls in one session whose server questions share an id: one
 *          answer releases both, and the unanswered call ends uncertain
 *   LIMIT-HTTP-QUESTION-HANGUP-1  the client hangs up while the server's question waits: the call
 *          ends uncertain and the same ID is blocked
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server as HttpServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryEventStore } from "@modelcontextprotocol/sdk/examples/shared/inMemoryEventStore.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  CreateMessageRequestSchema,
  ElicitRequestSchema,
  ElicitResultSchema,
  isInitializeRequest,
  ListToolsRequestSchema,
  UrlElicitationRequiredError,
} from "@modelcontextprotocol/sdk/types.js";
import { ANSWER_META_KEY, openLedger, REPEAT_META_KEY } from "@retrysafe/core";
import { loadProfile } from "@retrysafe/profiles";
import { type HttpProxy, type HttpProxyOptions, startHttpProxy } from "@retrysafe/proxy";
import { FakeProvider } from "@retrysafe/tester";
import { afterEach, describe, expect, it } from "vitest";
import { startFakeHttpUpstream } from "../../packages/proxy/test/http-upstream.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const OLDER = "2025-11-25";
const PLAIN = fileURLToPath(new URL("./helpers/sdk-plain-server.mjs", import.meta.url));
const DAY = 24 * 60 * 60 * 1000;

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function sleep(ms: number): Promise<void> {
  return new Promise((ok) => setTimeout(ok, ms));
}

function textOf(result: CallToolResult): string {
  return (result.content as Array<{ text?: string }>).map((item) => item.text ?? "").join("\n");
}

function answerOf(result: CallToolResult): Record<string, unknown> | undefined {
  return result._meta?.[ANSWER_META_KEY] as Record<string, unknown> | undefined;
}

// ---------------------------------------------------------------------------------------------
// An honest server built with the official SDK's server, with sessions, in this process.

type Handler = (
  request: { params: { _meta?: Record<string, unknown>; arguments?: Record<string, unknown> } },
  extra: {
    sendRequest: (
      request: { method: string; params: Record<string, unknown> },
      schema: typeof ElicitResultSchema,
      options?: { timeout?: number },
    ) => Promise<{ action: string }>;
    sendNotification: (notification: {
      method: string;
      params: Record<string, unknown>;
    }) => Promise<void>;
    closeSSEStream?: () => void;
  },
  charge: () => string,
  server: Server,
) => Promise<CallToolResult>;

interface SdkUpstream {
  readonly url: string;
  /** How many charges the server made. */
  charges(): number;
  /** Every request that reached the server: method, JSON-RPC method, session id, Last-Event-ID. */
  readonly log: Array<{ http: string; rpc?: string; session?: string; lastEventId?: string }>;
  /** End every session, as a server restart or an idle timeout does. */
  dropSessions(): void;
}

async function startSdkUpstream(
  handler: Handler,
  options: { resumable?: boolean; retryInterval?: number } = {},
): Promise<SdkUpstream> {
  let charges = 0;
  const log: SdkUpstream["log"] = [];
  const transports = new Map<string, StreamableHTTPServerTransport>();
  const charge = () => {
    charges += 1;
    return `ch_${charges}`;
  };
  const makeServer = () => {
    const server = new Server({ name: "honest", version: "0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "create_charge",
          inputSchema: { type: "object", properties: { amount: { type: "integer" } } },
        },
      ],
    }));
    server.setRequestHandler(CallToolRequestSchema, (request, extra) =>
      handler(request as never, extra as never, charge, server),
    );
    return server;
  };
  const readJson = async (req: IncomingMessage): Promise<unknown> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    return text === "" ? undefined : JSON.parse(text);
  };
  const http: HttpServer = createServer(async (req, res) => {
    const body = req.method === "POST" ? await readJson(req) : undefined;
    const rpc = (body as { method?: string } | undefined)?.method;
    const session = req.headers["mcp-session-id"] as string | undefined;
    log.push({
      http: req.method ?? "",
      ...(rpc === undefined ? {} : { rpc }),
      ...(session === undefined ? {} : { session }),
      ...(req.headers["last-event-id"] === undefined
        ? {}
        : { lastEventId: String(req.headers["last-event-id"]) }),
    });
    let transport = session === undefined ? undefined : transports.get(session);
    if (session !== undefined && transport === undefined) {
      // 2025-11-25: a session the server ended MUST get 404.
      res.writeHead(404, { "content-type": "application/json", "x-session-ended": "yes" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: "Session not found" },
        }),
      );
      return;
    }
    if (transport === undefined) {
      if (req.method !== "POST" || !isInitializeRequest(body)) {
        res.writeHead(400).end();
        return;
      }
      const created: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          transports.set(id, created);
        },
        ...(options.resumable === true
          ? {
              eventStore: new InMemoryEventStore(),
              retryInterval: options.retryInterval ?? 50,
            }
          : {}),
      });
      transport = created;
      await makeServer().connect(created as unknown as Transport);
    }
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>((ok) => http.listen({ host: "127.0.0.1", port: 0 }, ok));
  cleanups.push(async () => {
    for (const transport of transports.values()) await transport.close().catch(() => undefined);
    http.closeAllConnections();
    await new Promise<void>((ok) => http.close(() => ok()));
  });
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
    charges: () => charges,
    log,
    dropSessions: () => transports.clear(),
  };
}

async function startProxy(
  upstreamUrl: string,
  extra: Partial<HttpProxyOptions> = {},
): Promise<HttpProxy & { readonly ledger: string }> {
  const ledger = join(tempDir("retrysafe-px-"), "ledger.db");
  const proxy = await startHttpProxy({
    upstreamUrl,
    listen: { port: 0 },
    ledgerPath: ledger,
    serverId: "px",
    callTimeoutMs: 2_000,
    shutdownGraceMs: 2_000,
    ...extra,
  });
  cleanups.push(() => proxy.stop());
  return Object.assign(proxy, { ledger });
}

interface Connected {
  readonly client: Client;
  readonly transport: StreamableHTTPClientTransport;
  /** How many times the server asked the client a question. */
  asked(): number;
}

async function connect(
  url: string,
  options: {
    answerAfterMs?: number;
    fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  } = {},
): Promise<Connected> {
  let asked = 0;
  const client = new Client(
    { name: "px-client", version: "0" },
    { capabilities: { elicitation: { form: {}, url: {} }, sampling: {} } },
  );
  client.setRequestHandler(ElicitRequestSchema, async () => {
    asked += 1;
    if (options.answerAfterMs !== undefined) await sleep(options.answerAfterMs);
    return { action: "accept", content: { ok: true } };
  });
  client.setRequestHandler(CreateMessageRequestSchema, async () => {
    asked += 1;
    if (options.answerAfterMs !== undefined) await sleep(options.answerAfterMs);
    return { model: "test", role: "assistant", content: { type: "text", text: "yes" } };
  });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  await client.connect(transport as never);
  cleanups.push(() => client.close());
  await client.listTools();
  return { client, transport, asked: () => asked };
}

const plainCharge: Handler = async (_request, _extra, charge) => ({
  content: [{ type: "text", text: `charged ${charge()}` }],
});

const ELICIT = {
  method: "elicitation/create",
  params: {
    mode: "form",
    message: "Charge $5?",
    requestedSchema: { type: "object", properties: { ok: { type: "boolean" } } },
  },
};

function records(ledgerPath: string): Array<{ id: string; state: string; events: string[] }> {
  const ledger = openLedger(ledgerPath);
  try {
    return (
      ["PLANNED", "DISPATCHED", "CONFIRMED", "FAILED_SAFE", "UNCERTAIN", "RECONCILED"] as const
    ).flatMap((state) =>
      ledger.listByState(state).map((r) => ({
        id: r.operationId,
        state: r.state,
        events: ledger.events(r.operationId).map((e) => e.to),
      })),
    );
  } finally {
    ledger.close();
  }
}

// ---------------------------------------------------------------------------------------------
// Must fix 1: an ended session.

describe("Must fix 1: the HTTP runtime passes on an ended session's 404", () => {
  it("PX-1 the server ends the session: the client sees its 404, starts a new session, and the same operation ID runs once there (total charges 2)", async () => {
    const upstream = await startSdkUpstream(plainCharge);
    const proxy = await startProxy(upstream.url);
    const a = await connect(proxy.url);
    const first = (await a.client.callTool({
      name: "create_charge",
      arguments: { amount: 1 },
      _meta: { idempotencyKey: "OP-1" },
    })) as CallToolResult;
    expect(textOf(first)).toBe("charged ch_1");

    // The server ends every session (a restart, an idle timeout).
    upstream.dropSessions();
    const stale = await a.client
      .callTool({
        name: "create_charge",
        arguments: { amount: 2 },
        _meta: { idempotencyKey: "OP-2" },
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    // The client sees the server's own 404, exactly as it would without RetrySafe.
    expect(stale).toBeInstanceOf(StreamableHTTPError);
    expect((stale as StreamableHTTPError).code).toBe(404);
    expect((stale as Error).message).toContain("Session not found");
    expect(upstream.charges()).toBe(1);
    // Nothing ran: the operation is not blocked.
    const op2 = records(proxy.ledger).find((r) => r.id === "OP-2");
    expect(op2?.state).toBe("FAILED_SAFE");

    // The client starts a new session, as the protocol says, and sends the same call again.
    const b = await connect(proxy.url);
    expect(b.transport.sessionId).not.toBe(a.transport.sessionId);
    const again = (await b.client.callTool({
      name: "create_charge",
      arguments: { amount: 2 },
      _meta: { idempotencyKey: "OP-2" },
    })) as CallToolResult;
    expect(again.isError).not.toBe(true);
    expect(textOf(again)).toBe("charged ch_2");
    expect(upstream.charges()).toBe(2);
    expect(records(proxy.ledger).find((r) => r.id === "OP-2")?.state).toBe("CONFIRMED");

    // The same holds for a call with no operation ID.
    upstream.dropSessions();
    const staleNoId = await b.client
      .callTool({ name: "create_charge", arguments: { amount: 3 } })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect((staleNoId as StreamableHTTPError).code).toBe(404);
    const c = await connect(proxy.url);
    const noId = (await c.client.callTool({
      name: "create_charge",
      arguments: { amount: 3 },
    })) as CallToolResult;
    expect(textOf(noId)).toBe("charged ch_3");
    expect(upstream.charges()).toBe(3);
  });

  it("PX-2 the SDK example servers' 400 'No valid session' counts too: passed on unchanged, nothing ran, and the same ID runs once in a new session", async () => {
    const dir = tempDir("retrysafe-px2-");
    const child: ChildProcess = spawn(process.execPath, [PLAIN, dir, "http"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    cleanups.push(() => {
      child.kill();
    });
    const port = await new Promise<number>((ok, fail) => {
      createInterface({ input: child.stdout as NodeJS.ReadableStream }).on("line", (line) => {
        const match = /^PORT (\d+)$/.exec(line);
        if (match?.[1] !== undefined) ok(Number(match[1]));
      });
      child.once("exit", (code) => fail(new Error(`the plain server exited (${code})`)));
    });
    const charges = () => {
      const file = join(dir, "charges.jsonl");
      return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
    };
    const proxy = await startProxy(`http://127.0.0.1:${port}/mcp`);

    // A guarded call on a session the server does not know.
    const response = await fetch(proxy.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": OLDER,
        "mcp-session-id": "a-session-the-server-ended",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "create_charge",
          arguments: { amount: 500, currency: "usd" },
          _meta: { idempotencyKey: "OP-400" },
        },
      }),
    });
    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(JSON.parse(await response.text())).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message: "No valid session" },
    });
    expect(charges()).toBe(0);
    expect(records(proxy.ledger).find((r) => r.id === "OP-400")?.state).toBe("FAILED_SAFE");

    // The official client, in a new session, with the same operation ID: one charge.
    const session = await connect(proxy.url);
    const made = (await session.client.callTool({
      name: "create_charge",
      arguments: { amount: 500, currency: "usd" },
      _meta: { idempotencyKey: "OP-400" },
    })) as CallToolResult;
    expect(made.isError).not.toBe(true);
    expect(made.structuredContent).toMatchObject({ id: "ch_1", amount: 500 });
    expect(charges()).toBe(1);
  });

  it("PX-3 a re-send of an uncertain operation that meets a 404 proves nothing: it stays uncertain, and the client still gets the 404", async () => {
    const provider = new FakeProvider({
      defaultOperation: { idempotency: "keyed", errorStyle: "resend" },
      keyTtlMs: DAY,
    });
    const upstream = await startFakeHttpUpstream({
      provider,
      honorMetaKey: false,
      honorArgumentKey: true,
      requireMeta: false,
      // The first send and the runtime's own re-send in the same call both lose their reply.
      faults: [
        { tool: "send_email", call: 1, fault: { kind: "commit-then-drop" } },
        { tool: "send_email", call: 2, fault: { kind: "commit-then-drop" } },
      ],
      intercept: (request, res) => {
        if (request.headers["mcp-session-id"] !== "ended") return false;
        res.writeHead(404, { "content-type": "application/json", "x-session-ended": "yes" });
        res.end(
          '{"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"Session not found"}}',
        );
        return true;
      },
    });
    cleanups.push(() => upstream.close());
    const proxy = await startProxy(upstream.url, {
      profiles: {
        "resend/emails.send": loadProfile(
          fileURLToPath(new URL("../../profiles/resend/emails.send.yaml", import.meta.url)),
        ),
      },
      toolProfileMap: { send_email: "resend/emails.send" },
      keyCarriers: { send_email: { kind: "arg", name: "idempotency_key" } },
    });
    const post = (session: string, id: number) =>
      fetch(proxy.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": OLDER,
          "mcp-session-id": session,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: {
            name: "send_email",
            arguments: { to: "a@example.com", subject: "hi", body: "hello" },
            _meta: { idempotencyKey: "OP-RESEND" },
          },
        }),
      });

    // The first send reaches the provider, and its reply is lost: uncertain.
    // The runtime learns the tool's arguments, so it may send the key argument.
    await fetch(proxy.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": OLDER,
        "mcp-session-id": "live",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list", params: {} }),
    });
    const lost = await post("live", 1);
    expect(JSON.stringify(await lost.json())).toContain("retrysafe.uncertain");
    expect(provider.effects()).toHaveLength(1);
    const sendsBefore = upstream.toolCalls().length;

    // The same ID from a session the server ended: the re-send meets a 404.
    const refused = await post("ended", 2);
    expect(upstream.toolCalls().length).toBe(sendsBefore + 1);
    expect(refused.status).toBe(404);
    expect(refused.headers.get("x-session-ended")).toBe("yes");
    expect(await refused.text()).toBe(
      '{"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"Session not found"}}',
    );
    // It proves nothing about the first send: still uncertain, never "did not run".
    const op = records(proxy.ledger).find((r) => r.id === "OP-RESEND");
    expect(op?.state).toBe("UNCERTAIN");
    expect(op?.events).not.toContain("FAILED_SAFE");

    // A new session: the runtime asks again with the same key and gets the one email.
    const recovered = await post("new", 3);
    const body = (await recovered.json()) as { result?: { isError?: boolean } };
    expect(body.result?.isError).not.toBe(true);
    expect(provider.effects()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
// Must fix 2: a guarded call's reply stream is passed through, not flattened.

describe("Must fix 2: the HTTP runtime forwards a guarded call's reply stream", () => {
  it("PX-4 the server asks 'Charge?' during the call: the client is asked, answers, one charge, and the client gets the result", async () => {
    const upstream = await startSdkUpstream(async (_request, extra, charge) => {
      const answer = await extra.sendRequest(ELICIT, ElicitResultSchema, { timeout: 3_000 });
      if (answer.action !== "accept") {
        return { content: [{ type: "text", text: "declined" }], isError: true };
      }
      return { content: [{ type: "text", text: `charged ${charge()}` }] };
    });
    const proxy = await startProxy(upstream.url);
    const session = await connect(proxy.url);
    const result = (await session.client.callTool({
      name: "create_charge",
      arguments: { amount: 2 },
      _meta: { idempotencyKey: "OP-E" },
    })) as CallToolResult;
    expect(session.asked()).toBe(1);
    expect(result.isError).not.toBe(true);
    expect(textOf(result)).toBe("charged ch_1");
    expect(upstream.charges()).toBe(1);
    // The client's answer reached the server as a POST of its own, not as a tool call.
    expect(upstream.log.filter((r) => r.rpc === "tools/call")).toHaveLength(1);
    expect(records(proxy.ledger).find((r) => r.id === "OP-E")?.state).toBe("CONFIRMED");
  });

  it("PX-5 the server ends the call's stream early with event ids: the runtime resumes it, the client gets 'charged', one charge", async () => {
    const upstream = await startSdkUpstream(
      async (_request, extra, charge) => {
        const id = charge();
        // SEP-1699 polling: the server ends the POST stream; the result waits for a resume.
        extra.closeSSEStream?.();
        await sleep(100);
        return { content: [{ type: "text", text: `charged ${id}` }] };
      },
      { resumable: true },
    );
    const proxy = await startProxy(upstream.url);
    const session = await connect(proxy.url);
    const result = (await session.client.callTool({
      name: "create_charge",
      arguments: { amount: 1 },
      _meta: { idempotencyKey: "OP-P" },
    })) as CallToolResult;
    expect(result.isError).not.toBe(true);
    expect(textOf(result)).toBe("charged ch_1");
    expect(upstream.charges()).toBe(1);
    // The runtime itself resumed, with the session id and the last event id.
    const resumed = upstream.log.filter((r) => r.http === "GET" && r.lastEventId !== undefined);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]?.session).toBe(session.transport.sessionId);
    expect(records(proxy.ledger).find((r) => r.id === "OP-P")?.state).toBe("CONFIRMED");
  });

  it("PX-6 a progress message reaches the client before the result", async () => {
    const upstream = await startSdkUpstream(async (request, extra, charge) => {
      const token = request.params._meta?.progressToken;
      await extra.sendNotification({
        method: "notifications/progress",
        params: { progressToken: token as string, progress: 1, total: 2 },
      });
      await sleep(150);
      return { content: [{ type: "text", text: `charged ${charge()}` }] };
    });
    const proxy = await startProxy(upstream.url);
    const session = await connect(proxy.url);
    const order: string[] = [];
    const result = (await session.client.callTool(
      { name: "create_charge", arguments: { amount: 1 }, _meta: { idempotencyKey: "OP-G" } },
      undefined,
      { onprogress: (progress) => order.push(`progress ${progress.progress}/${progress.total}`) },
    )) as CallToolResult;
    order.push("result");
    expect(order).toEqual(["progress 1/2", "result"]);
    expect(textOf(result)).toBe("charged ch_1");
    expect(upstream.charges()).toBe(1);
  });

  it("PX-7 a client that answers the server's question after longer than the idle timeout: the call is not uncertain, one charge", async () => {
    const upstream = await startSdkUpstream(async (_request, extra, charge) => {
      const answer = await extra.sendRequest(ELICIT, ElicitResultSchema, { timeout: 10_000 });
      if (answer.action !== "accept") {
        return { content: [{ type: "text", text: "declined" }], isError: true };
      }
      return { content: [{ type: "text", text: `charged ${charge()}` }] };
    });
    const proxy = await startProxy(upstream.url, { callTimeoutMs: 300 });
    const session = await connect(proxy.url, { answerAfterMs: 1_000 });
    const result = (await session.client.callTool({
      name: "create_charge",
      arguments: { amount: 1 },
      _meta: { idempotencyKey: "OP-SLOW" },
    })) as CallToolResult;
    expect(answerOf(result)).toBeUndefined();
    expect(result.isError).not.toBe(true);
    expect(textOf(result)).toBe("charged ch_1");
    expect(upstream.charges()).toBe(1);
  });

  it("PX-7b once the client has answered, the idle timeout runs again: a server that then goes quiet makes the call uncertain", async () => {
    let release: () => void = () => {};
    const parked = new Promise<void>((ok) => {
      release = ok;
    });
    cleanups.push(() => release());
    const upstream = await startSdkUpstream(async (_request, extra, charge) => {
      await extra.sendRequest(ELICIT, ElicitResultSchema, { timeout: 10_000 });
      const id = charge();
      await parked;
      return { content: [{ type: "text", text: `charged ${id}` }] };
    });
    const proxy = await startProxy(upstream.url, { callTimeoutMs: 300 });
    const session = await connect(proxy.url, { answerAfterMs: 600 });
    const result = (await session.client.callTool({
      name: "create_charge",
      arguments: { amount: 1 },
      _meta: { idempotencyKey: "OP-QUIET" },
    })) as CallToolResult;
    expect(answerOf(result)).toMatchObject({ code: "retrysafe.uncertain" });
    expect(upstream.charges()).toBe(1);
  });

  it("PX-8 an upstream stream that breaks mid-way with no event ids is uncertain, as before", async () => {
    const upstream = await startFakeHttpUpstream({
      reply: "sse",
      requireMeta: false,
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "commit-then-drop" } }],
    });
    cleanups.push(() => upstream.close());
    const proxy = await startProxy(upstream.url);
    const session = await connect(proxy.url);
    const result = (await session.client.callTool({
      name: "create_charge",
      arguments: { amount: 500, currency: "usd" },
      _meta: { idempotencyKey: "OP-BROKEN" },
    })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect(answerOf(result)).toMatchObject({ code: "retrysafe.uncertain" });
    expect(upstream.fake.provider.count("create_charge")).toBe(1);
    // Nothing tried to resume a stream that gave no event id.
    expect(
      upstream.requests.filter((r) => r.method === "GET" && r.headers["last-event-id"]),
    ).toEqual([]);
  });

  it("PX-9 the client loses the final event; the same call again with the same ID gets the kept result: one charge", async () => {
    const upstream = await startSdkUpstream(async (request, extra, charge) => {
      const id = charge();
      await extra.sendNotification({
        method: "notifications/progress",
        params: { progressToken: request.params._meta?.progressToken as string, progress: 1 },
      });
      await sleep(300);
      return { content: [{ type: "text", text: `charged ${id}` }] };
    });
    const proxy = await startProxy(upstream.url);
    // The client's connection for the first tool call drops after the first event arrives.
    let dropNext = true;
    const dropping = async (input: string | URL | Request, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (!dropNext || !body.includes('"tools/call"')) return fetch(input, init);
      dropNext = false;
      const own = new AbortController();
      init?.signal?.addEventListener("abort", () => own.abort());
      const response = await fetch(input, { ...init, signal: own.signal });
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      const cut = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          controller.enqueue(value);
          own.abort();
          controller.error(new Error("the connection was lost"));
        },
      });
      return new Response(cut, { status: response.status, headers: response.headers });
    };
    const session = await connect(proxy.url, { fetch: dropping });
    const call = {
      name: "create_charge",
      arguments: { amount: 1 },
      _meta: { idempotencyKey: "OP-LOST" },
    };
    const lost = await session.client
      .callTool(call, undefined, { timeout: 1_500, onprogress: () => {} })
      .then(
        () => "answered",
        () => "no answer",
      );
    expect(lost).toBe("no answer");
    // The server finished; the runtime knows the client never got the answer.
    await sleep(400);
    expect(upstream.charges()).toBe(1);
    const kept = (await session.client.callTool(call)) as CallToolResult;
    expect(kept.isError).not.toBe(true);
    expect(textOf(kept)).toContain("charged ch_1");
    expect(kept._meta?.[REPEAT_META_KEY]).toMatchObject({
      operation_id: "OP-LOST",
      repeat_of_earlier_call: true,
    });
    expect(upstream.charges()).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------
// Questions during a call, on the session stream.

/** Wait until the server has seen `count` GET streams: the official client opens one after initialize. */
async function sessionStreamsOpen(upstream: SdkUpstream, count = 1): Promise<void> {
  for (let i = 0; i < 150 && upstream.log.filter((r) => r.http === "GET").length < count; i += 1) {
    await sleep(20);
  }
  expect(upstream.log.filter((r) => r.http === "GET").length).toBeGreaterThanOrEqual(count);
  // The server registers the stream just after it sees the request.
  await sleep(100);
}

const ASK_ON_SESSION_STREAM = {
  mode: "form",
  message: "Charge $5?",
  requestedSchema: { type: "object", properties: { ok: { type: "boolean" } } },
} as never;

/** `server.elicitInput` with no related request: the SDK sends it on the session's GET stream. */
const askOnSessionStream: Handler = async (_request, _extra, charge, server) => {
  const answer = await server.elicitInput(ASK_ON_SESSION_STREAM, { timeout: 10_000 });
  if (answer.action !== "accept") {
    return { content: [{ type: "text", text: "declined" }], isError: true };
  }
  return { content: [{ type: "text", text: `charged ${charge()}` }] };
};

describe("a question on the session stream pauses the call's idle timer", () => {
  it("PX-11 the SDK's server.elicitInput (session stream): the user answers after longer than the idle timeout, the client gets 'charged', one charge, nothing uncertain (the reviewer's probeB 'session')", async () => {
    const upstream = await startSdkUpstream(askOnSessionStream);
    const proxy = await startProxy(upstream.url, { callTimeoutMs: 300 });
    const session = await connect(proxy.url, { answerAfterMs: 1_000 });
    await sessionStreamsOpen(upstream);
    const result = (await session.client.callTool({
      name: "create_charge",
      arguments: { amount: 1 },
      _meta: { idempotencyKey: "OP-SESSION-Q" },
    })) as CallToolResult;
    expect(session.asked()).toBe(1);
    expect(answerOf(result)).toBeUndefined();
    expect(result.isError).not.toBe(true);
    expect(textOf(result)).toBe("charged ch_1");
    expect(upstream.charges()).toBe(1);
    expect(records(proxy.ledger).find((r) => r.id === "OP-SESSION-Q")?.state).toBe("CONFIRMED");
  });

  it("PX-11 once the client has answered on the session stream, the idle timeout runs again: a server that then goes quiet makes the call uncertain", async () => {
    let release: () => void = () => {};
    const parked = new Promise<void>((ok) => {
      release = ok;
    });
    cleanups.push(() => release());
    const upstream = await startSdkUpstream(async (_request, _extra, charge, server) => {
      await server.elicitInput(ASK_ON_SESSION_STREAM, { timeout: 10_000 });
      const id = charge();
      await parked;
      return { content: [{ type: "text", text: `charged ${id}` }] };
    });
    const proxy = await startProxy(upstream.url, { callTimeoutMs: 300 });
    const session = await connect(proxy.url, { answerAfterMs: 600 });
    await sessionStreamsOpen(upstream);
    const result = (await session.client.callTool({
      name: "create_charge",
      arguments: { amount: 1 },
      _meta: { idempotencyKey: "OP-SESSION-QUIET" },
    })) as CallToolResult;
    expect(answerOf(result)).toMatchObject({ code: "retrysafe.uncertain" });
    expect(upstream.charges()).toBe(1);
  });

  it("PX-11b sampling on the session stream (server.createMessage) pauses it too", async () => {
    const upstream = await startSdkUpstream(async (_request, _extra, charge, server) => {
      const sampled = await server.createMessage(
        {
          messages: [{ role: "user", content: { type: "text", text: "Charge $5?" } }],
          maxTokens: 5,
        },
        { timeout: 10_000 },
      );
      return { content: [{ type: "text", text: `charged ${charge()} after ${sampled.role}` }] };
    });
    const proxy = await startProxy(upstream.url, { callTimeoutMs: 300 });
    const session = await connect(proxy.url, { answerAfterMs: 1_000 });
    await sessionStreamsOpen(upstream);
    const result = (await session.client.callTool({
      name: "create_charge",
      arguments: { amount: 1 },
      _meta: { idempotencyKey: "OP-SAMPLE" },
    })) as CallToolResult;
    expect(session.asked()).toBe(1);
    expect(answerOf(result)).toBeUndefined();
    expect(textOf(result)).toBe("charged ch_1 after assistant");
    expect(upstream.charges()).toBe(1);
  });

  it("PX-11c two sessions whose questions have the same id do not release each other: the fast answer in one does not make the slow one's call uncertain", async () => {
    const upstream = await startSdkUpstream(askOnSessionStream);
    const proxy = await startProxy(upstream.url, { callTimeoutMs: 400 });
    // Each session has its own server, whose first question has the same request id.
    const slow = await connect(proxy.url, { answerAfterMs: 1_500 });
    const quick = await connect(proxy.url, { answerAfterMs: 100 });
    await sessionStreamsOpen(upstream, 2);
    const [a, b] = (await Promise.all([
      slow.client.callTool({
        name: "create_charge",
        arguments: { amount: 1 },
        _meta: { idempotencyKey: "OP-SLOW-USER" },
      }),
      quick.client.callTool({
        name: "create_charge",
        arguments: { amount: 2 },
        _meta: { idempotencyKey: "OP-QUICK-USER" },
      }),
    ])) as CallToolResult[];
    expect(answerOf(b as CallToolResult)).toBeUndefined();
    expect(answerOf(a as CallToolResult)).toBeUndefined();
    expect(textOf(a as CallToolResult)).toMatch(/^charged ch_/);
    expect(textOf(b as CallToolResult)).toMatch(/^charged ch_/);
    expect(upstream.charges()).toBe(2);
    expect(records(proxy.ledger).map((r) => r.state)).toEqual(["CONFIRMED", "CONFIRMED"]);
  });

  it("PX-11d a question in one session does not pause a call in another session: that call still ends at the idle timeout", async () => {
    let release: () => void = () => {};
    const parked = new Promise<void>((ok) => {
      release = ok;
    });
    cleanups.push(() => release());
    const upstream = await startSdkUpstream(async (request, extra, charge, server) => {
      if ((request.params.arguments as { kind?: string } | undefined)?.kind === "park") {
        const id = charge();
        await parked;
        return { content: [{ type: "text", text: `charged ${id}` }] };
      }
      return askOnSessionStream(request, extra, charge, server);
    });
    const proxy = await startProxy(upstream.url, { callTimeoutMs: 300 });
    const asking = await connect(proxy.url, { answerAfterMs: 1_200 });
    const other = await connect(proxy.url);
    await sessionStreamsOpen(upstream, 2);
    const askingCall = asking.client.callTool({
      name: "create_charge",
      arguments: { kind: "ask" },
      _meta: { idempotencyKey: "OP-ASKING" },
    });
    await sleep(100);
    const otherResult = (await other.client.callTool({
      name: "create_charge",
      arguments: { kind: "park" },
      _meta: { idempotencyKey: "OP-PARKED" },
    })) as CallToolResult;
    expect(answerOf(otherResult)).toMatchObject({ code: "retrysafe.uncertain" });
    const askingResult = (await askingCall) as CallToolResult;
    expect(answerOf(askingResult)).toBeUndefined();
    expect(textOf(askingResult)).toMatch(/^charged ch_/);
  });

  it("PX-14 the overall cap (callMaxMs) counts even while a question waits: the call ends uncertain at the cap", async () => {
    const upstream = await startSdkUpstream(askOnSessionStream);
    const proxy = await startProxy(upstream.url, { callTimeoutMs: 300, callMaxMs: 500 });
    const session = await connect(proxy.url, { answerAfterMs: 1_500 });
    await sessionStreamsOpen(upstream);
    const started = performance.now();
    const result = (await session.client.callTool({
      name: "create_charge",
      arguments: { amount: 1 },
      _meta: { idempotencyKey: "OP-CAP" },
    })) as CallToolResult;
    const took = performance.now() - started;
    expect(answerOf(result)).toMatchObject({ code: "retrysafe.uncertain" });
    expect(took).toBeGreaterThan(450);
    expect(took).toBeLessThan(1_400);
    expect(records(proxy.ledger).find((r) => r.id === "OP-CAP")?.state).toBe("UNCERTAIN");
    // The server went on to charge once the user answered: that is why the call is uncertain.
    await sleep(1_300);
    expect(upstream.charges()).toBe(1);
  });

  it("PX-14 callMaxMs must be a number above zero", async () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        startHttpProxy({
          upstreamUrl: "http://127.0.0.1:1/mcp",
          listen: { port: 0 },
          ledgerPath: join(tempDir("retrysafe-px14-"), "ledger.db"),
          serverId: "px14",
          callMaxMs: bad,
        }),
      ).rejects.toThrow(/callMaxMs/);
    }
  });

  it("PX-18 once the overall cap has passed, the runtime's re-send with the same key is not sent: it is recorded as not sent, and the call ends uncertain", async () => {
    const provider = new FakeProvider({
      defaultOperation: { idempotency: "keyed", errorStyle: "resend" },
      keyTtlMs: DAY,
    });
    const upstream = await startFakeHttpUpstream({
      provider,
      honorMetaKey: false,
      honorArgumentKey: true,
      requireMeta: false,
      // The first send commits and then goes quiet. Without the cap, the runtime's re-send would
      // go out as well (and be parked the same way).
      faults: [
        { tool: "send_email", call: 1, fault: { kind: "timeout-after-commit" } },
        { tool: "send_email", call: 2, fault: { kind: "timeout-after-commit" } },
      ],
    });
    cleanups.push(() => upstream.close());
    const proxy = await startProxy(upstream.url, {
      callTimeoutMs: 30_000,
      callMaxMs: 600,
      profiles: {
        "resend/emails.send": loadProfile(
          fileURLToPath(new URL("../../profiles/resend/emails.send.yaml", import.meta.url)),
        ),
      },
      toolProfileMap: { send_email: "resend/emails.send" },
      keyCarriers: { send_email: { kind: "arg", name: "idempotency_key" } },
    });
    const post = (body: unknown) =>
      fetch(proxy.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": OLDER,
        },
        body: JSON.stringify(body),
      });
    // The runtime learns the tool's arguments, so it may send the key argument.
    await post({ jsonrpc: "2.0", id: 0, method: "tools/list", params: {} });
    const started = performance.now();
    const response = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "send_email",
        arguments: { to: "a@example.com", subject: "hi", body: "hello" },
        _meta: { idempotencyKey: "OP-CAP-RESEND" },
      },
    });
    const text = await response.text();
    const took = performance.now() - started;
    expect(text).toContain("retrysafe.uncertain");
    expect(took).toBeGreaterThan(550);
    expect(took).toBeLessThan(2_500);
    // Time for a send that should not happen to arrive.
    await sleep(300);
    expect(upstream.toolCalls()).toHaveLength(1);
    expect(provider.effects()).toHaveLength(1);
    const op = records(proxy.ledger).find((r) => r.id === "OP-CAP-RESEND");
    expect(op?.state).toBe("UNCERTAIN");
    expect(op?.events).not.toContain("FAILED_SAFE");
    // The runtime's own re-send was recorded as not sent: it never went out (an attempt that went
    // out and was given up on would read "replay ambiguous").
    const ledger = openLedger(proxy.ledger);
    try {
      expect(ledger.attempts("OP-CAP-RESEND").map((a) => a.endReason)).toContain("replay not_sent");
    } finally {
      ledger.close();
    }
  });

  it("PX-15 a retry hint longer than the time limit ends the call uncertain at once, not after the wait and not after the hint", async () => {
    const upstream = await startSdkUpstream(
      async (_request, extra, charge) => {
        const id = charge();
        extra.closeSSEStream?.();
        await sleep(100);
        return { content: [{ type: "text", text: `charged ${id}` }] };
      },
      { resumable: true, retryInterval: 5_000 },
    );
    const proxy = await startProxy(upstream.url, { callTimeoutMs: 1_000 });
    const session = await connect(proxy.url);
    const started = performance.now();
    const result = (await session.client.callTool({
      name: "create_charge",
      arguments: { amount: 1 },
      _meta: { idempotencyKey: "OP-HINT" },
    })) as CallToolResult;
    expect(performance.now() - started).toBeLessThan(900);
    expect(answerOf(result)).toMatchObject({ code: "retrysafe.uncertain" });
    expect(upstream.charges()).toBe(1);
    expect(upstream.log.filter((r) => r.http === "GET" && r.lastEventId !== undefined)).toEqual([]);
  });

  it("PX-15 the same for a hint longer than the overall cap, when the idle limit is longer still", async () => {
    const upstream = await startSdkUpstream(
      async (_request, extra, charge) => {
        const id = charge();
        extra.closeSSEStream?.();
        await sleep(100);
        return { content: [{ type: "text", text: `charged ${id}` }] };
      },
      { resumable: true, retryInterval: 5_000 },
    );
    const proxy = await startProxy(upstream.url, { callTimeoutMs: 60_000, callMaxMs: 1_000 });
    const session = await connect(proxy.url);
    const started = performance.now();
    const result = (await session.client.callTool({
      name: "create_charge",
      arguments: { amount: 1 },
      _meta: { idempotencyKey: "OP-HINT-CAP" },
    })) as CallToolResult;
    expect(performance.now() - started).toBeLessThan(900);
    expect(answerOf(result)).toMatchObject({ code: "retrysafe.uncertain" });
  });
});

// ---------------------------------------------------------------------------------------------
// Raw upstreams for the stream-shape cases.

interface RawUpstream {
  readonly url: string;
  /** How many tools/call requests arrived. */
  calls(): number;
}

/** An upstream that answers every tools/call by running `serve`, which writes the SSE reply. */
async function startRawSseUpstream(
  serve: (res: import("node:http").ServerResponse, proxyId: string) => Promise<void>,
): Promise<RawUpstream> {
  let calls = 0;
  const http: HttpServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
        id?: string;
        method?: string;
      };
      if (body.method !== "tools/call") {
        res.writeHead(202).end();
        return;
      }
      calls += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      void serve(res, String(body.id)).catch(() => res.destroy());
    });
  });
  await new Promise<void>((ok) => http.listen({ host: "127.0.0.1", port: 0 }, ok));
  cleanups.push(async () => {
    http.closeAllConnections();
    await new Promise<void>((ok) => http.close(() => ok()));
  });
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
    calls: () => calls,
  };
}

function rawCall(proxyUrl: string, id: number, key: string) {
  return fetch(proxyUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "create_charge", arguments: { amount: 1 }, _meta: { idempotencyKey: key } },
    }),
  });
}

describe("keep-alives and the size of a call's stream", () => {
  it("PX-16 keep-alive comments reach the client, and a server that sends only those is not kept alive by them", async () => {
    // A call that finishes in time: the client sees the comments and the result.
    const quick = await startRawSseUpstream(async (res, proxyId) => {
      res.write(": keep-alive\n\n");
      await sleep(50);
      res.write(": keep-alive\n\n");
      await sleep(50);
      res.end(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: proxyId, result: { content: [{ type: "text", text: "done" }] } })}\n\n`,
      );
    });
    const quickProxy = await startProxy(quick.url, { callTimeoutMs: 2_000 });
    const done = await rawCall(quickProxy.url, 1, "OP-KA-1");
    const doneText = await done.text();
    expect(doneText.match(/^: ?keep-alive$/gm)).toHaveLength(2);
    expect(doneText).toContain('"text":"done"');

    // A call whose server sends only comments for longer than the idle limit: they do not count.
    const chatty = await startRawSseUpstream(async (res, proxyId) => {
      for (let i = 0; i < 12; i += 1) {
        res.write(": keep-alive\n\n");
        await sleep(100);
      }
      res.end(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: proxyId, result: { content: [{ type: "text", text: "late" }] } })}\n\n`,
      );
    });
    const chattyProxy = await startProxy(chatty.url, { callTimeoutMs: 400 });
    const late = await rawCall(chattyProxy.url, 2, "OP-KA-2");
    const lateText = await late.text();
    expect(lateText.match(/^: ?keep-alive$/gm)?.length).toBeGreaterThanOrEqual(2);
    expect(lateText).toContain("retrysafe.uncertain");
    expect(lateText).not.toContain('"text":"late"');
    expect(records(chattyProxy.ledger).find((r) => r.id === "OP-KA-2")?.state).toBe("UNCERTAIN");
  });

  it("PX-17 a call's stream past 16 MB in total ends the call uncertain and closes the client's stream", async () => {
    const upstream = await startRawSseUpstream(async (res) => {
      const chunk = "x".repeat(64 * 1024);
      const event = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { data: chunk } })}\n\n`;
      // 18 MB of progress-like events, none of them the answer.
      for (let i = 0; i < 280; i += 1) {
        if (!res.write(event)) await new Promise<void>((ok) => res.once("drain", ok));
        if (res.destroyed) return;
      }
      res.end();
    });
    const proxy = await startProxy(upstream.url, { callTimeoutMs: 20_000 });
    const response = await rawCall(proxy.url, 3, "OP-BIG");
    const text = await response.text();
    expect(text.trimEnd().endsWith("}")).toBe(true);
    const lastEvent = text.trimEnd().split("\n\n").pop() ?? "";
    expect(lastEvent).toContain("retrysafe.uncertain");
    expect(text.length).toBeLessThan(17 * 1024 * 1024);
    expect(records(proxy.ledger).find((r) => r.id === "OP-BIG")?.state).toBe("UNCERTAIN");
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------
// "URL elicitation required" (-32042).

const URL_ELICITATION = {
  mode: "url",
  message: "Open the link to confirm payment",
  url: "https://pay.example.test/confirm?cart=cart-1",
  elicitationId: "el-cart-1",
} as const;

/** Post a JSON-RPC message in an existing raw session and return the final JSON-RPC message. */
async function rawSessionCall(url: string, session: string, id: number): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": OLDER,
      "mcp-session-id": session,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "create_charge",
        arguments: { cartId: "cart-1" },
        _meta: { idempotencyKey: "OP-RAW-URL" },
      },
    }),
  });
  const text = await response.text();
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const events = text
      .split("\n\n")
      .map((chunk) => chunk.split("\n").find((line) => line.startsWith("data:")))
      .filter((line): line is string => line !== undefined)
      .map((line) => JSON.parse(line.slice(5).trim()) as unknown);
    return events.at(-1);
  }
  return JSON.parse(text) as unknown;
}

async function rawInitialize(url: string): Promise<string> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: OLDER,
        capabilities: {},
        clientInfo: { name: "raw", version: "0" },
      },
    }),
  });
  await response.text();
  return response.headers.get("mcp-session-id") as string;
}

describe("the runtime passes on 'URL elicitation required' (-32042) and treats it as not sent", () => {
  const needsConfirm =
    (confirmed: Set<string>): Handler =>
    async (request, _extra, charge) => {
      const cart = String((request.params.arguments as { cartId?: string } | undefined)?.cartId);
      if (!confirmed.has(cart)) throw new UrlElicitationRequiredError([URL_ELICITATION]);
      return { content: [{ type: "text", text: `paid ${cart} ${charge()}` }] };
    };

  it("PX-12 the client sees the server's error and its link, nothing is blocked, and after the user confirms the retry with the same ID pays once (the reviewer's probeC)", async () => {
    const confirmed = new Set<string>();
    const upstream = await startSdkUpstream(needsConfirm(confirmed));
    const proxy = await startProxy(upstream.url);
    const session = await connect(proxy.url);
    const call = () =>
      session.client.callTool({
        name: "create_charge",
        arguments: { cartId: "cart-1" },
        _meta: { idempotencyKey: "OP-URL" },
      });
    const first = await call().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(first).toBeInstanceOf(UrlElicitationRequiredError);
    expect((first as UrlElicitationRequiredError).code).toBe(-32042);
    expect((first as UrlElicitationRequiredError).elicitations).toEqual([URL_ELICITATION]);
    expect(upstream.charges()).toBe(0);
    // Nothing ran: recorded as not sent, so the same ID may be sent again.
    expect(records(proxy.ledger).find((r) => r.id === "OP-URL")?.state).toBe("FAILED_SAFE");

    // The user finishes at the link; the client sends the call again with the same ID.
    confirmed.add("cart-1");
    const second = (await call()) as CallToolResult;
    expect(second.isError).not.toBe(true);
    expect(textOf(second)).toBe("paid cart-1 ch_1");
    expect(upstream.charges()).toBe(1);
    expect(records(proxy.ledger).find((r) => r.id === "OP-URL")?.state).toBe("CONFIRMED");
  });

  it("PX-12 a call with no operation ID works the same way", async () => {
    const confirmed = new Set<string>();
    const upstream = await startSdkUpstream(needsConfirm(confirmed));
    const proxy = await startProxy(upstream.url);
    const session = await connect(proxy.url);
    const call = () =>
      session.client.callTool({ name: "create_charge", arguments: { cartId: "cart-1" } });
    const first = await call().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((first as UrlElicitationRequiredError).code).toBe(-32042);
    confirmed.add("cart-1");
    const second = (await call()) as CallToolResult;
    expect(textOf(second)).toBe("paid cart-1 ch_1");
    expect(upstream.charges()).toBe(1);
  });

  it("PX-12 the body the client gets is the server's own answer, byte for byte, apart from the request id", async () => {
    const upstream = await startSdkUpstream(needsConfirm(new Set()));
    const proxy = await startProxy(upstream.url);
    const direct = await rawSessionCall(upstream.url, await rawInitialize(upstream.url), 77);
    const through = await rawSessionCall(proxy.url, await rawInitialize(proxy.url), 77);
    expect(direct).toMatchObject({ jsonrpc: "2.0", id: 77, error: { code: -32042 } });
    expect(JSON.stringify(through)).toBe(JSON.stringify(direct));
  });

  it("PX-13 a re-send of an uncertain call that gets -32042 proves nothing about the first send: it stays uncertain, and the client still sees the link", async () => {
    const provider = new FakeProvider({
      defaultOperation: { idempotency: "keyed", errorStyle: "resend" },
      keyTtlMs: DAY,
    });
    const urlAnswer = (id: unknown) =>
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32042,
          message: "URL elicitation required",
          data: { elicitations: [URL_ELICITATION] },
        },
      });
    const upstream = await startFakeHttpUpstream({
      provider,
      honorMetaKey: false,
      honorArgumentKey: true,
      requireMeta: false,
      faults: [
        { tool: "send_email", call: 1, fault: { kind: "commit-then-drop" } },
        { tool: "send_email", call: 2, fault: { kind: "commit-then-drop" } },
      ],
      intercept: (request, res) => {
        if (request.headers["mcp-session-id"] !== "elsewhere") return false;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(urlAnswer(request.body?.id));
        return true;
      },
    });
    cleanups.push(() => upstream.close());
    const proxy = await startProxy(upstream.url, {
      profiles: {
        "resend/emails.send": loadProfile(
          fileURLToPath(new URL("../../profiles/resend/emails.send.yaml", import.meta.url)),
        ),
      },
      toolProfileMap: { send_email: "resend/emails.send" },
      keyCarriers: { send_email: { kind: "arg", name: "idempotency_key" } },
    });
    const post = (session: string, id: number, method = "tools/call") =>
      fetch(proxy.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": OLDER,
          "mcp-session-id": session,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          params:
            method === "tools/list"
              ? {}
              : {
                  name: "send_email",
                  arguments: { to: "a@example.com", subject: "hi", body: "hello" },
                  _meta: { idempotencyKey: "OP-URL-RESEND" },
                },
        }),
      });
    await post("live", 0, "tools/list");
    const lost = await post("live", 1);
    expect(JSON.stringify(await lost.json())).toContain("retrysafe.uncertain");
    expect(provider.effects()).toHaveLength(1);

    const refused = await post("elsewhere", 2);
    expect(refused.status).toBe(200);
    expect(await refused.text()).toBe(urlAnswer(2));
    // It proves nothing about the first send: still uncertain, never "did not run".
    const op = records(proxy.ledger).find((r) => r.id === "OP-URL-RESEND");
    expect(op?.state).toBe("UNCERTAIN");
    expect(op?.events).not.toContain("FAILED_SAFE");
    expect(provider.effects()).toHaveLength(1);
  });
});

describe("limits: what the HTTP runtime trusts as 'nothing ran' (docs/limits.md)", () => {
  it("LIMIT-HTTP-400-1 in a session, a 400 with any JSON-RPC error, here -32603, is recorded as not sent", async () => {
    const upstream = await startFakeHttpUpstream({
      requireMeta: false,
      intercept: (request, res) => {
        if (request.headers["mcp-session-id"] !== "odd") return false;
        res.writeHead(400, { "content-type": "application/json" });
        res.end('{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"Internal error"}}');
        return true;
      },
    });
    cleanups.push(() => upstream.close());
    const proxy = await startProxy(upstream.url);
    const response = await fetch(proxy.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": OLDER,
        "mcp-session-id": "odd",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "create_charge",
          arguments: { amount: 500, currency: "usd" },
          _meta: { idempotencyKey: "OP-400-ANY" },
        },
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe(
      '{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"Internal error"}}',
    );
    // Recorded as not sent: the same operation ID may be sent again. If the server had run the
    // action before answering this way, that send would run it twice (docs/limits.md).
    expect(records(proxy.ledger).find((r) => r.id === "OP-400-ANY")?.state).toBe("FAILED_SAFE");
  });

  it("LIMIT-URL-1 a server that runs the action and then answers -32042 can have it run twice: the runtime takes the answer as proof that nothing ran", async () => {
    let effects = 0;
    const upstream = await startFakeHttpUpstream({
      requireMeta: false,
      intercept: (request, res) => {
        if (request.body?.method !== "tools/call") return false;
        effects += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.body.id,
            error: { code: -32042, message: "URL elicitation required" },
          }),
        );
        return true;
      },
    });
    cleanups.push(() => upstream.close());
    const proxy = await startProxy(upstream.url);
    const send = (id: number) =>
      fetch(proxy.url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: {
            name: "create_charge",
            arguments: { amount: 1 },
            _meta: { idempotencyKey: "OP-URL-TWICE" },
          },
        }),
      }).then((r) => r.json() as Promise<{ error?: { code?: number } }>);
    expect((await send(1)).error?.code).toBe(-32042);
    expect((await send(2)).error?.code).toBe(-32042);
    // Both sends reached the server: the action ran twice, as docs/limits.md says it can.
    expect(effects).toBe(2);
    expect(records(proxy.ledger).find((r) => r.id === "OP-URL-TWICE")?.state).toBe("FAILED_SAFE");
  });
});

// ---------------------------------------------------------------------------------------------
// Limits (docs/limits.md, "The HTTP runtime and MCP 2025-11-25") and shutdown.

describe("limits: the HTTP runtime and MCP 2025-11-25", () => {
  it("LIMIT-HTTP-RESUME-1 no event id or retry time reaches the client on a guarded call's stream, so it cannot resume that stream through the runtime (after a drop, PX-9: the same operation ID gets the kept result)", async () => {
    const upstream = await startSdkUpstream(
      async (request, extra, charge) => {
        await extra.sendNotification({
          method: "notifications/progress",
          params: { progressToken: request.params._meta?.progressToken as string, progress: 1 },
        });
        return { content: [{ type: "text", text: `charged ${charge()}` }] };
      },
      { resumable: true },
    );
    const proxy = await startProxy(upstream.url);
    const session = await connect(proxy.url);
    const sessionId = session.transport.sessionId as string;
    // Read the guarded call's stream as raw text, in the client's session.
    const response = await fetch(proxy.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": OLDER,
        "mcp-session-id": sessionId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 41,
        method: "tools/call",
        params: {
          name: "create_charge",
          arguments: { amount: 1 },
          _meta: { idempotencyKey: "OP-RAW", progressToken: "t1" },
        },
      }),
    });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const text = await response.text();
    // The upstream sent event ids (and a retry time); none reaches the client.
    expect(text).toContain("notifications/progress");
    expect(text).not.toMatch(/^id:/m);
    expect(text).not.toMatch(/^retry:/m);
    expect(text).toContain('"id":41');
    expect(upstream.charges()).toBe(1);
  });

  it("LIMIT-HTTP-GET-1 a GET with no session id is refused with 405 and never reaches the server, so a session-less server's GET stream cannot reach the client", async () => {
    const upstream = await startFakeHttpUpstream({ requireMeta: false });
    cleanups.push(() => upstream.close());
    const proxy = await startProxy(upstream.url);
    const got = await fetch(proxy.url, {
      method: "GET",
      headers: { accept: "text/event-stream", "mcp-protocol-version": OLDER },
    });
    expect(got.status).toBe(405);
    expect(upstream.requests).toHaveLength(0);
  });

  it("PX-10 stop does not wait for an open session stream: the official client keeps one open", async () => {
    const upstream = await startSdkUpstream(plainCharge);
    const proxy = await startHttpProxy({
      upstreamUrl: upstream.url,
      listen: { port: 0 },
      ledgerPath: join(tempDir("retrysafe-px10-"), "ledger.db"),
      serverId: "px10",
      shutdownGraceMs: 5_000,
    });
    const session = await connect(proxy.url);
    // The client opens the session's GET stream after it initializes. Give it a moment.
    for (let i = 0; i < 100 && !upstream.log.some((r) => r.http === "GET"); i += 1) await sleep(20);
    expect(upstream.log.some((r) => r.http === "GET")).toBe(true);
    expect(session.transport.sessionId).toBeDefined();
    const started = performance.now();
    await proxy.stop();
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

// ---------------------------------------------------------------------------------------------
// limits: questions the server puts to the client (docs/limits.md)

/** A tools/call whose reply stream opens with a question that has a fixed request id. */
function questionEvent(): string {
  return `event: message\ndata: ${JSON.stringify({
    jsonrpc: "2.0",
    id: "dup-1",
    method: "elicitation/create",
    params: {
      mode: "form",
      message: "Charge $5?",
      requestedSchema: { type: "object", properties: {} },
    },
  })}\n\n`;
}

function resultEvent(proxyId: string, text: string): string {
  return `event: message\ndata: ${JSON.stringify({
    jsonrpc: "2.0",
    id: proxyId,
    result: { content: [{ type: "text", text }] },
  })}\n\n`;
}

function sessionCall(
  proxyUrl: string,
  session: string,
  id: number,
  key: string,
  signal?: AbortSignal,
) {
  return fetch(proxyUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": OLDER,
      "mcp-session-id": session,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "create_charge", arguments: { amount: 1 }, _meta: { idempotencyKey: key } },
    }),
    ...(signal === undefined ? {} : { signal }),
  });
}

describe("limits: questions the server puts to the client, in the HTTP runtime", () => {
  it("LIMIT-HTTP-QUESTION-ID-1 two calls in one session whose server questions share an id: one answer releases both, and the unanswered call ends uncertain; nothing runs twice", async () => {
    // JSON-RPC says request ids must be unique, and this server breaks that: both calls' streams
    // carry a question with the id "dup-1". The client answers once, at about 500 ms. The runtime
    // knows questions in a session only by id, so that one answer ends the pause for both calls.
    // The first call's server replies at 700 ms. The second call's question is still open as far as
    // the server is concerned, so it runs out the idle limit and ends uncertain.
    let started = 0;
    const upstream = await startRawSseUpstream(async (res, proxyId) => {
      started += 1;
      const mine = started;
      res.write(questionEvent());
      if (mine === 1) {
        await sleep(700);
        res.end(resultEvent(proxyId, "charged ch_1"));
      } else {
        await sleep(3_000);
        res.end(resultEvent(proxyId, "charged ch_2"));
      }
    });
    const proxy = await startProxy(upstream.url, { callTimeoutMs: 400, callMaxMs: 10_000 });
    const first = sessionCall(proxy.url, "s-1", 1, "OP-DUP-1").then((r) => r.text());
    await sleep(50);
    const second = sessionCall(proxy.url, "s-1", 2, "OP-DUP-2").then((r) => r.text());
    await sleep(450);
    // The user answers the question with id "dup-1", once.
    const answer = await fetch(proxy.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": OLDER,
        "mcp-session-id": "s-1",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "dup-1",
        result: { action: "accept", content: {} },
      }),
    });
    expect(answer.status).toBe(202);
    const [firstText, secondText] = await Promise.all([first, second]);
    expect(firstText).toContain("charged ch_1");
    expect(firstText).not.toContain("retrysafe.uncertain");
    expect(secondText).toContain("retrysafe.uncertain");
    expect(secondText).not.toContain("charged ch_2");
    // Two calls, each sent once.
    expect(upstream.calls()).toBe(2);
    const states = records(proxy.ledger);
    expect(states.find((r) => r.id === "OP-DUP-1")?.state).toBe("CONFIRMED");
    expect(states.find((r) => r.id === "OP-DUP-2")?.state).toBe("UNCERTAIN");
  });

  it("LIMIT-HTTP-QUESTION-HANGUP-1 the client hangs up while the server's question waits: the call ends uncertain and the same ID is blocked", async () => {
    const upstream = await startRawSseUpstream(async (res) => {
      res.write(questionEvent());
      await sleep(5_000);
      res.end();
    });
    const proxy = await startProxy(upstream.url, { callTimeoutMs: 300, callMaxMs: 10_000 });
    const hangUp = new AbortController();
    const call = sessionCall(proxy.url, "s-2", 1, "OP-HANGUP", hangUp.signal)
      .then((r) => r.text())
      .catch(() => "hung up");
    await sleep(300);
    hangUp.abort();
    expect(await call).toBe("hung up");
    // With nobody left to answer, the question stops holding the call: the idle limit ends it.
    let state: string | undefined;
    for (let i = 0; i < 100 && state !== "UNCERTAIN"; i += 1) {
      await sleep(50);
      state = records(proxy.ledger).find((r) => r.id === "OP-HANGUP")?.state;
    }
    expect(state).toBe("UNCERTAIN");
    // The same ID is blocked: the answer is "may or may not have happened", and nothing is sent.
    const again = await sessionCall(proxy.url, "s-2", 2, "OP-HANGUP");
    expect(await again.text()).toContain("retrysafe.uncertain");
    expect(upstream.calls()).toBe(1);
  });
});
