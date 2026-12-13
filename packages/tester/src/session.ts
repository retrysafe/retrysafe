/**
 * A running server as the harness sees it (a line session), and the naive MCP client that
 * drives it. The client behaves as many clients do (the specification does not require it): when a call
 * is lost it issues the same request again, as a NEW request with a new id.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { MCP_PROTOCOL_VERSION } from "./fake-server.ts";
import { TOOL_KEY_ARGUMENT } from "./key-names.ts";
import type { RelayEventName, ServerCommand } from "./transport.ts";
import {
  environmentFor,
  RELAY_EVENT_METHOD,
  RELAY_RELEASE_METHOD,
  type RelayEvent,
} from "./transport.ts";

/** Newline-delimited JSON-RPC to and from something that behaves like a server. */
export interface LineSession {
  send(message: unknown): void;
  onMessage(listener: (message: unknown) => void): void;
  /** Settles when the other side has gone: the process exited or the runtime shut down. */
  readonly closed: Promise<void>;
  /** End the input and wait for the other side to finish (it is stopped if it takes too long). */
  close(): Promise<void>;
  /** Stop it now. */
  kill(): void;
}

/** Starts the thing a client talks to. The runtime mode supplies its own. */
export interface LaunchSpec {
  /** The server, already wrapped in the fault relay. */
  readonly server: ServerCommand;
  /** Where a runtime keeps its record. Direct mode ignores it. */
  readonly ledgerPath: string;
  readonly serverId: string;
}

export type SessionLauncher = (spec: LaunchSpec) => Promise<LineSession>;

const CLOSE_GRACE_MS = 4000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Direct mode: talk to the process itself. */
export const launchDirect: SessionLauncher = async (spec) => {
  const child = spawn(spec.server.command, [...spec.server.args], {
    stdio: ["pipe", "pipe", "ignore"],
    ...(spec.server.cwd === undefined ? {} : { cwd: spec.server.cwd }),
    env: environmentFor(spec.server),
  });
  try {
    await new Promise<void>((ok, fail) => {
      child.once("spawn", ok);
      child.once("error", fail);
    });
  } catch (error) {
    throw new Error(
      `Could not start the server command "${spec.server.command}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const childIn = child.stdin;
  const childOut = child.stdout;
  childIn.on("error", () => {});
  const listeners: Array<(message: unknown) => void> = [];
  createInterface({ input: childOut, crlfDelay: Number.POSITIVE_INFINITY }).on("line", (text) => {
    if (text.trim() === "") return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    for (const listener of listeners) listener(message);
  });
  const closed = new Promise<void>((ok) => child.once("close", () => ok()));
  return {
    send(message) {
      if (childIn.writable) childIn.write(`${JSON.stringify(message)}\n`, () => {});
    },
    onMessage(listener) {
      listeners.push(listener);
    },
    closed,
    async close() {
      if (childIn.writable) childIn.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), CLOSE_GRACE_MS);
      timer.unref();
      await closed;
      clearTimeout(timer);
    },
    kill() {
      child.kill("SIGKILL");
    },
  };
};

/** The most calls the harness may make in one run (at most 500 per server). */
export class CallBudget {
  readonly max: number;
  #used = 0;

  constructor(max: number) {
    this.max = max;
  }

  get used(): number {
    return this.#used;
  }

  take(): void {
    if (this.#used >= this.max) {
      throw new BudgetExhaustedError(this.max);
    }
    this.#used += 1;
  }
}

export class BudgetExhaustedError extends Error {
  constructor(max: number) {
    super(`The limit of ${max} tool calls for this run has been reached.`);
    this.name = "BudgetExhaustedError";
  }
}

export type LostReason =
  | "request-dropped"
  | "request-held"
  | "response-dropped"
  | "response-held"
  | "stream-broken"
  | "server-killed"
  | "session-closed"
  | "timeout";

const LOST_BY_EVENT: Readonly<Partial<Record<RelayEventName, LostReason>>> = {
  "request-dropped": "request-dropped",
  "request-held": "request-held",
  "response-dropped": "response-dropped",
  "response-held": "response-held",
  "stream-broken": "stream-broken",
  "server-killed": "server-killed",
};

export interface ToolReply {
  readonly kind: "reply";
  readonly requestId: number;
  /** The tool result says it failed, or the server answered with a JSON-RPC error. */
  readonly isError: boolean;
  readonly rpcErrorCode: number | null;
  /** The `id` the server returned for what it created, if any. */
  readonly effectId: string | null;
  /** A `retrysafe.*` code when the RetrySafe runtime answered instead of the server. */
  readonly runtimeCode: string | null;
  /** The runtime said the action already happened and did not run it again. */
  readonly deduplicated: boolean;
  /**
   * The words of the answer (the text parts of the result, or the error message), cut to a few
   * thousand characters. Kept in memory for the caller to read; it is never put in a report.
   */
  readonly text?: string;
}

export interface ToolLost {
  readonly kind: "lost";
  readonly requestId: number;
  readonly reason: LostReason;
}

export type CallOutcome = ToolReply | ToolLost;

/** One request the client put on the wire, for the report. */
export interface SentRequest {
  /** 1-based order within the scenario. */
  readonly n: number;
  readonly requestId: number;
  readonly method: string;
  readonly tool: string | null;
  /** The idempotency key it carried, if any. */
  readonly key: string | null;
  /** Where the key was carried. */
  readonly keyIn: readonly ("argument" | "meta")[];
  /** What came of it, in a few plain words. */
  outcome: string;
}

export interface McpTestClientOptions {
  readonly budget: CallBudget;
  /** Gives up on a reply that nothing explains. Default 10000. */
  readonly timeoutMs?: number;
  /** How long `initialize` may take, when that is longer than `timeoutMs` (a big server starts slowly). */
  readonly initializeTimeoutMs?: number;
  /** The name of the tool argument that carries the key, when a profile named one. */
  readonly keyArgument?: () => string | null;
}

function describeKey(
  args: Readonly<Record<string, unknown>>,
  meta: Readonly<Record<string, unknown>>,
  keyArgument: string | null,
): { key: string | null; keyIn: ("argument" | "meta")[] } {
  const keyIn: ("argument" | "meta")[] = [];
  let key: string | null = null;
  for (const [name, value] of Object.entries(args)) {
    if ((TOOL_KEY_ARGUMENT.test(name) || name === keyArgument) && typeof value === "string") {
      keyIn.push("argument");
      key = value;
      break;
    }
  }
  if (typeof meta.idempotencyKey === "string") {
    keyIn.push("meta");
    key ??= meta.idempotencyKey;
  }
  return { key, keyIn };
}

/** The most characters of an answer's words that are kept. */
const MAX_REPLY_TEXT = 4000;

/** The text parts of a tool result, or the message of a JSON-RPC error, joined and cut short. */
function replyTextFrom(result: unknown, error: Record<string, unknown> | null): string {
  const parts: string[] = [];
  if (error !== null && typeof error.message === "string") parts.push(error.message);
  if (isRecord(result) && Array.isArray(result.content)) {
    for (const item of result.content) {
      if (isRecord(item) && typeof item.text === "string") parts.push(item.text);
    }
  }
  if (isRecord(result) && isRecord(result.structuredContent) && parts.length === 0) {
    parts.push(JSON.stringify(result.structuredContent));
  }
  return parts.join("\n").slice(0, MAX_REPLY_TEXT);
}

function effectIdFrom(result: unknown): string | null {
  if (!isRecord(result)) return null;
  const structured = result.structuredContent;
  if (isRecord(structured) && typeof structured.id === "string") return structured.id;
  return null;
}

/**
 * The `_meta` key on which a RetrySafe runtime or hardened server marks an answer that hands back
 * an earlier result (see `REPEAT_META_KEY` in @retrysafe/core). The marker is never in the
 * result's structured content.
 */
const REPEAT_META_KEY = "com.retrysafe/repeat";

function repeatMarkerOf(result: unknown): Record<string, unknown> | null {
  if (!isRecord(result) || !isRecord(result._meta)) return null;
  const marker = result._meta[REPEAT_META_KEY];
  return isRecord(marker) ? marker : null;
}

/**
 * The `_meta` key under which RetrySafe's own answers carry their machine-readable payload (see
 * `ANSWER_META_KEY` in @retrysafe/core). A tool that declares an output schema gets nothing in
 * `structuredContent`, so the payload is read from here first.
 */
const ANSWER_META_KEY = "com.retrysafe/answer";

export function runtimeCodeFrom(result: unknown): string | null {
  if (!isRecord(result)) return null;
  if (repeatMarkerOf(result) !== null) return "retrysafe.deduplicated";
  const answer = isRecord(result._meta) ? result._meta[ANSWER_META_KEY] : undefined;
  if (isRecord(answer) && typeof answer.code === "string") {
    return answer.code.startsWith("retrysafe") ? answer.code : null;
  }
  // Servers that still send the payload as structured content.
  const structured = result.structuredContent;
  if (isRecord(structured) && typeof structured.code === "string") {
    return structured.code.startsWith("retrysafe") ? structured.code : null;
  }
  return null;
}

function isDeduplicated(result: unknown): boolean {
  return repeatMarkerOf(result)?.deduplicated === true;
}

interface Waiter {
  resolve(outcome: CallOutcome): void;
  readonly request: SentRequest;
}

/**
 * One tool call's span in time, from when it was sent until the server was done with it: its
 * answer arrived (on time or late), the relay saw the answer and dropped or held it, the relay never
 * passed the request on, the server was stopped, or the connection ended. A call the client gave up
 * on (a timeout, a request the relay is holding) stays open: the server may still act on it. The
 * harness uses these spans to tell which call, if any, a provider write belongs to. Kept in memory
 * only; never in a report.
 */
export interface CallSpanRecord {
  readonly requestId: number;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  /** Milliseconds since the epoch (Date.now), the clock the stand-in records writes with. */
  readonly startMs: number;
  endMs: number | null;
  /** How the server answered: ok, error, or not seen. */
  answer: "ok" | "error" | null;
}

/**
 * How long a call stays open after its connection ended on its own (not closed by the harness):
 * the relay is gone, but a server that outlived it may still act on the call.
 */
export const ORPHAN_GRACE_MS = 10_000;

/** Relay events after which the server has finished with a request (or never got it). */
const CALL_DONE_EVENTS: ReadonlySet<RelayEventName> = new Set<RelayEventName>([
  "request-dropped",
  "response-dropped",
  "response-held",
  "response-late",
  "stream-broken",
  "server-killed",
]);

export class McpTestClient {
  readonly requests: SentRequest[] = [];
  /** Every tool call's span in time (see `CallSpanRecord`). */
  readonly calls: CallSpanRecord[] = [];
  /** Replies that arrived after their call had already been given up on. */
  readonly lateReplies: number[] = [];
  readonly events: RelayEvent[] = [];
  readonly #session: LineSession;
  readonly #budget: CallBudget;
  readonly #timeoutMs: number;
  readonly #initializeTimeoutMs: number;
  readonly #keyArgument: (() => string | null) | undefined;
  readonly #waiting = new Map<number, Waiter>();
  readonly #plain = new Map<number, (message: Record<string, unknown>) => void>();
  readonly #eventWaiters: Array<{ name: RelayEventName; resolve: () => void }> = [];
  readonly #consumed = new Set<RelayEvent>();
  #next = 1;
  #closed = false;
  /** True once the harness asked for the connection to end. */
  #closing = false;

  constructor(session: LineSession, options: McpTestClientOptions) {
    this.#session = session;
    this.#budget = options.budget;
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#initializeTimeoutMs = Math.max(this.#timeoutMs, options.initializeTimeoutMs ?? 0);
    this.#keyArgument = options.keyArgument;
    session.onMessage((message) => this.#onMessage(message));
    void session.closed.then(() => {
      this.#closed = true;
      // Closed by the harness, the relay waits for the server to exit, so nothing more can come of
      // an open call. Ended on its own, the server may have outlived the relay.
      const end = Date.now() + (this.#closing ? 0 : ORPHAN_GRACE_MS);
      for (const call of this.calls) if (call.endMs === null) call.endMs = end;
      for (const [id, waiter] of [...this.#waiting]) {
        this.#waiting.delete(id);
        waiter.request.outcome = "lost: the connection ended";
        waiter.resolve({ kind: "lost", requestId: id, reason: "session-closed" });
      }
      for (const [id, resolve] of [...this.#plain]) {
        this.#plain.delete(id);
        resolve({ error: { code: -32000, message: "the connection ended" } });
      }
    });
  }

  get closed(): Promise<void> {
    return this.#session.closed;
  }

  #onMessage(message: unknown): void {
    if (!isRecord(message)) return;
    if (message.method === RELAY_EVENT_METHOD && isRecord(message.params)) {
      const event = message.params as unknown as RelayEvent;
      this.events.push(event);
      if (CALL_DONE_EVENTS.has(event.event) && typeof event.requestId === "number") {
        this.#endCall(event.requestId, null);
      }
      const lost = LOST_BY_EVENT[event.event];
      if (lost !== undefined && typeof event.requestId === "number") {
        const waiter = this.#waiting.get(event.requestId);
        if (waiter !== undefined) {
          this.#waiting.delete(event.requestId);
          waiter.request.outcome = `lost: ${lost}`;
          waiter.resolve({ kind: "lost", requestId: event.requestId, reason: lost });
        }
      }
      for (const w of [...this.#eventWaiters]) {
        if (w.name === event.event) {
          this.#consumed.add(event);
          this.#eventWaiters.splice(this.#eventWaiters.indexOf(w), 1);
          w.resolve();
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
    const error = isRecord(message.error) ? message.error : null;
    const result = message.result;
    const isError = error !== null || (isRecord(result) && result.isError === true);
    this.#endCall(message.id, isError ? "error" : "ok");
    if (waiter === undefined) {
      this.lateReplies.push(message.id);
      return;
    }
    this.#waiting.delete(message.id);
    const outcome: ToolReply = {
      kind: "reply",
      requestId: message.id,
      isError,
      rpcErrorCode: error !== null && typeof error.code === "number" ? error.code : null,
      effectId: isError ? null : effectIdFrom(result),
      runtimeCode: runtimeCodeFrom(result),
      deduplicated: isDeduplicated(result),
      text: replyTextFrom(result, error),
    };
    waiter.request.outcome = describeReply(outcome);
    waiter.resolve(outcome);
  }

  /** Marks a call's span as ended now, keeping the first end and the first answer seen. */
  #endCall(requestId: number, answer: "ok" | "error" | null): void {
    const call = this.calls.find((c) => c.requestId === requestId);
    if (call === undefined) return;
    if (call.endMs === null) call.endMs = Date.now();
    if (call.answer === null && answer !== null) call.answer = answer;
  }

  /** A request that is not a tool call (initialize, tools/list). */
  request(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = this.#timeoutMs,
  ): Promise<Record<string, unknown>> {
    if (this.#closed) return Promise.reject(new Error("the connection has ended"));
    const id = this.#next++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#plain.delete(id);
        reject(new Error(`no reply to ${method} within ${timeoutMs} ms`));
      }, timeoutMs);
      this.#plain.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      this.#session.send({ jsonrpc: "2.0", id, method, params: { ...params, _meta: {} } });
    });
  }

  async initialize(): Promise<{ name: string; version: string; protocolVersion: string }> {
    const reply = await this.request(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "retrysafe-test", version: "0.0.0" },
      },
      this.#initializeTimeoutMs,
    );
    const result = isRecord(reply.result) ? reply.result : {};
    const info = isRecord(result.serverInfo) ? result.serverInfo : {};
    return {
      name: typeof info.name === "string" ? info.name : "unknown",
      version: typeof info.version === "string" ? info.version : "unknown",
      protocolVersion:
        typeof result.protocolVersion === "string" ? result.protocolVersion : "unknown",
    };
  }

  async listTools(): Promise<Array<Record<string, unknown>>> {
    const reply = await this.request("tools/list");
    const result = isRecord(reply.result) ? reply.result : {};
    return Array.isArray(result.tools) ? result.tools.filter(isRecord) : [];
  }

  /**
   * Call a tool. Resolves with the server's reply, or with `lost` when the transport says the
   * reply is not coming (or nothing arrives within the timeout). Each call is a new request.
   */
  callTool(
    tool: string,
    args: Readonly<Record<string, unknown>>,
    meta: Readonly<Record<string, unknown>> = {},
  ): Promise<CallOutcome> {
    this.#budget.take();
    const id = this.#next++;
    const { key, keyIn } = describeKey(args, meta, this.#keyArgument?.() ?? null);
    const request: SentRequest = {
      n: this.requests.length + 1,
      requestId: id,
      method: "tools/call",
      tool,
      key,
      keyIn,
      outcome: "waiting",
    };
    this.requests.push(request);
    const startMs = Date.now();
    this.calls.push({
      requestId: id,
      tool,
      args,
      startMs,
      endMs: this.#closed ? startMs : null,
      answer: null,
    });
    if (this.#closed) {
      request.outcome = "lost: the connection ended";
      return Promise.resolve({ kind: "lost", requestId: id, reason: "session-closed" });
    }
    return new Promise<CallOutcome>((resolve) => {
      const timer = setTimeout(() => {
        if (this.#waiting.delete(id)) {
          request.outcome = "lost: timeout";
          resolve({ kind: "lost", requestId: id, reason: "timeout" });
        }
      }, this.#timeoutMs);
      this.#waiting.set(id, {
        request,
        resolve: (outcome) => {
          clearTimeout(timer);
          resolve(outcome);
        },
      });
      this.#session.send({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: tool, arguments: args, _meta: meta },
      });
    });
  }

  /** Tell the relay to let everything it is holding go. */
  release(): void {
    this.#session.send({ jsonrpc: "2.0", method: RELAY_RELEASE_METHOD });
  }

  /** Resolves when the relay reports `name` (once per event). Rejects after the timeout. */
  waitForEvent(name: RelayEventName): Promise<void> {
    if (this.events.some((e) => e.event === name && !this.#consumed.has(e))) {
      const found = this.events.find((e) => e.event === name && !this.#consumed.has(e));
      if (found !== undefined) this.#consumed.add(found);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`the relay never reported ${name} within ${this.#timeoutMs} ms`));
      }, this.#timeoutMs);
      this.#eventWaiters.push({
        name,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      });
    });
  }

  close(): Promise<void> {
    this.#closing = true;
    return this.#session.close();
  }

  kill(): void {
    this.#closing = true;
    this.#session.kill();
  }
}

function describeReply(reply: ToolReply): string {
  if (reply.runtimeCode !== null) return `reply from the RetrySafe runtime: ${reply.runtimeCode}`;
  if (reply.rpcErrorCode !== null) return `reply: error ${reply.rpcErrorCode}`;
  if (reply.isError) return "reply: the tool reported an error";
  return reply.effectId === null ? "reply: ok" : `reply: ok, id ${reply.effectId}`;
}
