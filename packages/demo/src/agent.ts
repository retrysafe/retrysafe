/**
 * The demo's stand-in for an AI agent: a small MCP client that behaves the way many clients do
 * (the specification does not require it). When a reply never arrives, it asks again with a new request.
 *
 * It talks to something that behaves like a server over a `LineSession` (a plain stdio server
 * behind the fault relay, or the RetrySafe runtime in front of one).
 */
import { type LineSession, RELAY_EVENT_METHOD, type RelayEvent } from "@retrysafe/tester";

export type AgentReply =
  | {
      readonly kind: "answer";
      /** The tool result says it failed, or the server answered with an error. */
      readonly isError: boolean;
      /** The text the agent would read. */
      readonly text: string;
      readonly structured: Readonly<Record<string, unknown>>;
    }
  | { readonly kind: "lost"; readonly reason: string };

const LOST_EVENTS: ReadonlySet<string> = new Set([
  "request-dropped",
  "response-dropped",
  "stream-broken",
  "server-killed",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(result: Record<string, unknown>): string {
  const content = Array.isArray(result.content) ? result.content : [];
  return content
    .filter(isRecord)
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .filter((text) => text !== "")
    .join(" ");
}

interface Waiter {
  resolve(reply: AgentReply): void;
}

export class Agent {
  readonly #session: LineSession;
  readonly #timeoutMs: number;
  readonly #waiting = new Map<number, Waiter>();
  readonly #plain = new Map<number, (message: Record<string, unknown>) => void>();
  #next = 1;

  constructor(session: LineSession, timeoutMs = 8000) {
    this.#session = session;
    this.#timeoutMs = timeoutMs;
    session.onMessage((message) => this.#onMessage(message));
    void session.closed.then(() => {
      for (const [id, waiter] of [...this.#waiting]) {
        this.#waiting.delete(id);
        waiter.resolve({ kind: "lost", reason: "the connection ended" });
      }
    });
  }

  #onMessage(message: unknown): void {
    if (!isRecord(message)) return;
    if (message.method === RELAY_EVENT_METHOD && isRecord(message.params)) {
      const event = message.params as unknown as RelayEvent;
      if (LOST_EVENTS.has(event.event) && typeof event.requestId === "number") {
        const waiter = this.#waiting.get(event.requestId);
        if (waiter !== undefined) {
          this.#waiting.delete(event.requestId);
          waiter.resolve({ kind: "lost", reason: event.event });
        }
      }
      return;
    }
    if (message.method !== undefined || typeof message.id !== "number") return;
    const plain = this.#plain.get(message.id);
    if (plain !== undefined) {
      this.#plain.delete(message.id);
      plain(message);
      return;
    }
    const waiter = this.#waiting.get(message.id);
    if (waiter === undefined) return;
    this.#waiting.delete(message.id);
    const error = isRecord(message.error) ? message.error : null;
    if (error !== null) {
      waiter.resolve({
        kind: "answer",
        isError: true,
        text: typeof error.message === "string" ? error.message : "error",
        structured: {},
      });
      return;
    }
    const result = isRecord(message.result) ? message.result : {};
    waiter.resolve({
      kind: "answer",
      isError: result.isError === true,
      text: textOf(result),
      structured: isRecord(result.structuredContent) ? result.structuredContent : {},
    });
  }

  /** A request that is not a tool call. Resolves with the whole reply message. */
  #request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#plain.delete(id);
        reject(new Error(`no reply to ${method} within ${this.#timeoutMs} ms`));
      }, this.#timeoutMs);
      this.#plain.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      this.#session.send({ jsonrpc: "2.0", id, method, params: { ...params, _meta: {} } });
    });
  }

  async initialize(): Promise<void> {
    await this.#request("initialize", {
      protocolVersion: "2026-07-28",
      capabilities: {},
      clientInfo: { name: "demo-agent", version: "0.0.0" },
    });
  }

  /**
   * Call a tool. Each call is a new request with a new id. Resolves with the reply, or `lost`
   * when the wire says the reply is not coming (or nothing arrives within the timeout).
   */
  callTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    meta: Readonly<Record<string, unknown>> = {},
  ): Promise<AgentReply> {
    const id = this.#next++;
    return new Promise<AgentReply>((resolve) => {
      const timer = setTimeout(() => {
        if (this.#waiting.delete(id)) resolve({ kind: "lost", reason: "timeout" });
      }, this.#timeoutMs);
      this.#waiting.set(id, {
        resolve: (reply) => {
          clearTimeout(timer);
          resolve(reply);
        },
      });
      this.#session.send({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args, _meta: meta },
      });
    });
  }

  close(): Promise<void> {
    return this.#session.close();
  }
}
