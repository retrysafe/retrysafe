/**
 * A small streamable-HTTP MCP endpoint for tests, wrapping the tester's fake server. Its fault
 * hooks drive the failures: commit-then-drop kills the connection after the provider committed,
 * and process-kill / timeout-after-commit park the request until the test drops or releases it.
 * Binds to 127.0.0.1 on a free port. No real network is involved.
 */
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createFakeServer,
  type FakeServer,
  type FakeServerConfig,
  FakeTransportError,
} from "@retrysafe/tester";

export interface SeenRequest {
  readonly method: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly raw: string;
  /** Parsed body, or undefined if it was not JSON. */
  readonly body: Record<string, unknown> | undefined;
}

export interface FakeHttpUpstreamOptions extends FakeServerConfig {
  /** How tools/call is answered: one JSON object, or an SSE stream with a progress event first. */
  readonly reply?: "json" | "sse";
  /** Answer some requests yourself. Return true if you did; false lets the fake server answer. */
  readonly intercept?: (request: SeenRequest, res: ServerResponse) => boolean | Promise<boolean>;
}

export interface FakeHttpUpstream {
  readonly url: string;
  readonly port: number;
  readonly fake: FakeServer;
  /** Every POST that arrived, in order. */
  readonly requests: SeenRequest[];
  /** The tools/call requests that arrived. */
  toolCalls(): SeenRequest[];
  /** Requests parked after the effect committed, waiting to be dropped or released. */
  readonly withheld: number;
  /** How many requests the other side hung up on before they were answered. */
  readonly disconnected: number;
  /** Resolves once `count` requests are parked. */
  whenWithheld(count: number): Promise<void>;
  /** Kill the connection of every parked request, as a network failure would. Returns how many. */
  dropWithheld(): number;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sse(message: unknown): string {
  return `event: message\ndata: ${JSON.stringify(message)}\n\n`;
}

export async function startFakeHttpUpstream(
  options: FakeHttpUpstreamOptions = {},
): Promise<FakeHttpUpstream> {
  const { reply = "json", intercept, ...config } = options;
  const fake = createFakeServer(config);
  const requests: SeenRequest[] = [];
  const parked: ServerResponse[] = [];
  const parkedWaiters: Array<{ count: number; ok: () => void }> = [];
  let disconnected = 0;
  const sockets = new Set<import("node:net").Socket>();

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = undefined;
      }
      const seen: SeenRequest = {
        method: req.method,
        headers: req.headers,
        raw,
        body: isRecord(parsed) ? parsed : undefined,
      };
      requests.push(seen);
      res.once("close", () => {
        if (!res.writableFinished) disconnected += 1;
      });
      void serve(seen, parsed, res).catch(() => res.destroy());
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  async function serve(seen: SeenRequest, parsed: unknown, res: ServerResponse): Promise<void> {
    if (intercept !== undefined && (await intercept(seen, res))) return;
    if (seen.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    if (!isRecord(parsed)) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        }),
      );
      return;
    }
    const streaming = reply === "sse" && parsed.method === "tools/call";
    if (streaming) {
      res.writeHead(200, { "content-type": "text/event-stream", "x-accel-buffering": "no" });
      res.write(
        sse({
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: { progressToken: "p", progress: 1 },
        }),
      );
    }
    try {
      const response = await fake.handleMessage(parsed, {
        onWithheld: () => {
          parked.push(res);
          for (const waiter of parkedWaiters) if (parked.length >= waiter.count) waiter.ok();
        },
      });
      if (response === null) {
        res.writeHead(202).end();
        return;
      }
      if (streaming) {
        res.end(sse(response));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(response));
    } catch (error) {
      if (!(error instanceof FakeTransportError)) throw error;
      // Not sent or dropped: the connection just dies, mid-stream if a stream was open.
      res.destroy();
    }
  }

  await new Promise<void>((ok) => server.listen({ host: "127.0.0.1", port: 0 }, ok));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    port,
    fake,
    requests,
    toolCalls: () => requests.filter((r) => r.body?.method === "tools/call"),
    get disconnected() {
      return disconnected;
    },
    get withheld() {
      return parked.length;
    },
    whenWithheld(count) {
      if (parked.length >= count) return Promise.resolve();
      return new Promise<void>((ok) => parkedWaiters.push({ count, ok }));
    },
    dropWithheld() {
      const dropped = parked.splice(0);
      for (const res of dropped) res.destroy();
      return dropped.length;
    },
    async close() {
      fake.releaseLateResponses();
      for (const res of parked.splice(0)) res.destroy();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((ok) => server.close(() => ok()));
    },
  };
}
