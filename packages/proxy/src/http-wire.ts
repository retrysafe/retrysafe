/**
 * What an upstream streamable-HTTP server said, mapped to the same ChildReply the stdio proxy
 * uses, so one set of rules (wire.ts) decides what each reply means.
 *
 * The rules are conservative, as in stdio. Only three things count as proof the tool never ran:
 * the connection was refused before any byte left (not_sent); a 400, 404 or 405 whose body is a
 * JSON-RPC parse, invalid-request, method-not-found or invalid-params error (rejected, by the same
 * code list as stdio); and, for a request that carried `Mcp-Session-Id`, a 404, or a 400 whose
 * body is a JSON-RPC error with no result: the server does not know the session and refused the
 * request at the transport layer (MCP 2025-11-25), recorded as not_sent. A reset, a stream that
 * ends before the final reply and cannot be resumed, any 5xx and anything else unexpected is
 * ambiguous, and an ambiguous mutating call is never sent again blind.
 */
import {
  type ChildReply,
  isRecord,
  isResponse,
  REJECTED_ERROR_CODES,
  URL_ELICITATION_REQUIRED_CODE,
} from "./wire.js";

/**
 * Errors raised while connecting, before the request is written. Nothing can have reached the
 * server. A reset, a broken pipe or a closed socket is NOT here: those can follow a send.
 */
const NOT_SENT_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** True when a fetch failure happened while connecting, so the request cannot have been sent. */
export function isNotSentError(error: unknown, depth = 0): boolean {
  if (depth > 4 || !isRecord(error)) return false;
  // A dual-stack connect failure carries one error per address; all of them must be pre-send.
  if (Array.isArray(error.errors) && error.errors.length > 0) {
    return error.errors.every((inner: unknown) => isNotSentError(inner, depth + 1));
  }
  if (typeof error.code === "string" && NOT_SENT_CODES.has(error.code)) return true;
  return isNotSentError(error.cause, depth + 1);
}

export function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = isRecord(error.cause) ? error.cause : undefined;
  const code = typeof cause?.code === "string" ? ` (${cause.code})` : "";
  return `${error.message}${code}`;
}

/**
 * Why a call was cut off by RetrySafe itself rather than by the server: `timeout` is the idle
 * limit, `cap` the overall limit on one guarded call (it counts even while the idle limit is
 * paused), `shutdown` a stop of the runtime.
 */
export interface AbortState {
  reason: "timeout" | "cap" | "shutdown" | undefined;
  readonly timeoutMs: number;
  /** The overall limit, for the message of a call that hit it. Defaults to `timeoutMs`. */
  readonly capMs?: number;
}

/** The reply for a call RetrySafe stopped waiting for, or undefined when it did not. */
function stoppedReply(abort: AbortState): ChildReply | undefined {
  if (abort.reason === "timeout")
    return { kind: "timeout", limit: "idle", afterMs: abort.timeoutMs };
  if (abort.reason === "cap") {
    return { kind: "timeout", limit: "cap", afterMs: abort.capMs ?? abort.timeoutMs };
  }
  if (abort.reason === "shutdown") {
    return { kind: "closed", reason: "RetrySafe shut down before the server replied" };
  }
  return undefined;
}

/** A fetch that threw before any response arrived. */
export function replyForFetchError(error: unknown, abort: AbortState): ChildReply {
  const stopped = stoppedReply(abort);
  if (stopped !== undefined) return stopped;
  if (isNotSentError(error)) return { kind: "not_sent", error: errorText(error) };
  return {
    kind: "closed",
    reason: `the connection to the server failed and the request may have been sent: ${errorText(error)}`,
  };
}

function replyForReadError(error: unknown, abort: AbortState): ChildReply {
  const stopped = stoppedReply(abort);
  if (stopped !== undefined) return stopped;
  return {
    kind: "closed",
    reason: `the server's reply stream broke before the final reply: ${errorText(error)}`,
  };
}

/** One complete event of a text/event-stream. */
export interface SseEvent {
  /** The `data` lines joined with a line feed. Empty for an event with no data (a priming event). */
  readonly data: string;
  /** True when the event had at least one `data` line, even an empty one. */
  readonly hasData: boolean;
  /** The `event` field, when there was one. */
  readonly event?: string;
  /** The `id` field, when there was one. */
  readonly id?: string;
  /** The `retry` field in milliseconds, when it was a whole number. */
  readonly retry?: number;
}

/** Splits a text/event-stream into complete events. Comment lines go to `onComment`, if given. */
export class SseParser {
  readonly #onComment: ((text: string) => void) | undefined;
  #buffer = "";
  #data: string[] = [];
  #event: string | undefined;
  #id: string | undefined;
  #retry: number | undefined;

  /** `onComment` is called with the text of each comment line (a keep-alive), without the colon. */
  constructor(onComment?: (text: string) => void) {
    this.#onComment = onComment;
  }

  /** Feed decoded text; returns every event completed by it. */
  push(text: string): SseEvent[] {
    this.#buffer += text;
    // A trailing CR may be the first half of CRLF: wait for the next chunk to know.
    const hold = this.#buffer.endsWith("\r") ? 1 : 0;
    const usable = this.#buffer.slice(0, this.#buffer.length - hold);
    const parts = usable.split(/\r\n|\n|\r/);
    this.#buffer = (parts.pop() ?? "") + this.#buffer.slice(this.#buffer.length - hold);
    const out: SseEvent[] = [];
    for (const part of parts) this.#line(part, out);
    return out;
  }

  /** Characters held back waiting for the end of a line or an event. */
  get pending(): number {
    return this.#buffer.length + this.#data.reduce((sum, line) => sum + line.length, 0);
  }

  /** The stream ended: treat what is left as complete. */
  flush(): SseEvent[] {
    const out: SseEvent[] = [];
    const rest = this.#buffer.replace(/\r$/, "");
    this.#buffer = "";
    if (rest !== "") this.#line(rest, out);
    this.#line("", out);
    return out;
  }

  #line(text: string, out: SseEvent[]): void {
    if (text === "") {
      const hasData = this.#data.length > 0;
      if (hasData || this.#id !== undefined || this.#retry !== undefined) {
        out.push({
          data: this.#data.join("\n"),
          hasData,
          ...(this.#event === undefined ? {} : { event: this.#event }),
          ...(this.#id === undefined ? {} : { id: this.#id }),
          ...(this.#retry === undefined ? {} : { retry: this.#retry }),
        });
      }
      this.#data = [];
      this.#event = undefined;
      this.#id = undefined;
      this.#retry = undefined;
      return;
    }
    if (text.startsWith(":")) {
      this.#onComment?.(text.slice(1));
      return;
    }
    const colon = text.indexOf(":");
    const field = colon < 0 ? text : text.slice(0, colon);
    let value = colon < 0 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") this.#data.push(value);
    else if (field === "event") this.#event = value;
    // An id with a NUL is ignored, as the SSE standard says.
    else if (field === "id" && !value.includes("\0")) this.#id = value;
    else if (field === "retry" && /^\d+$/.test(value)) this.#retry = Number(value);
  }
}

/** Collects the `data` of each complete event in a text/event-stream. Comments are ignored. */
export class SseEventParser {
  readonly #parser = new SseParser();

  /** Feed decoded text; returns the payload of every event completed by it. */
  push(text: string): string[] {
    return this.#parser
      .push(text)
      .filter((event) => event.hasData)
      .map((event) => event.data);
  }

  /** The stream ended: treat what is left as complete. */
  flush(): string[] {
    return this.#parser
      .flush()
      .filter((event) => event.hasData)
      .map((event) => event.data);
  }
}

/** The most a single reply, or one guarded call's whole reply stream, may be. */
export const MAX_REPLY_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 1024 * 1024;
/** How long to wait before resuming a stream whose server gave no `retry` value. */
export const DEFAULT_RESUME_DELAY_MS = 1_000;

function mediaType(response: Response): string {
  return (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

async function readBytes(response: Response, maxBytes: number): Promise<Uint8Array | undefined> {
  const body = response.body;
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

async function readText(response: Response, maxBytes: number): Promise<string | undefined> {
  const bytes = await readBytes(response, maxBytes);
  return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Is this the final reply to our request? A null id is allowed only for an error. */
function finalReplyOf(message: unknown, proxyId: string): ChildReply | undefined {
  if (!isResponse(message)) return undefined;
  if (message.id === proxyId || (message.id === null && message.error !== undefined)) {
    return { kind: "response", message };
  }
  return undefined;
}

function finalReply(text: string, proxyId: string): ChildReply | undefined {
  return finalReplyOf(parseJson(text), proxyId);
}

/**
 * What the HTTP runtime does with a guarded call's reply stream while it reads it (MCP
 * 2025-11-25). Every message on the stream except the final reply is handed to `forward`;
 * the final reply is returned for the guard to record.
 */
export interface StreamHooks {
  /** The server answered with a reply stream: the client's reply becomes a stream too. */
  start(): void;
  /**
   * A complete event with data that is not the final reply: a progress or other notification, a
   * request from the server to the client (elicitation, sampling, roots), or anything else.
   * `message` is the parsed JSON, or undefined when the data is not JSON.
   */
  forward(event: SseEvent, message: unknown): Promise<void>;
  /** A message arrived from the server, so the call is not idle. */
  activity(): void;
  /**
   * A comment line (a keep-alive) arrived. It is passed on to the client and does NOT count as
   * activity: a server that sends nothing else still runs into the idle limit.
   */
  comment(text: string): void;
  /**
   * How long the call may still wait before RetrySafe ends it: the sooner of the idle limit
   * (infinite while it is paused) and the overall limit.
   */
  remainingMs(): number;
  /** Ask the server to resume the stream after this event id (a GET with `Last-Event-ID`). */
  resume(lastEventId: string): Promise<Response>;
  /** Wait before resuming. Settles early when the call is cut off. */
  wait(ms: number): Promise<void>;
}

function cutOff(abort: AbortState): ChildReply | undefined {
  return stoppedReply(abort);
}

function endedText(ended: ChildReply): string {
  return ended.kind === "closed" ? ended.reason : "the server's reply stream ended";
}

/**
 * Read a guarded call's reply stream to its final reply, handing everything else to `hooks`.
 * When the stream ends or breaks without the final reply and the server gave event ids, the
 * stream is resumed with a GET carrying `Last-Event-ID`, after the server's `retry` time (MCP
 * 2025-11-25 polling and resumability). The caller's idle timer bounds how long that may take.
 * A stream that cannot be resumed (no event id, the GET refused or failed) ends ambiguous.
 */
async function readSse(
  first: Response,
  proxyId: string,
  abort: AbortState,
  hooks: StreamHooks | undefined,
): Promise<ChildReply> {
  hooks?.start();
  let response = first;
  let lastEventId: string | undefined;
  let retryMs: number | undefined;
  // Everything read from the server on this call's stream, across resumes.
  let streamBytes = 0;
  for (;;) {
    let ended: ChildReply;
    const body = response.body;
    if (body === null) {
      ended = { kind: "closed", reason: "the server opened a reply stream with no body" };
    } else {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseParser(hooks === undefined ? undefined : (text) => hooks.comment(text));
      try {
        let finished = false;
        while (!finished) {
          const { done, value } = await reader.read();
          finished = done;
          if (!done) streamBytes += value.byteLength;
          if (streamBytes > MAX_REPLY_BYTES) {
            await reader.cancel().catch(() => undefined);
            return { kind: "closed", reason: "the server's reply stream was too large to read" };
          }
          const events = done
            ? [...parser.push(decoder.decode()), ...parser.flush()]
            : parser.push(decoder.decode(value, { stream: true }));
          if (parser.pending > MAX_REPLY_BYTES) {
            await reader.cancel().catch(() => undefined);
            return { kind: "closed", reason: "the server's reply stream was too large to read" };
          }
          for (const event of events) {
            if (event.id !== undefined) lastEventId = event.id;
            if (event.retry !== undefined) retryMs = event.retry;
            // A priming event or a keep-alive carries no message.
            if (event.data === "") continue;
            const message = parseJson(event.data);
            const found = finalReplyOf(message, proxyId);
            if (found !== undefined) {
              // The final reply ends the call; stop reading.
              await reader.cancel().catch(() => undefined);
              return found;
            }
            hooks?.activity();
            // Anything else (progress, a request to the client, log lines) is not the answer.
            await hooks?.forward(event, message);
          }
        }
        ended = {
          kind: "closed",
          reason: "the server's reply stream ended before the final reply arrived",
        };
      } catch (error) {
        ended = replyForReadError(error, abort);
      }
    }
    const stopped = cutOff(abort);
    if (stopped !== undefined) return stopped;
    if (hooks === undefined || lastEventId === undefined) return ended;
    // The server gave an event id, so it can be asked to resume after it.
    const delayMs = retryMs ?? DEFAULT_RESUME_DELAY_MS;
    // A wait that would run past the call's time limit is not started: the call ends uncertain
    // now, as it would when the limit ran out, instead of holding a connection for nothing.
    if (delayMs >= hooks.remainingMs()) {
      return {
        kind: "closed",
        reason: `${endedText(ended)}, and the server asked to wait ${delayMs} ms before resuming, which is longer than the call may take`,
      };
    }
    await hooks.wait(delayMs);
    const waited = cutOff(abort);
    if (waited !== undefined) return waited;
    let next: Response;
    try {
      next = await hooks.resume(lastEventId);
    } catch (error) {
      // The call itself was sent: a failed resume never proves it did not run.
      return (
        cutOff(abort) ?? {
          kind: "closed",
          reason: `${endedText(ended)}, and resuming it failed: ${errorText(error)}`,
        }
      );
    }
    if (next.status < 200 || next.status >= 300 || mediaType(next) !== "text/event-stream") {
      await next.body?.cancel().catch(() => undefined);
      return {
        kind: "closed",
        reason: `${endedText(ended)}, and the server refused to resume it (HTTP ${next.status})`,
      };
    }
    response = next;
  }
}

/** 400, 404 or 405 with a JSON-RPC error that proves the server rejected the request unread. */
function rejectedBody(text: string, proxyId: string): ChildReply | undefined {
  const message = parseJson(text);
  if (!isResponse(message) || !isRecord(message.error)) return undefined;
  if (message.id !== null && message.id !== proxyId) return undefined;
  const code = message.error.code;
  // "URL elicitation required": nothing ran, and the whole answer goes to the client (wire.ts).
  if (code === URL_ELICITATION_REQUIRED_CODE) {
    return { kind: "response", message: { ...message, id: proxyId } };
  }
  if (typeof code !== "number" || !REJECTED_ERROR_CODES.has(code)) return undefined;
  return { kind: "response", message: { id: proxyId, error: message.error } };
}

/** A JSON-RPC error with no result: what the SDK's servers send for a session they do not know. */
function isSessionError(text: string): boolean {
  const message = parseJson(text);
  return (
    isRecord(message) &&
    message.method === undefined &&
    isRecord(message.error) &&
    !("result" in message)
  );
}

/** The server's own answer when it refused a request at the session layer, to pass on as is. */
export interface UpstreamRefusal {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Uint8Array;
}

export interface UpstreamReply {
  readonly reply: ChildReply;
  /**
   * Set when the server refused the request because it does not know its session (MCP
   * 2025-11-25). The reply is then `not_sent`, and the runtime passes this answer to the client.
   */
  readonly refusal?: UpstreamRefusal;
}

export interface ReadOptions {
  /** The request carried `Mcp-Session-Id`. */
  readonly inSession: boolean;
  /** For a reply stream: what to do with the messages before the final reply. */
  readonly stream?: StreamHooks;
}

/** Turn the upstream HTTP response to one proxy-owned request into a ChildReply. */
export async function readUpstreamReply(
  response: Response,
  proxyId: string,
  abort: AbortState,
  options: ReadOptions = { inSession: false },
): Promise<UpstreamReply> {
  const status = response.status;
  const discard = async (): Promise<void> => {
    await response.body?.cancel().catch(() => undefined);
  };
  try {
    if (status >= 200 && status < 300) {
      const type = mediaType(response);
      if (type === "text/event-stream") {
        return { reply: await readSse(response, proxyId, abort, options.stream) };
      }
      if (type === "application/json") {
        const text = await readText(response, MAX_REPLY_BYTES);
        if (text === undefined) {
          return { reply: { kind: "closed", reason: "the server's reply was too large to read" } };
        }
        return {
          reply: finalReply(text, proxyId) ?? {
            kind: "closed",
            reason: "the server's reply was not a JSON-RPC reply to this request",
          },
        };
      }
      await discard();
      return {
        reply: {
          kind: "closed",
          reason: `the server answered HTTP ${status} without a JSON-RPC reply`,
        },
      };
    }
    if (status === 400 || status === 404 || status === 405) {
      const bytes = await readBytes(response, MAX_ERROR_BODY_BYTES);
      const text = bytes === undefined ? undefined : new TextDecoder().decode(bytes);
      const rejected = text === undefined ? undefined : rejectedBody(text, proxyId);
      // MCP 2025-11-25: a server answers 404 to a request whose session it no longer knows, and
      // the client must start a new session. The server refused the request at the transport
      // layer and ran nothing. The SDK's example servers answer 400 with a JSON-RPC error instead
      // ("No valid session ID provided"); that counts too, unless the error has one of the
      // rejection codes, which keep their own rule below.
      const sessionRefused =
        options.inSession &&
        (status === 404 ||
          (status === 400 && rejected === undefined && text !== undefined && isSessionError(text)));
      if (sessionRefused) {
        return {
          reply: {
            kind: "not_sent",
            error: `the server does not know this session (HTTP ${status}), so it refused the request without running it`,
          },
          refusal: { status, headers: response.headers, body: bytes ?? new Uint8Array(0) },
        };
      }
      if (rejected !== undefined) return { reply: rejected };
      return {
        reply: {
          kind: "closed",
          reason: `the server answered HTTP ${status} without a parse or invalid-request error`,
        },
      };
    }
    await discard();
    return {
      reply: {
        kind: "closed",
        reason:
          status >= 500
            ? `the server answered HTTP ${status}`
            : `the server answered an unexpected HTTP ${status}`,
      },
    };
  } catch (error) {
    return { reply: replyForReadError(error, abort) };
  }
}
