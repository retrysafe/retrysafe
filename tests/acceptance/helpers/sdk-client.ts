/**
 * The REAL reference MCP client, for the acceptance tests that pin how RetrySafe's answers look to
 * an honest, strict client: the official TypeScript SDK's `Client.callTool`
 * (`@modelcontextprotocol/sdk`, a root devDependency, exact version).
 *
 * Its two rules for a tool that declares an `outputSchema` (client/index.js, `callTool`):
 *   (a) a result that is not an error MUST carry `structuredContent`;
 *   (b) any `structuredContent` that is present is validated against the schema, even when
 *       `isError` is true.
 * A broken rule makes `callTool` throw an McpError. These tests therefore call it for real and
 * treat a throw as the failure.
 *
 * Nothing is adapted: the client asks for 2025-11-25 at `initialize` (the newest version it
 * knows), and the servers and runtimes under test answer with that version. `ReferenceTransport`
 * only records the ids of the tools/call requests the client sends.
 */

import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult, JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

/** Wraps another transport and records the ids of the tools/call requests the client sends. */
export class ReferenceTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: NonNullable<Transport["onmessage"]>;
  /** The ids of the tools/call requests the client sent, in order. */
  readonly callIds: Array<string | number> = [];
  readonly #inner: Transport;

  constructor(inner: Transport) {
    this.#inner = inner;
    inner.onclose = () => this.onclose?.();
    inner.onerror = (error) => this.onerror?.(error);
    inner.onmessage = (message, extra) => {
      this.onmessage?.(message, extra);
    };
  }

  get sessionId(): string {
    // The SDK reads "no session yet" as undefined, so it must not be turned into text.
    return this.#inner.sessionId as string;
  }

  /** The protocol version the client settled on at initialize, once it has. */
  negotiatedVersion: string | undefined;

  setProtocolVersion(version: string): void {
    this.negotiatedVersion = version;
    this.#inner.setProtocolVersion?.(version);
  }

  start(): Promise<void> {
    return this.#inner.start();
  }

  send(message: JSONRPCMessage, options?: never): Promise<void> {
    if ("method" in message && "id" in message && message.method === "tools/call") {
      this.callIds.push(message.id);
    }
    return this.#inner.send(message, options);
  }

  close(): Promise<void> {
    return this.#inner.close();
  }
}

/** Newline-delimited JSON-RPC over a pair of in-process streams (the stdio runtime's own streams). */
export class StreamTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly #toServer: Writable;
  readonly #fromServer: Readable;

  constructor(toServer: Writable, fromServer: Readable) {
    this.#toServer = toServer;
    this.#fromServer = fromServer;
  }

  async start(): Promise<void> {
    createInterface({ input: this.#fromServer }).on("line", (text) => {
      if (text.trim() === "") return;
      this.onmessage?.(JSON.parse(text) as JSONRPCMessage);
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    this.#toServer.write(`${JSON.stringify(message)}\n`);
  }

  async close(): Promise<void> {
    this.onclose?.();
  }
}

/** Calls a server object's `handle` directly (a hardened server built with the kit). */
export class DirectTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly #handle: (message: unknown) => Promise<unknown>;

  constructor(handle: (message: unknown) => Promise<unknown>) {
    this.#handle = handle;
  }

  async start(): Promise<void> {}

  async send(message: JSONRPCMessage): Promise<void> {
    const reply = await this.#handle(message);
    if (reply !== undefined) queueMicrotask(() => this.onmessage?.(reply as JSONRPCMessage));
  }

  async close(): Promise<void> {
    this.onclose?.();
  }
}

/**
 * A fetch that tries once more when a kept-alive connection was reset before the server saw the
 * request. After a server restart the first request on an old pooled connection fails that way;
 * a client library reconnects, and so does this.
 */
async function fetchOnce(input: string | URL | Request, init: RequestInit): Promise<Response> {
  try {
    return await fetch(input, init);
  } catch (error) {
    const code = (error as { cause?: { code?: string } }).cause?.code;
    if (code !== "ECONNRESET" && code !== "UND_ERR_SOCKET") throw error;
    return fetch(input, init);
  }
}

/**
 * The SDK's streamable HTTP transport, exactly as the SDK sends it (protocol 2025-11-25: a
 * session id after initialize and the protocol version header, no per-request routing headers).
 */
export function httpTransport(url: string): Transport {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    fetch: (input, init) => fetchOnce(input, init ?? {}),
  });
  // The SDK's class types its optional session id loosely; the interface it implements is exact.
  return transport as unknown as Transport;
}

export interface ReferenceSession {
  readonly client: Client;
  readonly transport: ReferenceTransport;
  /** Calls a tool and returns what the SDK returns. A rule it enforces throws, and so fails the test. */
  call(
    tool: string,
    args: Record<string, unknown>,
    meta?: Record<string, unknown>,
  ): Promise<CallToolResult>;
  /** Cancels the latest tools/call, as a client does after its timeout fired just as the reply arrived. */
  cancelLatest(): Promise<void>;
  close(): Promise<void>;
}

/** Connects the reference client, and lists the tools so it knows each tool's output schema. */
export async function connectReference(inner: Transport): Promise<ReferenceSession> {
  const transport = new ReferenceTransport(inner);
  const client = new Client({ name: "reference-client", version: "0" }, { capabilities: {} });
  await client.connect(transport);
  await client.listTools();
  return {
    client,
    transport,
    async call(tool, args, meta = {}) {
      return (await client.callTool({
        name: tool,
        arguments: args,
        ...(Object.keys(meta).length === 0 ? {} : { _meta: meta }),
      })) as CallToolResult;
    },
    async cancelLatest() {
      const requestId = transport.callIds.at(-1);
      if (requestId === undefined) throw new Error("no tool call was sent yet");
      await client.notification({
        method: "notifications/cancelled",
        params: { requestId, reason: "timed out" },
      });
    },
    close: () => client.close(),
  };
}
