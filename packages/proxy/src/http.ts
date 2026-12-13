/**
 * Transparent streamable-HTTP proxy for an MCP server.
 *
 *   client <-> proxy (local HTTP) <-> upstream MCP endpoint
 *
 * MCP 2026-07-28: every JSON-RPC request is its own POST, answered with JSON or with an SSE
 * stream scoped to that request. There are no sessions and no resuming. A broken stream loses
 * the request, and the client sends it again as a NEW request with a new
 * request id (many clients do; the specification does not require it). For a mutating tool that is exactly how a blind duplicate happens, so a re-issue
 * carries no memory of the first attempt unless RetrySafe supplies it.
 *
 * The proxy forwards everything untouched except a `tools/call` for a mutating tool. That goes
 * through the core guard: the operation is written to the ledger before anything is sent, the
 * upstream request carries the guard `_meta` and the header Mcp-Param-Retrysafe-Operation, and a
 * re-issue of a call whose outcome is unknown is stopped (see the guard's no-ID matching).
 *
 * A confirmed reply that never reached the client is recorded as not delivered, so the client's
 * re-issue gets the original result instead of a second send. Without that, a client that hangs
 * up and re-issues after the upstream committed would be charged twice. Over
 * HTTP the evidence must be about that call's own request and response, because every client of
 * this runtime picks its own request ids and there are no sessions to tell them apart:
 * - the client hung up, or aborted, before the reply was fully written, or the write failed;
 * - a `notifications/cancelled` arrives on a separate POST that cannot be tied to a client, so
 *   it is applied to every guarded call with that request id that is running or finished
 *   within the last two minutes (`recentCallRetentionMs`). A late cancel, after the reply was
 *   fully written, means the client discarded that reply. When it matches several calls, it
 *   cannot be tied to one, so each is treated as not delivered. A wrong match
 *   only turns that call's next identical no-ID call into a marked repeat answer: safe, and
 *   never silent. With no match it is ignored (and logged at debug level).
 * Every answer that hands back an earlier result is marked as a repeat (see wire.ts), and the
 * flag is cleared only once that answer has been fully written.
 *
 * Accepted limit, clients across a network: the hang-up check is designed for a client on the
 * same machine, whose hang-up reaches the runtime before it finishes writing the reply. A remote
 * client whose hang-up is still in transit when the reply is written, and that sends no cancel
 * within the retention time, is treated as having received the reply. If it then re-issues with
 * no operation ID, it may be charged twice. Callers who cannot pass an operation ID should run
 * the runtime on the agent's own machine. RetrySafe cannot see that signal in time (see
 * docs/limits.md).
 *
 * A guarded call's reply. When the upstream answers with one JSON body, the client gets one JSON
 * reply. When it answers with an event stream (and the client accepts one), the client gets an
 * event stream too: every upstream message on it (progress and other notifications, and requests
 * from the server to the client such as elicitation, sampling and roots) is forwarded as it
 * arrives, except the final reply to the call. That one is recorded through the guard and
 * replaced by RetrySafe's own answer, the same answer the JSON path gives, as the last event.
 * The client answers a server's request on a separate POST, which is relayed like any message
 * that is not a tool call. `callTimeoutMs` is an idle timeout: it starts again at every message
 * from the upstream, and is paused while a server request waits for the client: one forwarded
 * on the call's own stream, or, in the same session, one seen on the session's relayed GET stream
 * (keyed by session id and request id). `callMaxMs` caps the whole call and counts while paused.
 * Comment lines (keep-alives) are forwarded and do not count as messages, and a call's stream is
 * capped at 16 MB in total. Upstream event ids are never forwarded, so a client cannot resume a
 * guarded call's stream through the runtime; a client whose connection drops sends the call again
 * with the same operation ID and gets the kept result, except that a call waiting on that
 * client's answer to a question ends uncertain (docs/limits.md).
 *
 * "URL elicitation required" (JSON-RPC error -32042, MCP 2025-11-25) is taken as proof that the
 * server ran nothing: the attempt is recorded as not sent and the server's error goes to the
 * client unchanged apart from the request id (wire.ts). On a re-send of an uncertain operation
 * it proves nothing about the earlier attempt, so the operation stays blocked, and the error is
 * still passed on.
 *
 * MCP 2025-11-25 also works through it, with these differences from
 * 2026-07-28, all of which only happen when the upstream uses them:
 * - Headers. `MCP-Protocol-Version`, `Mcp-Session-Id` and every other header the client sends
 *   are passed on, and the upstream's own headers come back (an `initialize` answer carries the
 *   session id).
 * - Sessions. A GET (the server-to-client stream) and a DELETE (end the session) that carry a
 *   session id are relayed; neither can start a tool call. Without a session id they are refused
 *   with 405, as 2026-07-28 says, so a 2025-11-25 server that offers a GET stream without
 *   sessions cannot send on it through the runtime (docs/limits.md). On stop, relayed session
 *   streams are closed at once.
 * - An ended session. A guarded call sent with a session id and answered 404 (or 400 with a
 *   JSON-RPC error and no result, as the SDK's example servers answer) was refused unread: on a
 *   first send it is recorded as not sent, so the same operation ID may be sent again, and the
 *   upstream's answer is passed to the client unchanged so it starts a new session. On a re-send
 *   of an uncertain call it proves nothing: the call stays blocked, and the answer is still
 *   passed on.
 * - Polling and resuming. When the upstream ends a guarded call's stream before the final reply
 *   after sending event ids, the runtime itself resumes it with a GET carrying `Last-Event-ID`
 *   and the session id, after the upstream's `retry` time, within the idle timeout, and keeps
 *   forwarding on the same client stream. A stream that cannot be resumed ends uncertain.
 * Under 2026-07-28 there are no sessions and no event ids, so these four never apply. The stream
 * forwarding described above applies under both versions.
 *
 * Only one proxy may use a ledger at a time (see core's lock).
 */
import { mkdirSync } from "node:fs";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import {
  createGuard,
  type GuardDispatch,
  type GuardResult,
  INTERNAL_ERROR_TEXT,
  type Ledger,
  newOperationId,
  openLedger,
} from "@retrysafe/core";
import type { Profile } from "@retrysafe/profiles";
import { IdleTimer, pastCapReply, responseIds } from "./call-limit.js";
import {
  cancelledRequestId,
  checkRulesKnown,
  defaultLedgerPath,
  errorReply,
  forwardedParams,
  type GuardClockOptions,
  guardClockOptions,
  guardRequestFrom,
  idRefusalReply,
  ledgerIdentityRules,
  type McpKeyCarrier,
  readBeforeRuleChange,
  type ToolCallPlan,
  ToolPolicy,
} from "./common.js";
import {
  type AbortState,
  errorText,
  MAX_REPLY_BYTES,
  readUpstreamReply,
  replyForFetchError,
  type SseEvent,
  SseParser,
  type StreamHooks,
  type UpstreamRefusal,
} from "./http-wire.js";
import { acquireLedgerLock, type LedgerLock } from "./lock.js";
import {
  type ChildReply,
  guardResultToReply,
  idKey,
  isJsonRpcId,
  isRecord,
  isRequest,
  type JsonRpcId,
  PROXY_ID_PREFIX,
  type ReplyCapture,
  rpcError,
  toDispatchOutcome,
} from "./wire.js";

/** Carries the operation ID for gateways that cannot read bodies (x-mcp-header). */
export const OPERATION_HEADER = "Mcp-Param-Retrysafe-Operation";

export interface HttpProxyOptions extends GuardClockOptions {
  /** The MCP endpoint to protect, e.g. `https://example.com/mcp`. Must be http or https. */
  readonly upstreamUrl: string;
  readonly listen: { readonly host?: string; readonly port: number };
  /**
   * Default: `<serverId>.db` in the per-user state folder (`$XDG_STATE_HOME/retrysafe`, else
   * `~/.retrysafe`), whatever `cwd` is. A relative path is resolved against `cwd`. The folder is
   * created.
   */
  readonly ledgerPath?: string;
  /** Names this server in the ledger. Use the same value every run. */
  readonly serverId: string;
  /** Effect Profiles by name. */
  readonly profiles?: Readonly<Record<string, Profile>>;
  /** Tool name to the name of a profile in `profiles`. */
  readonly toolProfileMap?: Readonly<Record<string, string>>;
  /**
   * Tool name to how the upstream receives the idempotency key. With it, a lost reply for a tool
   * whose profile allows it is recovered by sending the same request again with the same key
   * (see `ToolPolicy`). Without it nothing is ever re-sent: a lost reply stays uncertain, even
   * if the upstream declares an argument of its own in tools/list (that is used only to read the
   * agent's operation ID). `{ kind: "none" }` makes the runtime ignore that declaration.
   */
  readonly keyCarriers?: Readonly<Record<string, McpKeyCarrier>>;
  /**
   * Where plain warnings about key carriers go (see `ToolPolicyOptions.warn`): the start-up
   * warning for a meta carrier, and the refusal of an argument the tool's input does not list.
   */
  readonly warn?: (message: string) => void;
  /** Believe the server's own tool annotations (e.g. readOnlyHint). Default false. */
  readonly trustServerAnnotations?: boolean;
  /**
   * How long a guarded call may go without a message from the upstream before it is treated as
   * lost. Default 30000. It is an idle timeout: it starts when the call is sent, starts again at
   * every message on the call's reply stream, and is paused while a request the upstream sent
   * to the client (elicitation, sampling, roots) is waiting for the client's answer, whether it
   * was sent on the call's own stream or, in the same session, on the session's GET stream. A
   * reply that comes as one JSON body must arrive within it from the send. Keep-alive comments
   * do not count as messages.
   */
  readonly callTimeoutMs?: number;
  /**
   * The most one guarded call may take in all, from the moment it is sent. Default 600000 (10
   * minutes). Unlike `callTimeoutMs` it also counts while a question to the client is waiting, so
   * a call cannot hang forever. A call that reaches it ends as uncertain if it may have run,
   * exactly as an idle timeout does. A server's `retry` hint that would wait past either limit
   * ends the call the same way, without waiting.
   */
  readonly callMaxMs?: number;
  /** Injectable for tests. Default: the global fetch. */
  readonly fetch?: typeof globalThis.fetch;
  readonly cwd?: string;
  /** How long in-flight requests get to finish after `stop()` before they are cut off. Default 5000. */
  readonly shutdownGraceMs?: number;
  /** Debug-level log lines, such as an ignored cancel. Default: dropped. */
  readonly debug?: (message: string) => void;
  /**
   * How long a finished guarded call is remembered by its request id, so a cancel that arrives
   * after its reply was written (the client discarded that reply) can still be applied to it.
   * Default 120000 (2 minutes). 0 turns late cancels off.
   */
  readonly recentCallRetentionMs?: number;
}

export interface HttpProxy {
  readonly ledgerPath: string;
  /** Operations a previous run left mid-call, now marked uncertain. */
  readonly recovered: readonly string[];
  readonly host: string;
  readonly port: number;
  /** Where to point the client: the listen address with the upstream path (never its query string, which may hold a secret). */
  readonly url: string;
  /** Settles once `stop()` has finished: requests ended, ledger closed, lock released. */
  readonly done: Promise<void>;
  /** Stop taking requests, let in-flight ones finish (up to the grace period), then shut down. */
  stop(): Promise<void>;
}

const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const DEFAULT_CALL_MAX_MS = 600_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;
const DEFAULT_RECENT_CALL_RETENTION_MS = 120_000;
const MAX_RECENT_CALLS = 10_000;
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const MAX_CACHED_LIST_BYTES = 8 * 1024 * 1024;

/** Headers that describe one connection, not the message. They are never forwarded. */
const HOP_BY_HOP: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Also dropped on the way to the upstream: fetch sets its own, and we may change the body. */
const DROP_TO_UPSTREAM: ReadonlySet<string> = new Set([
  "host",
  "content-length",
  "accept-encoding",
  "expect",
]);

/** Also dropped on the way back: fetch has already decoded the body. */
const DROP_TO_CLIENT: ReadonlySet<string> = new Set(["content-length", "content-encoding"]);

function upstreamHeaders(incoming: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(incoming)) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || DROP_TO_UPSTREAM.has(lower) || value === undefined) continue;
    out[lower] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

/** Visible ASCII only, so it is safe as a plain header value (spec: Value Encoding). */
function headerSafe(value: string): boolean {
  return /^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/.test(value) && !/^=\?base64\?.*\?=$/.test(value);
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return undefined;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((ok) => {
    const timer = setTimeout(ok, ms);
    timer.unref();
  });
}

class RequestTooLarge extends Error {}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) {
        fail(new RequestTooLarge("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.once("end", () => ok(Buffer.concat(chunks)));
    req.once("error", fail);
    req.once("close", () => fail(new Error("the client went away before sending the request")));
  });
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extra?: Record<string, string>,
) {
  if (res.headersSent || res.destroyed || res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    ...extra,
  });
  res.end(text);
}

/**
 * Send one JSON reply and wait until it has been handed to the operating system. False when it
 * was not: the client went away first, or the connection closed before the reply was written.
 */
function deliverJson(res: ServerResponse, status: number, body: unknown): Promise<boolean> {
  if (res.headersSent || res.destroyed || res.writableEnded) return Promise.resolve(false);
  return new Promise<boolean>((ok) => {
    const done = (value: boolean) => {
      res.off("finish", onFinish);
      res.off("close", onClose);
      ok(value);
    };
    const onFinish = () => done(true);
    const onClose = () => done(res.writableFinished);
    res.once("finish", onFinish);
    res.once("close", onClose);
    try {
      sendJson(res, status, body);
    } catch {
      done(false);
    }
  });
}

/** Write a chunk, waiting for drain. False if the client went away. */
function writeChunk(res: ServerResponse, chunk: Uint8Array): Promise<boolean> {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false);
  if (res.write(chunk)) return Promise.resolve(true);
  return new Promise<boolean>((ok) => {
    const done = (value: boolean) => {
      res.off("drain", onDrain);
      res.off("close", onClose);
      ok(value);
    };
    const onDrain = () => done(true);
    const onClose = () => done(false);
    res.once("drain", onDrain);
    res.once("close", onClose);
  });
}

/** One upstream event as the client gets it: its type and data, never its id or retry time. */
function forwardedEvent(event: SseEvent): string {
  const lines = event.event === undefined ? [] : [`event: ${event.event}`];
  for (const part of event.data.split("\n")) lines.push(`data: ${part}`);
  return `${lines.join("\n")}\n\n`;
}

/** RetrySafe's reply to a guarded call, as the last event of the client's stream. */
function finalEvent(body: unknown): string {
  return `event: message\ndata: ${JSON.stringify(body)}\n\n`;
}

/**
 * End a guarded call's stream with its final event and wait until it has been handed to the
 * operating system. False when it was not: the client went away first.
 */
function deliverSse(res: ServerResponse, body: unknown): Promise<boolean> {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false);
  return new Promise<boolean>((ok) => {
    const done = (value: boolean) => {
      res.off("finish", onFinish);
      res.off("close", onClose);
      ok(value);
    };
    const onFinish = () => done(true);
    const onClose = () => done(res.writableFinished);
    res.once("finish", onFinish);
    res.once("close", onClose);
    try {
      res.end(finalEvent(body));
    } catch {
      done(false);
    }
  });
}

/** Headers of an upstream response to pass to the client. */
function clientHeaders(from: Headers): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  from.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || DROP_TO_CLIENT.has(lower) || lower === "set-cookie") return;
    headers[lower] = value;
  });
  const cookies = from.getSetCookie();
  if (cookies.length > 0) headers["set-cookie"] = cookies;
  return headers;
}

/**
 * The upstream's own session refusal (MCP 2025-11-25: 404 for a session it does not know), passed
 * to the client as it came: status, headers and body. Only a JSON-RPC id that is RetrySafe's own
 * is replaced by the client's, so the client never sees an id it did not send.
 */
function sendRefusal(res: ServerResponse, refusal: UpstreamRefusal, id: JsonRpcId): void {
  if (res.headersSent || res.destroyed || res.writableEnded) return;
  let body = Buffer.from(refusal.body);
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (
      isRecord(parsed) &&
      typeof parsed.id === "string" &&
      parsed.id.startsWith(PROXY_ID_PREFIX)
    ) {
      body = Buffer.from(JSON.stringify({ ...parsed, id }));
    }
  } catch {
    // Not JSON: passed on as it is.
  }
  res.writeHead(refusal.status, {
    ...clientHeaders(refusal.headers),
    "content-length": String(body.byteLength),
  });
  res.end(body);
}

/** Sleep that ends early when the signal is aborted. */
function sleepUnless(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((ok) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      ok();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** The request's session id, when it carries a non-empty one. */
function sessionOf(req: IncomingMessage): string | undefined {
  const value = req.headers["mcp-session-id"];
  const text = Array.isArray(value) ? value.join(", ") : value;
  return text === undefined || text === "" ? undefined : text;
}

/** Parse a tools/list reply, JSON or SSE, and return its result if there is one. */
function listResult(contentType: string, text: string): unknown {
  const candidates: string[] = [];
  if (contentType.includes("text/event-stream")) {
    const events: string[] = [];
    let data: string[] = [];
    for (const raw of text.split(/\r\n|\n|\r/)) {
      if (raw === "") {
        if (data.length > 0) events.push(data.join("\n"));
        data = [];
      } else if (raw.startsWith("data:")) {
        data.push(raw.slice(5).replace(/^ /, ""));
      }
    }
    if (data.length > 0) events.push(data.join("\n"));
    candidates.push(...events);
  } else {
    candidates.push(text);
  }
  for (const candidate of candidates) {
    try {
      const message: unknown = JSON.parse(candidate);
      if (isRecord(message) && isRecord(message.result) && Array.isArray(message.result.tools)) {
        return message.result;
      }
    } catch {
      // Not JSON: not the answer.
    }
  }
  return undefined;
}

interface Invalid {
  readonly status: number;
  readonly id: JsonRpcId | null;
  readonly message: string;
}

export async function startHttpProxy(options: HttpProxyOptions): Promise<HttpProxy> {
  const cwd = options.cwd ?? process.cwd();
  const ledgerPath =
    options.ledgerPath === undefined
      ? defaultLedgerPath(options.serverId)
      : resolve(cwd, options.ledgerPath);
  const callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const callMaxMs = options.callMaxMs ?? DEFAULT_CALL_MAX_MS;
  if (!Number.isFinite(callMaxMs) || callMaxMs <= 0) {
    throw new RangeError(`callMaxMs must be a number above zero, got ${callMaxMs}`);
  }
  const graceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  const doFetch = options.fetch ?? globalThis.fetch;
  const host = options.listen.host ?? "127.0.0.1";

  // Fail on a bad configuration before touching the ledger.
  let upstream: URL;
  try {
    upstream = new URL(options.upstreamUrl);
  } catch {
    throw new Error(`The upstream URL is not a valid URL: ${options.upstreamUrl}`);
  }
  if (upstream.protocol !== "http:" && upstream.protocol !== "https:") {
    throw new Error(`The upstream URL must be http or https, got ${upstream.protocol}`);
  }
  const policy = new ToolPolicy(options);
  const allowedOriginHosts = new Set(["localhost", "127.0.0.1", "::1", host.toLowerCase()]);

  mkdirSync(dirname(ledgerPath), { recursive: true });
  const lock: LedgerLock = acquireLedgerLock(ledgerPath);
  let ledger: Ledger;
  let recovered: string[];
  let opened: Ledger | undefined;
  try {
    ledger = openLedger(ledgerPath);
    opened = ledger;
    // A file upgraded by an earlier development build may lack the rule of an unsettled call.
    // Checked before anything is written.
    checkRulesKnown(ledger, options.serverId);
    // Safe to recover here: we hold the only lock, so no live call can be mistaken for a dead one.
    recovered = ledger.recover();
    // Each tool's identity rule lives in the ledger, so a restart reads calls exactly as before.
    policy.useIdentityRules(ledgerIdentityRules(ledger, options.serverId));
  } catch (error) {
    opened?.close();
    lock.release();
    throw error;
  }

  const guard = createGuard({ ledger, serverId: options.serverId, ...guardClockOptions(options) });
  const debug = options.debug ?? (() => {});
  const markUndelivered = (operationId: string, result: unknown): void => {
    try {
      guard.markReplyUndelivered(operationId, result);
    } catch {
      // The ledger is closing; the operation keeps its confirmed state either way.
    }
  };
  const markDelivered = (operationId: string): void => {
    try {
      guard.markReplyDelivered(operationId);
    } catch {
      // The ledger is closing. The flag stays, so the next identical call gets the marked
      // stored answer again: safe, and never silent.
    }
  };
  /**
   * Guarded calls whose reply is not yet fully written, by the client's request id. Every
   * client shares this map, so it is used only to apply a cancel (see `applyCancel`). Each
   * call's own hang-up is watched on its own response, never through this map.
   */
  const runningGuarded = new Map<string, Set<AbortController>>();
  /**
   * Guarded calls that finished in the last `recentCallRetentionMs`, by the client's request
   * id: the operation (null when the guard threw) and the result for a late cancel. Shared by
   * every client, and used only by `applyCancel`. Bounded by age and by count.
   */
  const recentGuarded = new Map<
    string,
    Array<{ readonly operationId: string | null; readonly result: unknown; readonly at: number }>
  >();
  const retentionMs = options.recentCallRetentionMs ?? DEFAULT_RECENT_CALL_RETENTION_MS;
  if (!Number.isFinite(retentionMs) || retentionMs < 0) {
    throw new RangeError(`recentCallRetentionMs must be zero or more, got ${retentionMs}`);
  }
  let recentCount = 0;

  function pruneRecent(nowMs: number): void {
    for (const [key, list] of recentGuarded) {
      const kept = list.filter((entry) => nowMs - entry.at < retentionMs);
      recentCount -= list.length - kept.length;
      if (kept.length === 0) recentGuarded.delete(key);
      else if (kept.length !== list.length) recentGuarded.set(key, kept);
    }
  }

  function rememberFinished(key: string, operationId: string | null, result: unknown): void {
    if (retentionMs === 0) return;
    const nowMs = performance.now();
    pruneRecent(nowMs);
    const list = recentGuarded.get(key) ?? [];
    list.push({ operationId, result, at: nowMs });
    recentGuarded.set(key, list);
    recentCount += 1;
    // Bounded: drop the oldest call. Losing one only means a late cancel for it is not applied.
    while (recentCount > MAX_RECENT_CALLS) {
      const oldest = recentGuarded.keys().next();
      if (oldest.done) break;
      const oldList = recentGuarded.get(oldest.value) ?? [];
      oldList.shift();
      recentCount -= 1;
      if (oldList.length === 0) recentGuarded.delete(oldest.value);
    }
  }

  /**
   * A cancel arrives on its own request and cannot be tied to a client. It is applied to every
   * guarded call with that request id that is running, or finished within the retention time:
   * a running call's reply signal is aborted; a finished confirmed call's reply is marked not
   * delivered, because the client discarded it. When several calls match, the runtime cannot
   * tell which one the cancel meant, so delivery of each is in doubt, and each is treated so
   * (while delivery is in doubt, identical no-ID repeats are blocked and the refusal says so
   * plainly). A wrong match only turns that call's next identical no-ID call into a
   * marked repeat answer, which says to send a new operation ID to do it again: never a
   * duplicate, never silent. With no match, the cancel is ignored and logged at debug level.
   */
  function applyCancel(requestId: JsonRpcId): void {
    const key = idKey(requestId);
    pruneRecent(performance.now());
    const running = runningGuarded.get(key);
    const recent = recentGuarded.get(key) ?? [];
    const matches = (running?.size ?? 0) + recent.length;
    if (matches === 0) {
      debug(
        `retrysafe: ignored a cancel for request id ${JSON.stringify(requestId)}: no running or recently finished guarded call has that id`,
      );
      return;
    }
    if (matches > 1) {
      debug(
        `retrysafe: a cancel for request id ${JSON.stringify(requestId)} matches ${matches} guarded calls; each is treated as not delivered`,
      );
    }
    for (const controller of running ?? []) controller.abort();
    if (recent.length > 0) {
      recentGuarded.delete(key);
      recentCount -= recent.length;
      for (const done of recent) {
        if (done.operationId !== null) markUndelivered(done.operationId, done.result);
      }
    }
  }
  const inFlight = new Set<Promise<void>>();
  /** Everything currently waiting on the upstream, so shutdown can cut it off. */
  const active = new Set<{ readonly abort: () => void }>();
  /** Relayed session streams (2025-11-25 GET): cut off at once on stop, they never end alone. */
  const sessionStreams = new Set<{ readonly abort: () => void }>();
  /**
   * Requests an upstream sent to a client on a guarded call's stream (elicitation, sampling,
   * roots) that the client has not answered yet, by session and request id. Each entry releases
   * the paused idle timer of its call. The client answers on a separate POST.
   */
  const awaitingClient = new Map<string, Set<() => void>>();
  const awaitKey = (session: string | undefined, id: JsonRpcId) => `${session ?? ""}\n${idKey(id)}`;
  /**
   * What each session's relayed GET stream has asked the client that is still unanswered (by
   * request id, each with the timer that forgets it after `callMaxMs`), and the idle timers of the
   * guarded calls running in that session (with whether the session's questions hold each one
   * paused). While any question is unanswered, every call in the session is paused; the
   * client's answer is a POST with the same session id and request id. Without a session id
   * there is nothing to key by, so only questions on a call's own stream pause it.
   */
  const sessionStates = new Map<
    string,
    {
      readonly questions: Map<string, ReturnType<typeof setTimeout>>;
      readonly timers: Map<IdleTimer, boolean>;
    }
  >();
  let stopping = false;

  function sessionState(session: string) {
    let state = sessionStates.get(session);
    if (state === undefined) {
      state = { questions: new Map(), timers: new Map() };
      sessionStates.set(session, state);
    }
    return state;
  }

  function syncSession(session: string): void {
    const state = sessionStates.get(session);
    if (state === undefined) return;
    const hold = state.questions.size > 0;
    for (const [timer, held] of state.timers) {
      if (hold && !held) {
        timer.pause();
        state.timers.set(timer, true);
      } else if (!hold && held) {
        state.timers.set(timer, false);
        timer.resume();
      }
    }
    if (state.questions.size === 0 && state.timers.size === 0) sessionStates.delete(session);
  }

  /** A guarded call in this session starts waiting: questions already open pause it at once. */
  function attachToSession(session: string, timer: IdleTimer): () => void {
    sessionState(session).timers.set(timer, false);
    syncSession(session);
    return () => {
      sessionStates.get(session)?.timers.delete(timer);
      syncSession(session);
    };
  }

  /** The upstream asked the client something on this session's stream. */
  function sessionAsked(session: string, id: JsonRpcId): void {
    const state = sessionState(session);
    const key = idKey(id);
    if (!state.questions.has(key)) {
      // A question nobody answers stops holding calls after the overall limit, so it cannot
      // hold a call, or a table entry, for ever.
      const forget = setTimeout(() => {
        sessionStates.get(session)?.questions.delete(key);
        syncSession(session);
      }, callMaxMs);
      forget.unref();
      state.questions.set(key, forget);
    }
    syncSession(session);
  }

  function sessionAnswered(session: string, ids: readonly JsonRpcId[]): void {
    const state = sessionStates.get(session);
    if (state === undefined) return;
    for (const id of ids) {
      const forget = state.questions.get(idKey(id));
      if (forget === undefined) continue;
      clearTimeout(forget);
      state.questions.delete(idKey(id));
    }
    syncSession(session);
  }

  /**
   * Watches the events of a relayed session stream, without changing a byte of them, and notes
   * each request the upstream sends to the client. Returns the function to feed it with chunks.
   */
  function sessionWatcher(session: string): (chunk: Uint8Array) => void {
    const decoder = new TextDecoder();
    const parser = new SseParser();
    let off = false;
    return (chunk) => {
      if (off) return;
      try {
        for (const event of parser.push(decoder.decode(chunk, { stream: true }))) {
          if (!event.hasData) continue;
          let message: unknown;
          try {
            message = JSON.parse(event.data);
          } catch {
            continue;
          }
          if (isRequest(message)) sessionAsked(session, message.id);
        }
        if (parser.pending > MAX_REPLY_BYTES) off = true;
      } catch {
        off = true;
      }
    };
  }

  /** The client answered these server requests and the answer was relayed: resume the calls. */
  function answered(session: string | undefined, ids: readonly JsonRpcId[]): void {
    if (session !== undefined) sessionAnswered(session, ids);
    for (const id of ids) {
      const key = awaitKey(session, id);
      const waiting = awaitingClient.get(key);
      if (waiting === undefined) continue;
      awaitingClient.delete(key);
      for (const release of [...waiting]) release();
    }
  }

  /**
   * One request to the upstream. Resolves to the same kind of reply the stdio proxy gets from
   * its child. Never rejects. `stream` builds the hooks for a reply stream (see `StreamHooks`).
   */
  async function callUpstream(
    proxyId: string,
    body: string,
    headers: Record<string, string>,
    seen: { status: number | undefined; refusal: UpstreamRefusal | undefined },
    capAt: number,
    session: string | undefined,
    stream?: (timer: IdleTimer, signal: AbortSignal) => StreamHooks,
  ): Promise<ChildReply> {
    const controller = new AbortController();
    const state: AbortState = { reason: undefined, timeoutMs: callTimeoutMs, capMs: callMaxMs };
    const entry = {
      abort: () => {
        state.reason ??= "shutdown";
        controller.abort();
      },
    };
    active.add(entry);
    const timer = new IdleTimer(
      callTimeoutMs,
      () => {
        state.reason ??= "timeout";
        controller.abort();
      },
      capAt,
      () => {
        state.reason ??= "cap";
        controller.abort();
      },
    );
    // A question the upstream has put to this session's client holds the idle timer.
    const detach = session === undefined ? undefined : attachToSession(session, timer);
    try {
      let response: Response;
      try {
        response = await doFetch(upstream, {
          method: "POST",
          headers,
          body,
          signal: controller.signal,
          // Never follow a redirect: it would send the request to a place nobody chose.
          redirect: "manual",
        });
      } catch (error) {
        return replyForFetchError(error, state);
      }
      seen.status = response.status;
      const read = await readUpstreamReply(response, proxyId, state, {
        inSession: headers["mcp-session-id"] !== undefined && headers["mcp-session-id"] !== "",
        ...(stream === undefined ? {} : { stream: stream(timer, controller.signal) }),
      });
      seen.refusal = read.refusal;
      return read.reply;
    } finally {
      detach?.();
      timer.stop();
      active.delete(entry);
    }
  }

  /**
   * Relay one request untouched, and the reply back untouched. A GET or DELETE (2025-11-25
   * sessions) has no body.
   */
  async function relay(
    req: IncomingMessage,
    res: ServerResponse,
    body: Buffer | undefined,
    requestId: JsonRpcId | null,
    cacheTools: boolean,
  ): Promise<void> {
    const controller = new AbortController();
    const entry = { abort: () => controller.abort() };
    active.add(entry);
    // A session's GET stream stays open as long as the session does: stop cuts it off at once.
    const sessionStream = req.method === "GET";
    if (sessionStream) sessionStreams.add(entry);
    // The client going away is a cancellation (spec: Cancellation): pass it on.
    const onClose = () => {
      if (!res.writableFinished) controller.abort();
    };
    res.once("close", onClose);
    try {
      let response: Response;
      try {
        response = await doFetch(upstream, {
          method: body === undefined ? (req.method ?? "GET") : "POST",
          headers: upstreamHeaders(req.headers),
          ...(body === undefined ? {} : { body }),
          signal: controller.signal,
          redirect: "manual",
        });
      } catch (error) {
        if (controller.signal.aborted) {
          res.destroy();
          return;
        }
        sendJson(
          res,
          502,
          rpcError(requestId, -32603, `RetrySafe could not reach the server: ${errorText(error)}`),
        );
        return;
      }
      res.writeHead(response.status, clientHeaders(response.headers));
      res.flushHeaders();
      const reader = response.body?.getReader();
      if (reader === undefined) {
        res.end();
        return;
      }
      const collected: Buffer[] = [];
      let collectedSize = 0;
      let collectOk = cacheTools;
      // A session's server-to-client stream: note what the server asks the client (the bytes
      // pass on untouched), so the session's guarded calls wait for the answer.
      const session = sessionOf(req);
      const watch =
        sessionStream &&
        session !== undefined &&
        response.status >= 200 &&
        response.status < 300 &&
        (response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")
          ? sessionWatcher(session)
          : undefined;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          watch?.(value);
          if (collectOk) {
            collectedSize += value.byteLength;
            if (collectedSize > MAX_CACHED_LIST_BYTES) collectOk = false;
            else collected.push(Buffer.from(value));
          }
          if (!(await writeChunk(res, value))) {
            controller.abort();
            return;
          }
        }
      } catch {
        // The upstream stream broke. Break the client's stream the same way: the client's own
        // rules for a broken stream apply, and this was not a guarded call.
        res.destroy();
        return;
      }
      res.end();
      if (collectOk && response.status >= 200 && response.status < 300) {
        const result = listResult(
          response.headers.get("content-type") ?? "",
          Buffer.concat(collected).toString("utf8"),
        );
        if (result !== undefined) policy.cacheTools(result);
      }
    } finally {
      res.off("close", onClose);
      active.delete(entry);
      sessionStreams.delete(entry);
    }
  }

  /**
   * A mutating tools/call, through the guard. When the upstream answers with JSON, the client gets
   * one JSON reply, as before. When it answers with a reply stream, the client gets a stream too:
   * every message on it is forwarded as it arrives, without its event id, except the final reply,
   * which the guard records and RetrySafe replaces with its own answer as the last event.
   */
  async function guarded(
    req: IncomingMessage,
    res: ServerResponse,
    id: JsonRpcId,
    params: Record<string, unknown>,
    tool: string,
    plan: ToolCallPlan,
  ): Promise<void> {
    const capture: ReplyCapture = {};
    const seen: { status: number | undefined; refusal: UpstreamRefusal | undefined } = {
      status: undefined,
      refusal: undefined,
    };
    const session = sessionOf(req);
    // The overall limit counts from here, over every send this call makes.
    const capAt = performance.now() + callMaxMs;
    // A client that does not accept an event stream gets one JSON reply, as before.
    const takesStream = /text\/event-stream/i.test(String(req.headers.accept ?? ""));
    /** True once the client's reply is an event stream (the upstream answered with one). */
    let streaming = false;
    const openStream = (): boolean => {
      if (streaming) return !res.destroyed && !res.writableEnded;
      if (!takesStream || res.headersSent || res.destroyed || res.writableEnded) return false;
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      });
      res.flushHeaders();
      streaming = true;
      return true;
    };

    /** The hooks for one send's reply stream: forward to the client, resume the upstream. */
    const streamHooks =
      (headers: Record<string, string>) =>
      (timer: IdleTimer, signal: AbortSignal): StreamHooks => {
        const resumeHeaders: Record<string, string> = { ...headers };
        for (const name of ["content-type", "mcp-method", "mcp-name"]) delete resumeHeaders[name];
        delete resumeHeaders[OPERATION_HEADER.toLowerCase()];
        resumeHeaders.accept = "text/event-stream";
        return {
          start: () => {
            openStream();
          },
          activity: () => timer.touch(),
          comment: (text) => {
            // A keep-alive goes on to the client, and does not make the call look busy.
            if (!streaming || res.destroyed || res.writableEnded) return;
            res.write(`:${text}\n\n`);
          },
          remainingMs: () => timer.remainingMs(),
          async forward(event, message) {
            // A client that went away gets nothing more; the call is still read to its end.
            if (!openStream()) return;
            let release: (() => void) | undefined;
            if (isRequest(message)) {
              // The upstream waits for the client's answer: so does the idle timer.
              const waitKey = awaitKey(session, message.id);
              let done = false;
              const free = () => {
                if (done) return;
                done = true;
                res.off("close", free);
                signal.removeEventListener("abort", free);
                const waiting = awaitingClient.get(waitKey);
                waiting?.delete(free);
                if (waiting?.size === 0) awaitingClient.delete(waitKey);
                timer.resume();
              };
              release = free;
              timer.pause();
              let waiting = awaitingClient.get(waitKey);
              if (waiting === undefined) {
                waiting = new Set();
                awaitingClient.set(waitKey, waiting);
              }
              waiting.add(free);
              // A client that hangs up can no longer answer; a call that ends needs no answer.
              res.once("close", free);
              signal.addEventListener("abort", free, { once: true });
            }
            const written = await writeChunk(res, Buffer.from(forwardedEvent(event), "utf8"));
            if (!written) release?.();
          },
          wait: (ms) => sleepUnless(ms, signal),
          resume: (lastEventId) =>
            doFetch(upstream, {
              method: "GET",
              headers: { ...resumeHeaders, "last-event-id": lastEventId },
              signal,
              redirect: "manual",
            }),
        };
      };

    const dispatch: GuardDispatch = async (ctx) => {
      // A re-send after the overall limit has passed sends nothing.
      const past = pastCapReply(capAt, callMaxMs);
      if (past !== undefined) return toDispatchOutcome(past, plan.receiptField, capture);
      const proxyId = `${PROXY_ID_PREFIX}${newOperationId()}`;
      const headers = upstreamHeaders(req.headers);
      delete headers[OPERATION_HEADER.toLowerCase()];
      headers["content-type"] = "application/json";
      headers.accept ??= "application/json, text/event-stream";
      headers["mcp-method"] ??= "tools/call";
      if (headers["mcp-name"] === undefined && headerSafe(tool)) headers["mcp-name"] = tool;
      headers[OPERATION_HEADER.toLowerCase()] = ctx.operationId;
      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: proxyId,
        method: "tools/call",
        params: forwardedParams(params, plan, ctx),
      });
      seen.status = undefined;
      seen.refusal = undefined;
      const reply = await callUpstream(
        proxyId,
        body,
        headers,
        seen,
        capAt,
        session,
        streamHooks(headers),
      );
      return toDispatchOutcome(reply, plan.receiptField, capture);
    };
    /** The final answer, as JSON or as the last event of the client's stream. Not awaited. */
    const sendFinal = (status: number, body: unknown): void => {
      if (streaming) void deliverSse(res, body);
      else sendJson(res, status, body);
    };

    // The client hanging up before its reply is fully written means it never gets this
    // answer. The upstream call still runs to the end (stopping it would not undo an action the
    // server has already begun), and the guard records a
    // confirmed result as not delivered, so the client's re-issue gets it instead of a second
    // send. The signal belongs to this request alone; a cancel reaches it only through
    // `applyCancel`, for any cancel that names its request id.
    const controller = new AbortController();
    const key = idKey(id);
    let same = runningGuarded.get(key);
    if (same === undefined) {
      same = new Set();
      runningGuarded.set(key, same);
    }
    same.add(controller);
    const onGone = () => {
      if (!res.writableFinished) controller.abort();
    };
    res.once("close", onGone);
    let finishedOperation: string | null = null;
    let finishedResult: unknown;
    // No rule change for this tool until this call is over, its reply delivery included: a reply
    // that fails to reach the client makes the operation unsettled again.
    const callOver = policy.beginCall(tool);
    try {
      let result: GuardResult;
      try {
        result = await guard.execute(guardRequestFrom(plan, tool, dispatch, controller.signal));
      } catch (error) {
        sendFinal(200, errorReply(id, error, readBeforeRuleChange(ledger, options.serverId, tool)));
        return;
      }
      finishedOperation = result.operationId;
      finishedResult = result.status === "confirmed" ? result.result : undefined;
      // A rejection that proved the tool never ran keeps the upstream's status, so a client
      // that reads it (404 method not found, 400 invalid request) sees what it would have seen.
      const mirrored =
        result.status === "failed_safe" &&
        result.cause === "rejected" &&
        capture.rejectedError !== undefined &&
        (seen.status === 400 || seen.status === 404 || seen.status === 405)
          ? seen.status
          : 200;
      const reply = guardResultToReply(
        id,
        result,
        capture,
        plan.operationId !== undefined,
        { serverId: options.serverId, ledgerPath: ledger.path },
        policy.outputSchemaKnowledge(tool),
      );
      if (result.status !== "confirmed") {
        // MCP 2025-11-25: the latest send was refused because the server does not know the
        // session. The client gets the server's own answer, so it starts a new session. The
        // guard has already decided what that refusal means: on a first send nothing ran and the
        // operation is free to send again; on a re-send of an uncertain call it proves nothing,
        // and the call stays blocked (the client's next try gets that answer).
        if (seen.refusal !== undefined && !streaming) {
          sendRefusal(res, seen.refusal, id);
          return;
        }
        sendFinal(mirrored, reply);
        return;
      }
      const written = streaming
        ? await deliverSse(res, reply)
        : await deliverJson(res, mirrored, reply);
      settleDelivery(result, written && !controller.signal.aborted);
    } finally {
      callOver();
      res.off("close", onGone);
      same.delete(controller);
      if (same.size === 0 && runningGuarded.get(key) === same) runningGuarded.delete(key);
      // Every finished guarded call counts when matching a late cancel, whatever its outcome,
      // so a cancel meant for one of them is never applied to another by mistake.
      rememberFinished(key, finishedOperation, finishedResult);
    }
  }

  /**
   * After a confirmed reply: not fully written, or a cancel named its request id (cancels apply to every matching guarded call)
   * before it was, means not delivered. A repeat answer that was fully written clears the flag,
   * so a later identical call is a new action again.
   */
  function settleDelivery(
    result: Extract<GuardResult, { status: "confirmed" }>,
    delivered: boolean,
  ): void {
    if (!delivered) markUndelivered(result.operationId, result.result);
    else if (result.deduplicated) markDelivered(result.operationId);
  }

  function checkMessage(message: unknown): Invalid | "relay" | "tool-call" {
    if (Array.isArray(message)) {
      // Batching is not part of MCP. A batch could hide a tool call from the guard.
      const hasToolCall = message.some((m) => isRecord(m) && m.method === "tools/call");
      return hasToolCall
        ? { status: 400, id: null, message: "RetrySafe does not accept batched tool calls" }
        : "relay";
    }
    if (!isRecord(message)) {
      return { status: 400, id: null, message: "The request body must be a JSON-RPC message" };
    }
    if (message.method !== "tools/call") return "relay";
    // Anything that names tools/call but is not a well-formed request could still be run by a
    // lenient server, so it is refused rather than relayed past the guard.
    const id = isJsonRpcId(message.id) ? message.id : null;
    if (id === null || !isRecord(message.params) || typeof message.params.name !== "string") {
      return { status: 400, id, message: "Invalid tools/call request" };
    }
    return "tool-call";
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // DNS rebinding protection (spec: Security & Endpoint): a browser page must not reach us.
    const origin = req.headers.origin;
    if (origin !== undefined) {
      const originHost = hostOf(origin);
      if (originHost === undefined || !allowedOriginHosts.has(originHost)) {
        sendJson(res, 403, rpcError(null, -32600, "Origin not allowed"));
        return;
      }
    }
    const inSession = req.headers["mcp-session-id"] !== undefined;
    const sessionMethod = req.method === "GET" || req.method === "DELETE";
    if (req.method !== "POST" && !(inSession && sessionMethod)) {
      // GET and DELETE are gone in 2026-07-28. Only a 2025-11-25 session may use them.
      res.writeHead(405, { allow: "POST" });
      res.end();
      return;
    }
    if (stopping) {
      sendJson(res, 503, rpcError(null, -32603, "RetrySafe is shutting down"));
      return;
    }
    if (req.method !== "POST") {
      // 2025-11-25: the session's server-to-client stream, or the end of the session. It is no
      // JSON-RPC message from the client, so it cannot be a tool call.
      await relay(req, res, undefined, null, false);
      return;
    }

    let body: Buffer;
    try {
      body = await readBody(req);
    } catch (error) {
      if (error instanceof RequestTooLarge) {
        sendJson(res, 413, rpcError(null, -32600, "Request too large"));
      }
      return;
    }

    let message: unknown;
    try {
      message = JSON.parse(body.toString("utf8"));
    } catch {
      // Nothing the proxy cannot read is passed on: it might be a tool call in disguise.
      sendJson(res, 400, rpcError(null, -32700, "Parse error"));
      return;
    }

    const checked = checkMessage(message);
    if (typeof checked === "object") {
      sendJson(res, checked.status, rpcError(checked.id as JsonRpcId, -32600, checked.message));
      return;
    }
    const record = isRecord(message) ? message : undefined;
    const id = record !== undefined && isJsonRpcId(record.id) ? record.id : null;
    // A cancel names the client's request id; the upstream knows a guarded call only under the
    // proxy's own id. Here it means the client will not read that call's reply, but only when
    // a guarded call with that id is running or recently finished (see `applyCancel`). It is
    // still relayed.
    const cancelled = cancelledRequestId(message);
    if (cancelled !== undefined) applyCancel(cancelled);

    if (checked === "tool-call" && record !== undefined) {
      const params = record.params as Record<string, unknown>;
      const tool = params.name as string;
      const plan = policy.plan(params, tool);
      if (plan !== undefined && id !== null) {
        if (plan.refusal !== null) {
          // Two different operation IDs, or one that cannot be used. Nothing is sent.
          sendJson(
            res,
            200,
            idRefusalReply(id, plan.refusal, {
              serverId: options.serverId,
              ledgerPath: ledger.path,
            }),
          );
          return;
        }
        await guarded(req, res, id, params, tool, plan);
        return;
      }
    }
    // A client's answer to a request the upstream sent during a guarded call (elicitation,
    // sampling, roots) is a JSON-RPC response, never a tool call: it is relayed at once, and the
    // call's idle timer runs again once the upstream has it.
    const answers = responseIds(message);
    try {
      await relay(req, res, body, id, record?.method === "tools/list");
    } finally {
      if (answers.length > 0) answered(sessionOf(req), answers);
    }
  }

  const server: Server = createServer((req, res) => {
    const work = handle(req, res)
      .catch((error: unknown) => {
        if (!res.headersSent) {
          sendJson(
            res,
            500,
            rpcError(null, -32603, INTERNAL_ERROR_TEXT, {
              code: "retrysafe.internal",
              detail: errorText(error),
            }),
          );
        } else {
          res.destroy();
        }
      })
      .finally(() => inFlight.delete(work));
    inFlight.add(work);
  });
  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });

  try {
    await new Promise<void>((ok, fail) => {
      server.once("error", fail);
      server.listen({ host, port: options.listen.port }, () => {
        server.off("error", fail);
        ok();
      });
    });
  } catch (error) {
    ledger.close();
    lock.release();
    throw new Error(
      `Could not listen on ${host}:${options.listen.port}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  server.on("error", () => {});
  const address = server.address() as AddressInfo;
  const bracketed = host.includes(":") ? `[${host}]` : host;
  const url = `http://${bracketed}:${address.port}${upstream.pathname}`;

  let finished: () => void = () => {};
  const done = new Promise<void>((ok) => {
    finished = ok;
  });
  let stopped: Promise<void> | undefined;
  function stop(): Promise<void> {
    stopped ??= (async () => {
      stopping = true;
      const closed = new Promise<void>((ok) => server.close(() => ok()));
      server.closeIdleConnections();
      // A session's GET stream never finishes by itself (the official client always keeps one
      // open), so waiting for it would only use up the grace period. Cut it off now.
      for (const entry of [...sessionStreams]) entry.abort();
      // Let what is already running finish; then cut off the rest. A guarded call that is cut
      // off settles as ambiguous, so the ledger ends up uncertain, never stuck.
      await Promise.race([Promise.allSettled([...inFlight]), sleep(graceMs)]);
      for (const entry of [...active]) entry.abort();
      try {
        while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
        server.closeAllConnections();
        await closed;
        ledger.close();
      } finally {
        lock.release();
        finished();
      }
    })();
    return stopped;
  }

  return {
    ledgerPath,
    recovered,
    host,
    port: address.port,
    url,
    done,
    stop,
  };
}
