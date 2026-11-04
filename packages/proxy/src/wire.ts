/**
 * JSON-RPC helpers and the two mappings the proxy needs: what the child server said becomes a
 * core DispatchOutcome, and what the guard decided becomes a reply to the client.
 *
 * The mapping is deliberately conservative. Only a reply that proves the server never ran the
 * tool counts as a safe failure. Everything else that is not a clean success is ambiguous, and
 * an ambiguous mutating call is never sent again without the provider being asked first.
 */
import {
  ANSWER_META_KEY,
  blockedActionText,
  type DispatchOutcome,
  type GuardResult,
  hasRepeatMarker,
  type LedgerRef,
  REPEAT_META_KEY,
  type Receipt,
  repeatMarker,
  repeatText,
  repeatWithoutResultText,
} from "@retrysafe/core";

export type JsonRpcId = string | number;

/** Ids RetrySafe uses toward the child. A client may not use them. */
export const PROXY_ID_PREFIX = "retrysafe:";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || typeof value === "number";
}

/** A map key that keeps the number 1 and the string "1" apart. */
export function idKey(id: JsonRpcId): string {
  return `${typeof id}:${id}`;
}

export interface RequestMessage {
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params?: unknown;
}

export interface ResponseMessage {
  readonly id: JsonRpcId | null;
  readonly result?: unknown;
  readonly error?: unknown;
}

export function isRequest(message: unknown): message is RequestMessage {
  return isRecord(message) && typeof message.method === "string" && isJsonRpcId(message.id);
}

/** A reply to a request: has an id and a result or an error, and no method. */
export function isResponse(message: unknown): message is ResponseMessage {
  return (
    isRecord(message) &&
    message.method === undefined &&
    (message.id === null || isJsonRpcId(message.id)) &&
    ("result" in message || "error" in message)
  );
}

export function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

export function line(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}

/**
 * JSON-RPC errors that prove the server never ran the tool: parse error, invalid request,
 * method not found, invalid params. Every other error code may come from a server that failed
 * after committing.
 */
export const REJECTED_ERROR_CODES: ReadonlySet<number> = new Set([-32700, -32600, -32601, -32602]);

/**
 * MCP 2025-11-25 "URL elicitation required": the server did not process the request, because the
 * user must first complete a URL-based step. RetrySafe records the attempt as not sent and passes
 * the server's error to the client unchanged. A server that runs the action and then answers this
 * way can have it run twice (docs/limits.md).
 */
export const URL_ELICITATION_REQUIRED_CODE = -32042;

/** What came back from the child for one proxy-owned request. */
export type ChildReply =
  | { readonly kind: "response"; readonly message: ResponseMessage }
  | { readonly kind: "not_sent"; readonly error: string }
  | { readonly kind: "timeout"; readonly limit: "idle" | "cap"; readonly afterMs: number }
  | { readonly kind: "closed"; readonly reason: string };

/** What the proxy remembers about a call, to answer the client if the guard says "safe failure". */
export interface ReplyCapture {
  /** The server's own JSON-RPC error, when it proved the tool never ran. */
  rejectedError?: unknown;
  /** Why nothing could be sent, when the request never left. */
  notSent?: string;
  /**
   * The server's whole JSON-RPC answer, when the latest send was answered "URL elicitation
   * required" (-32042). The client gets it back unchanged apart from the request id, whatever
   * the guard decided about the operation.
   */
  urlElicitation?: Record<string, unknown> | undefined;
  /**
   * The wrapped server's own short reason code (for example `invalid_operation_id`) when it
   * answered with an error. Only a code in a safe format is kept, never its raw text. The call
   * still ends uncertain, because RetrySafe cannot verify that the server sent nothing.
   */
  serverReasonCode?: string | undefined;
  /**
   * True when the server gave a reason code that RetrySafe does not pass on (it is not on
   * `KNOWN_REASON_CODES`). The uncertain answer then says so, without repeating the code.
   */
  serverReasonDropped?: boolean | undefined;
  /**
   * The tool result the server returned to the latest send of this call, when it was a clean
   * success. The reply builder compares it, by identity, with the result the guard hands back, to
   * tell an answer this call just got from the server from one read out of the ledger.
   */
  sentResult?: Record<string, unknown> | undefined;
}

/**
 * The reason codes RetrySafe passes from a wrapped server to the agent. Anything else is dropped,
 * because a code is free text the server chose: it could be a secret, or an instruction to the
 * agent. The list is the hardened servers' own codes, RetrySafe's own, and the well-known
 * JSON-RPC and HTTP-style names. Compared exactly, case and all.
 */
export const KNOWN_REASON_CODES: ReadonlySet<string> = new Set([
  // The hardened servers' own codes. `invalid_operation_id` is no longer sent by either hardened
  // server (core's reader refuses a bad ID with `idempotency_key_conflict`); it stays on the list
  // so a wrapped server that still uses it is passed on, and the README leaves it out.
  "invalid_arguments",
  "invalid_operation_id",
  "operation_id_required",
  "provider_error",
  "provider_unreachable",
  "internal_error",
  "idempotency_key_conflict",
  "idempotency_key_in_progress",
  // RetrySafe's own.
  "retrysafe.uncertain",
  "retrysafe.failed_safe",
  "retrysafe.not_executed",
  "retrysafe.not_sent",
  "retrysafe.internal",
  // JSON-RPC 2.0 error names.
  "parse_error",
  "invalid_request",
  "method_not_found",
  "invalid_params",
  // Well-known HTTP-style names.
  "unauthorized",
  "forbidden",
  "not_found",
  "rate_limited",
  "timeout",
]);

/** The server's reason code if RetrySafe knows it, else undefined. Never free text. */
export function reasonCodeFrom(value: unknown): string | undefined {
  return typeof value === "string" && KNOWN_REASON_CODES.has(value) ? value : undefined;
}

/** True when the server gave some reason code, known or not. */
function gaveReasonCode(value: unknown): boolean {
  return typeof value === "string" && value !== "";
}

function receiptFrom(result: Record<string, unknown>, field: string | null): Receipt | null {
  if (field === null) return null;
  const structured = result.structuredContent;
  if (!isRecord(structured)) return null;
  const value = structured[field];
  if (typeof value === "string" && value !== "") {
    return { field, value, observedAt: new Date().toISOString() };
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return { field, value: String(value), observedAt: new Date().toISOString() };
  }
  return null;
}

export function toDispatchOutcome(
  reply: ChildReply,
  receiptField: string | null,
  capture: ReplyCapture,
): DispatchOutcome {
  // Only the latest send's reason counts.
  capture.serverReasonCode = undefined;
  capture.serverReasonDropped = undefined;
  capture.sentResult = undefined;
  capture.urlElicitation = undefined;
  switch (reply.kind) {
    case "not_sent":
      capture.notSent = reply.error;
      return { kind: "not_sent", error: reply.error };
    case "timeout":
      return {
        kind: "ambiguous",
        error:
          reply.limit === "cap"
            ? `the call ran past the ${reply.afterMs} ms overall limit`
            : `the server went quiet for ${reply.afterMs} ms`,
      };
    case "closed":
      return { kind: "ambiguous", error: reply.reason };
    case "response": {
      const message = reply.message;
      if (message.error !== undefined) {
        const error = message.error;
        const code = isRecord(error) ? error.code : undefined;
        if (code === URL_ELICITATION_REQUIRED_CODE) {
          // The server says it did not process the request and wants a URL step first. Nothing
          // ran, so the attempt is not sent; the answer itself goes to the client as it came.
          capture.urlElicitation = { ...message };
          return {
            kind: "not_sent",
            error:
              "the server answered 'URL elicitation required' (-32042), so it did not run the action",
          };
        }
        if (typeof code === "number" && REJECTED_ERROR_CODES.has(code)) {
          const text = isRecord(error) && typeof error.message === "string" ? error.message : "";
          capture.rejectedError = error;
          return {
            kind: "rejected",
            error: `server rejected the call (${code}) ${text}`.trim(),
            result: error,
          };
        }
        const data = isRecord(error) ? error.data : undefined;
        const given = isRecord(data) ? data.code : undefined;
        capture.serverReasonCode = reasonCodeFrom(given);
        capture.serverReasonDropped =
          gaveReasonCode(given) && capture.serverReasonCode === undefined;
        return { kind: "ambiguous", error: "the server answered with an error" };
      }
      const result = message.result;
      if (!isRecord(result))
        return { kind: "ambiguous", error: "the server's reply was malformed" };
      // A result that says isError may still follow a committed effect, so it is not a safe failure.
      if (result.isError !== undefined && result.isError !== false) {
        const structured = result.structuredContent;
        const given = isRecord(structured) ? structured.code : undefined;
        capture.serverReasonCode = reasonCodeFrom(given);
        capture.serverReasonDropped =
          gaveReasonCode(given) && capture.serverReasonCode === undefined;
        return { kind: "ambiguous", error: "the server reported a tool error" };
      }
      capture.sentResult = result;
      return { kind: "success", result, receipt: receiptFrom(result, receiptField) };
    }
  }
}

/**
 * What RetrySafe knows about a tool's `outputSchema`: it saw the tool in a tools/list and the
 * entry declared one (`declares`) or did not (`none`), or it has not seen the tool listed
 * (`unknown`, for example an HTTP runtime that restarted while the client kept its session).
 */
export type OutputSchemaKnowledge = "declares" | "none" | "unknown";

/**
 * One of RetrySafe's own answers, as a tool result marked as an error. The words are the text;
 * the machine-readable payload is always in `_meta["com.retrysafe/answer"]`. It is also the
 * `structuredContent` only when the tool is known to declare no output schema: a client that
 * knows the schema checks any structured content it gets against it, even on an error, and a
 * tool whose schema RetrySafe does not know may declare one.
 */
function answerResult(
  id: JsonRpcId,
  text: string,
  payload: Record<string, unknown>,
  schema: OutputSchemaKnowledge,
): unknown {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      isError: true,
      content: [{ type: "text", text }],
      ...(schema === "none" ? { structuredContent: payload } : {}),
      _meta: { [ANSWER_META_KEY]: payload },
    },
  };
}

function rpcError(
  id: JsonRpcId | null,
  code: number,
  message: string,
  data?: Record<string, unknown>,
): unknown {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

export function receiptJson(receipt: Receipt | null): Record<string, string> | null {
  return receipt === null
    ? null
    : { field: receipt.field, value: receipt.value, observedAt: receipt.observedAt };
}

/**
 * The refusal for a blocked call: the one plain-words text from core (`blockedActionText`), which
 * names the exact `retrysafe ops resolve` command and the new-operation-ID option. The details of
 * why go in `next_actions`, for machines and logs.
 */
function uncertainReply(
  id: JsonRpcId,
  operationId: string,
  message: string,
  nextActions: readonly string[],
  capture: ReplyCapture,
  schema: OutputSchemaKnowledge,
): unknown {
  const serverReasonCode = capture.serverReasonCode;
  let text = message;
  if (serverReasonCode !== undefined) {
    text = `${message}\n\nThe server answered this call with the reason code "${serverReasonCode}". RetrySafe cannot check what that means, so it still treats the action as unclear.`;
  } else if (capture.serverReasonDropped === true) {
    text = `${message}\n\nThe server gave a reason RetrySafe does not pass on. RetrySafe cannot check what it means, so it still treats the action as unclear.`;
  }
  return answerResult(
    id,
    text,
    {
      code: "retrysafe.uncertain",
      operation_id: operationId,
      next_actions: nextActions,
      ...(serverReasonCode === undefined ? {} : { server_reason_code: serverReasonCode }),
    },
    schema,
  );
}

/**
 * A repeat answer: the earlier tool result with a plain-language first text item saying it is a
 * repeat, and the marker in the result's `_meta` under `com.retrysafe/repeat`. The result's
 * `structuredContent` is never added to or changed, so a client that checks it against the tool's
 * output schema accepts it.
 *
 * Without a stored tool result there is nothing to hand back but the receipt, in words. RetrySafe
 * never makes up structured content: a tool that declares an output schema (or may, when
 * RetrySafe has not seen it listed) is answered with an error that has no structured content, and
 * text that says the action succeeded and is not to be sent again. The marker and the payload
 * `{ code: "retrysafe.repeat_without_result", operation_id }` are in `_meta`.
 */
function repeatReply(
  id: JsonRpcId,
  operationId: string,
  stored: unknown,
  receipt: Receipt | null,
  callerSentOperationId: boolean,
  schema: OutputSchemaKnowledge,
): unknown {
  const marker = repeatMarker(operationId, receipt);
  if (isRecord(stored) && Array.isArray(stored.content)) {
    // A server behind the runtime may already have said it is a repeat. The sentence appears
    // once: the runtime adds its own only when the result does not carry one.
    const text = isMarkedRepeat(stored)
      ? []
      : [{ type: "text", text: repeatText(callerSentOperationId) }];
    const meta = isRecord(stored._meta) ? stored._meta : {};
    return {
      jsonrpc: "2.0",
      id,
      result: {
        ...stored,
        content: [...text, ...stored.content],
        _meta: { ...meta, [REPEAT_META_KEY]: marker },
      },
    };
  }
  // No kept result. Only a tool RetrySafe knows declares no output schema can be answered with a
  // plain, non-error result. Otherwise (it declares one, or RetrySafe has not seen it listed) the
  // answer is an error with no structured content: the reference client skips the "must return
  // structured content" rule for an error and checks nothing else when there is none.
  const asError = schema !== "none";
  return {
    jsonrpc: "2.0",
    id,
    result: {
      isError: asError,
      content: [
        { type: "text", text: repeatText(callerSentOperationId) },
        {
          type: "text",
          text: repeatWithoutResultText(operationId, receipt, asError),
        },
      ],
      _meta: {
        [REPEAT_META_KEY]: marker,
        [ANSWER_META_KEY]: { code: "retrysafe.repeat_without_result", operation_id: operationId },
      },
    },
  };
}

/** True when a tool result's `_meta` already carries a RetrySafe repeat marker. */
function isMarkedRepeat(result: Record<string, unknown>): boolean {
  return hasRepeatMarker(result);
}

/**
 * True when the server said, in the answer this very call got from it, that the provider did the
 * action for this request (Stripe's and Resend's replay header was absent) and did not mark the
 * answer as a repeat. Such an answer is a fresh one, even when the call was a re-send of a lost
 * one: it must not be called an earlier request that was not run again.
 */
function doneNowByServer(result: unknown, capture: ReplyCapture): boolean {
  if (!isRecord(result) || result !== capture.sentResult) return false;
  const structured = isRecord(result.structuredContent) ? result.structuredContent : {};
  return structured.idempotent_replayed === false && !isMarkedRepeat(result);
}

/**
 * The reply the client gets, under the client's own request id.
 *
 * Every answer that hands back an earlier result instead of running the call (`deduplicated`)
 * says so: a first text item in plain words and the marker in `_meta["com.retrysafe/repeat"]`
 * (`{ operation_id, repeat_of_earlier_call: true, receipt }`), the same as the hardened servers.
 * `structuredContent` is never added to or changed on a result that is not an error.
 *
 * Only a safe failure the guard says came from this request never leaving (not_sent) or from a
 * provider rejection is reported as "did not run". Any other safe failure, including one with
 * no cause, is reported as uncertain: a wrong "uncertain" costs a manual check, a wrong "did not
 * run" can cost a duplicate. `ref` says which record a resolve command must be pointed at.
 */
export function guardResultToReply(
  id: JsonRpcId,
  result: GuardResult,
  capture: ReplyCapture,
  callerSentOperationId: boolean,
  ref: LedgerRef,
  schema: OutputSchemaKnowledge = "unknown",
): unknown {
  // The server's "URL elicitation required" answer to the latest send goes to the client
  // unchanged, so the user can see the link. This holds on a re-send of an uncertain call too:
  // the guard keeps that operation blocked, and the client still sees the link.
  if (result.status !== "confirmed" && capture.urlElicitation !== undefined) {
    return { ...capture.urlElicitation, id };
  }
  switch (result.status) {
    case "confirmed": {
      if (result.deduplicated && doneNowByServer(result.result, capture)) {
        return { jsonrpc: "2.0", id, result: result.result };
      }
      if (result.deduplicated) {
        return repeatReply(
          id,
          result.operationId,
          result.result,
          result.receipt,
          callerSentOperationId,
          schema,
        );
      }
      if (result.result !== undefined) return { jsonrpc: "2.0", id, result: result.result };
      // Confirmed, but there is no result to hand back: the same answer as a repeat without one.
      return repeatReply(
        id,
        result.operationId,
        undefined,
        result.receipt,
        callerSentOperationId,
        schema,
      );
    }
    case "uncertain":
      return uncertainReply(
        id,
        result.operationId,
        result.message,
        result.nextActions,
        capture,
        schema,
      );
    case "failed_safe": {
      if (result.cause === "rejected") {
        if (capture.rejectedError !== undefined) {
          return { jsonrpc: "2.0", id, error: capture.rejectedError };
        }
        return answerResult(
          id,
          result.error,
          { code: "retrysafe.not_executed", operation_id: result.operationId },
          schema,
        );
      }
      if (result.cause === "not_sent") {
        return rpcError(
          id,
          -32603,
          `RetrySafe could not send this action to the server, so it did not run: ${capture.notSent ?? result.error}`,
          { code: "retrysafe.not_sent", operation_id: result.operationId },
        );
      }
      return uncertainReply(
        id,
        result.operationId,
        blockedActionText(result.operationId, ref, true),
        [
          "Do not retry this action automatically: it may already have happened.",
          `RetrySafe reported: ${result.error}`,
          `Check with the provider whether operation ${result.operationId} took effect, then record what you found with the retrysafe ops resolve command in the answer.`,
        ],
        capture,
        schema,
      );
    }
  }
}

export { rpcError };
