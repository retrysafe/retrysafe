/**
 * The guard: the one place that ties classification, the ledger and reconciliation together
 * Every mutating call goes through `execute`:
 *
 *   plan in the ledger (durable) -> compare-and-set to DISPATCHED -> send -> record the outcome
 *
 * Rules the guard never breaks:
 * - Nothing is sent before the PLANNED row is on disk and the move to DISPATCHED has won.
 * - The first send that could reach the provider records, once, its time and the end of the
 *   provider's key lifetime (`keyTtlMs` at that send). Nothing later creates, moves or extends
 *   it: not a later call's `keyTtlMs`, not a caller's deadline, not a manual reconcile.
 * - Only a tool whose key RetrySafe controls (policy reuse_key) is ever sent a second time
 *   automatically. Under reconcile_first or fail_closed there is no replay and no extra send.
 * - An ambiguous result leads to UNCERTAIN, then to reconciliation. Any later send of that
 *   operation (a replay, the one extra send after a "not executed" finding, or a retry after
 *   that) is a re-send, and goes out only under the rule in `resend.ts`: a key lifetime was
 *   recorded at the first send, more than the safety margin of it is left, and the clock has not
 *   moved backward against anything the ledger has written. No recorded lifetime means no
 *   re-send, ever.
 * - Only a failure that proves nothing happened is reported as a safe failure: the very request
 *   never left (not_sent), or the provider rejected it, with no ambiguous send earlier in the
 *   operation's history. A refused re-send, a "not executed" finding RetrySafe did not act on,
 *   and a failed re-send after an ambiguous send are all reported as uncertain, because a
 *   read-only check can be wrong. Such an operation also keeps blocking identical no-ID calls.
 * - Only the replay strategy is handed a way to send, and that way is the guard's own gated
 *   `resend`. Read-only strategies get a context with nothing that can send.
 * - Caller and manual-reconcile deadlines only set when RetrySafe stops asking the provider. A
 *   replay is a way of asking, so once the checking deadline has passed there is no replay,
 *   even if the key lifetime has time left: a checking deadline earlier than the key lifetime
 *   ends replay early. A deadline never creates, moves or extends the key lifetime.
 * - Every state change is a `transition()` applied through `ledger.apply()`; nothing else
 *   writes state. Every request that goes out has its own attempt row and attempt number.
 * - A success whose reply provably never reached the caller (`replySignal` aborted, or
 *   `markReplyUndelivered`) is flagged in the ledger. The caller's identical re-issue with no
 *   operation ID gets the original result back, marked deduplicated, and nothing is sent. The
 *   guard never clears the flag itself: the runtime calls `markReplyDelivered` once it has
 *   written that answer to the client. Until then every identical no-ID call gets the same
 *   stored answer, so two re-issues at once, or a crash before the answer was written, never
 *   lead to a second send. The flag has a bounded life (see the ledger): after it, an identical
 *   no-ID call is a new action.
 * - A person can resolve an unknown outcome by hand (`retrysafe ops resolve`, see `resolve.ts`).
 *   Resolved as happened, it is a confirmed operation, so an identical call with no operation ID
 *   is a new action. Resolved as not happened, a retry with the same operation ID may send: the
 *   person is the proof, so the key-lifetime rule for a re-send does not apply to that one retry.
 *   Every blocked call is told, in plain words, the exact command that does this
 *   (`blockedActionText`).
 * - Every answer that is an earlier result rather than a fresh run has `deduplicated: true`.
 *   Whatever turns it into a reply must say so in plain words (`REPEAT_OF_EARLIER_CALL_TEXT`),
 *   so a deliberate repeat that RetrySafe matched to an earlier call is never swallowed
 *   silently.
 */

import type { ApplyPatch, Ledger } from "./ledger.js";
import { argumentHash, newOperationId } from "./operation-id.js";
import {
  type Clock,
  DEFAULT_REPLAY_SAFETY_MARGIN_MS,
  deadlinePassed,
  type ReconciliationRun,
  type ReconciliationStrategy,
  type ResendOutcome,
  runReconciliation,
} from "./reconciler.js";
import { blockedActionText, type LedgerRef, resolveCommand } from "./refusal.js";
import { resendDecision } from "./resend.js";
import { isTrustedNotExecuted } from "./resolve.js";
import { transition } from "./state-machine.js";
import { checkDurationMs, checkKeyTtlMs, parseInstant } from "./time.js";
import {
  type Classification,
  type DispatchOutcome,
  type OperationRecord,
  type OperationState,
  type Receipt,
  type ReconciledOutcome,
  type RetryPolicy,
  RetrySafeError,
} from "./types.js";

/**
 * The first text item of every reply that hands back an earlier result instead of running the
 * call, when the caller sent no operation ID (a repeat is never silent). The next
 * identical call with no ID is a new action, and the sentence says so.
 */
export const REPEAT_OF_EARLIER_CALL_TEXT =
  "This is the result of an earlier identical request whose reply did not reach you. RetrySafe did not run it again, so nothing new happened. If you send the same call again with no operation ID, it will run again as a new action.";

/**
 * The same, when the caller reused an operation ID. Sending again with that same ID returns this
 * same earlier result; only a new ID runs the action again.
 */
export const REPEAT_OF_SAME_ID_TEXT =
  "This is the result of an earlier request with the same operation ID. RetrySafe did not run it again, so nothing new happened. Sending it again with this same operation ID gives this same result. To do it again as a separate action, use a new operation ID.";

/** The plain-language first line of a repeat answer. */
export function repeatText(callerSentOperationId: boolean): string {
  return callerSentOperationId ? REPEAT_OF_SAME_ID_TEXT : REPEAT_OF_EARLIER_CALL_TEXT;
}

/**
 * The `_meta` key that carries the repeat marker on a repeat answer. A repeat answer never adds or
 * changes a key in `structuredContent`: a tool that declares an output schema must still see a
 * result that fits it. The value is `{ operation_id, repeat_of_earlier_call: true, deduplicated:
 * true, receipt }`.
 */
export const REPEAT_META_KEY = "com.retrysafe/repeat";

/**
 * The `_meta` key that carries the machine-readable payload of RetrySafe's own answers: uncertain,
 * blocked, did not run, a conflict, an internal error, and a repeat with no kept result. The value
 * is the object that used to be the whole `structuredContent` or its `retrysafe` key
 * (`{ code, operation_id, next_actions, ... }`). It is always in `_meta`, which a client does not
 * check against a tool's output schema. `structuredContent` carries it too, but only when the
 * sender KNOWS the tool declares no `outputSchema` (see `answerStructuredContent`).
 */
export const ANSWER_META_KEY = "com.retrysafe/answer";

/**
 * What the `structuredContent` of one of RetrySafe's own answers is, or undefined to leave it out.
 * A client that knows a tool's output schema checks any structured content it gets against it,
 * even on an error, so RetrySafe sends it only when it knows the tool declares none. When the tool
 * declares one, or RetrySafe has not seen the tool listed, there is none.
 */
export function answerStructuredContent(
  payload: Record<string, unknown>,
  declaresNoOutputSchema: boolean,
): Record<string, unknown> | undefined {
  return declaresNoOutputSchema ? payload : undefined;
}

/**
 * The machine-readable payload of a RetrySafe answer, read from `_meta` first and from
 * `structuredContent` (an object, with the payload either at its top level or under a
 * `retrysafe` key) for servers that still send it there. Undefined when the result carries none.
 */
export function readAnswerPayload(result: unknown): Record<string, unknown> | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const record = result as { _meta?: unknown; structuredContent?: unknown };
  const fromMeta = recordAt(record._meta, ANSWER_META_KEY);
  if (fromMeta !== undefined) return fromMeta;
  const structured = record.structuredContent;
  if (typeof structured !== "object" || structured === null || Array.isArray(structured)) {
    return undefined;
  }
  return recordAt(structured, "retrysafe") ?? (structured as Record<string, unknown>);
}

function recordAt(holder: unknown, key: string): Record<string, unknown> | undefined {
  if (typeof holder !== "object" || holder === null || Array.isArray(holder)) return undefined;
  const value = (holder as Record<string, unknown>)[key];
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The repeat marker's value: what a repeat answer carries under `REPEAT_META_KEY`. */
export function repeatMarker(
  operationId: string,
  receipt: Receipt | null,
): {
  readonly operation_id: string;
  readonly repeat_of_earlier_call: true;
  readonly deduplicated: true;
  readonly receipt: { field: string; value: string; observedAt: string } | null;
} {
  return {
    operation_id: operationId,
    repeat_of_earlier_call: true,
    deduplicated: true,
    receipt:
      receipt === null
        ? null
        : { field: receipt.field, value: receipt.value, observedAt: receipt.observedAt },
  };
}

/** True when a tool result's `_meta` carries a RetrySafe repeat marker. */
export function hasRepeatMarker(result: unknown): boolean {
  if (typeof result !== "object" || result === null) return false;
  const meta = (result as { _meta?: unknown })._meta;
  if (typeof meta !== "object" || meta === null) return false;
  const marker = (meta as Record<string, unknown>)[REPEAT_META_KEY];
  return (
    typeof marker === "object" &&
    marker !== null &&
    (marker as { repeat_of_earlier_call?: unknown }).repeat_of_earlier_call === true
  );
}

/**
 * The second text item of a repeat answer when the original result was not kept, so only the
 * operation ID and receipt can be shown. When the tool declares an output schema
 * (`declaresOutputSchema`), the answer is marked as an error so that it does not claim a shape it
 * cannot fill in, and this text says why.
 */
export function repeatWithoutResultText(
  operationId: string,
  receipt: Receipt | null,
  declaresOutputSchema: boolean,
): string {
  const receiptText = receipt === null ? "" : ` Receipt: ${receipt.field} ${receipt.value}.`;
  const base = `The original result was not kept, so it cannot be shown here. Operation ID: ${operationId}.${receiptText}`;
  if (!declaresOutputSchema) return base;
  return `${base} This reply is marked as an error only because this tool promises a result in a fixed shape and RetrySafe has no result to fill it with. The action itself succeeded. Do not send it again unless you want it done a second time.`;
}

/** Exactly what goes into `params._meta` on every dispatch. */
export type OperationMeta = {
  readonly "com.retrysafe/operation": { readonly id: string; readonly attempt: number };
  /** SEP-3182's name. Always equal to the operation ID. */
  readonly idempotencyKey: string;
};

export interface DispatchContext {
  readonly operationId: string;
  /** 1-based; the ledger's attempt counter for mutating tools. */
  readonly attempt: number;
  /** Equal to `operationId`. */
  readonly idempotencyKey: string;
  readonly meta: OperationMeta;
}

export type GuardDispatch = (ctx: DispatchContext) => Promise<DispatchOutcome>;

export interface GuardRequest {
  /** Reuse an ID to retry the same intent; omit it for a new intent. */
  readonly operationId?: string;
  readonly toolName: string;
  /**
   * The call's details, as hashed to decide whether a repeat is the same action. There is exactly
   * one reading: the caller must read every call of a tool the same way (the runtime freezes
   * which argument holds the operation ID, see the ledger's identity rules), so two different
   * calls are never merged and an identical call always gets the same hash.
   */
  readonly args: Readonly<Record<string, unknown>>;
  readonly classification: Classification;
  readonly dispatch: GuardDispatch;
  readonly strategies?: readonly ReconciliationStrategy[];
  /**
   * ISO 8601 with a time zone: when RetrySafe stops asking the provider. Stored as the
   * operation's checking deadline (a later call's value replaces it, earlier or later). It may
   * be later than the key lifetime. It never allows a re-send or extends the key lifetime, but a
   * replay is a way of asking, so once this deadline has passed RetrySafe no longer replays,
   * even if the key lifetime has time left.
   */
  readonly reconcileDeadline?: string;
  /**
   * How long the provider honours an idempotency key, in milliseconds (from a profile's
   * idempotency TTL). Used only at the first send that could reach the provider, to record when
   * the key lifetime ends. Ignored on any later call. Finite, zero or more, and at most 100
   * years (`MAX_KEY_TTL_MS`); anything else is refused before anything is planned or sent.
   */
  readonly keyTtlMs?: number;
  /**
   * Aborted once the caller can no longer receive this call's reply: it hung up, sent a cancel
   * for the request, or the reply could not be written. If the call ends confirmed while this
   * is aborted, the ledger records the reply as not delivered, and the caller's identical
   * re-issue with no operation ID gets this result back instead of a second send
   * (EG-034). Checked when the call ends, in the same turn of the event loop as the ledger write
   * that confirmed it, so no other request can see the confirmed operation unflagged. Abort it
   * on evidence about this call's own reply, or on a cancel that names its request id. Over
   * HTTP, where request ids are shared by every client, such a cancel may be meant for another
   * call; a wrong abort only makes a later identical no-ID call get a marked repeat answer.
   */
  readonly replySignal?: AbortSignal;
}

/**
 * Why a call failed safely. Only these prove nothing happened: the request never left
 * (`not_sent`), the provider rejected it (`rejected`), or there was nothing to reconcile.
 */
export type FailedSafeCause = "not_sent" | "rejected" | "nothing_to_reconcile";

/** Why an operation is reported as uncertain. */
export type UncertainReason =
  /** No way to check right now; retrying the same operation checks again. */
  | "blocked"
  /** A check ran and could not tell; a later retry checks again. */
  | "inconclusive"
  /**
   * A check ran and could not tell, and no automatic check can run any more (the provider's
   * key lifetime is over and nothing else can ask). Only a person can settle it.
   */
  | "no_automatic_check"
  /** The checking deadline passed without an answer. Permanently unknown. */
  | "unresolved"
  /** A send after an ambiguous one was refused by the re-send rule. Nothing was sent. */
  | "resend_refused"
  /**
   * A read-only check found no record of the action, but RetrySafe did not trust that enough to
   * send it again itself. Nothing was sent.
   */
  | "not_executed_unverified"
  /** A send after an ambiguous one did not go through; the earlier send may still have. */
  | "resend_failed";

export type GuardResult =
  | {
      readonly status: "confirmed";
      readonly operationId: string;
      /** Present only when this call itself received a result. */
      readonly result?: unknown;
      readonly receipt: Receipt | null;
      /**
       * True when the effect already existed before this call; nothing new was sent for it. The
       * reply must say plainly that it is a repeat (see `repeatText`). After such a reply is
       * written to the client, call `markReplyDelivered`.
       */
      readonly deduplicated: boolean;
    }
  | {
      readonly status: "failed_safe";
      readonly operationId: string;
      readonly error: string;
      /** Always set by the guard. A runtime treats a missing cause as uncertain. */
      readonly cause?: FailedSafeCause;
    }
  | {
      readonly status: "uncertain";
      readonly operationId: string;
      readonly code: "retrysafe.uncertain";
      readonly nextActions: string[];
      /** Always set by the guard. */
      readonly reason?: UncertainReason;
      /**
       * What to tell the caller and the person: plain words, with the exact `retrysafe ops
       * resolve` command (operation ID filled in) and the new-operation-ID option. Runtimes show
       * this and nothing else as the refusal. `nextActions` carries the same commands plus the
       * details of why, for machines and logs.
       */
      readonly message: string;
    };

/** An uncertain answer before the guard adds the refusal text and the resolve commands. */
type UncertainDraft = Omit<Extract<GuardResult, { status: "uncertain" }>, "message">;
type InternalResult = Exclude<GuardResult, { status: "uncertain" }> | UncertainDraft;

export interface GuardOptions {
  readonly ledger: Ledger;
  readonly serverId: string;
  readonly clock?: Clock;
  /** Extra attempts for read-only tools after an ambiguous or unsent call. Default 2. */
  readonly readRetries?: number;
  /**
   * How far back a no-ID call looks for an unfinished identical operation (see `execute`).
   * Default: unlimited, so an operation that is still unknown blocks identical no-ID repeats
   * until it is resolved. A finite window reopens the duplicate risk after it expires.
   */
  readonly reissueWindowMs?: number;
  /**
   * Re-sending stops this long before the recorded key lifetime ends, to absorb clock skew
   * with the provider and a clock that is wrong across a restart. Finite, zero or more.
   * Default 3600000 (1 hour). Accepted limit: a clock that is wrong by more than the one-hour
   * margin, in either direction, across a restart (slow after it, or fast at the first send and
   * corrected before it) can let a re-send out after the provider forgot the key. Inside one
   * process the monotonic clock catches both directions.
   */
  readonly resendMarginMs?: number;
  /**
   * Monotonic milliseconds (default `performance.now`). For an operation first sent by this
   * process, the time since the first send is the larger of the wall-clock and the monotonic
   * measurement, so a wall clock stepping backward cannot stretch the key lifetime.
   */
  readonly monotonic?: () => number;
}

export interface ManualReconcileOptions {
  /**
   * ISO 8601 with a time zone. Replaces the checking deadline. It never creates or extends a key
   * lifetime; once it has passed, no replay is tried.
   */
  readonly reconcileDeadline?: string;
}

export interface Guard {
  execute(req: GuardRequest): Promise<GuardResult>;
  /**
   * Resolve an UNCERTAIN operation by hand, e.g. after a restart or with strategies that were
   * not available at call time. Safe to call repeatedly.
   */
  reconcile(
    operationId: string,
    args: Readonly<Record<string, unknown>>,
    strategies: readonly ReconciliationStrategy[],
    dispatch: GuardDispatch,
    options?: ManualReconcileOptions,
  ): Promise<GuardResult>;
  /**
   * Records, after the fact, that the reply for a confirmed operation never reached the caller:
   * writing it failed, or a cancel for the request arrived after it was sent (the caller then
   * ignores it). `result` is what the caller's re-issue gets back; leave it out to keep what is
   * stored. Call it before taking the next request from the same caller. Unknown IDs, and
   * operations that are not confirmed (those already block identical calls), are ignored.
   */
  markReplyUndelivered(operationId: string, result?: unknown): void;
  /**
   * Records that a repeat answer (`deduplicated: true`) for this operation was written to the
   * client successfully: the flag set by a lost reply is cleared, so a later identical call
   * with no operation ID is a new action again (EG-003, EG-040). Call it only after the write
   * succeeded, and not when that call's own reply signal was aborted. Unknown IDs are ignored.
   */
  markReplyDelivered(operationId: string): void;
}

export function operationMeta(operationId: string, attempt: number): OperationMeta {
  return {
    "com.retrysafe/operation": { id: operationId, attempt },
    idempotencyKey: operationId,
  };
}

function dispatchContext(operationId: string, attempt: number): DispatchContext {
  return {
    operationId,
    attempt,
    idempotencyKey: operationId,
    meta: operationMeta(operationId, attempt),
  };
}

/** What the guard works on for one call, independent of how the call started. */
interface Work {
  readonly operationId: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly dispatch: GuardDispatch;
  readonly strategies: readonly ReconciliationStrategy[];
  /** Key lifetime to record if this call makes the first send, if known. */
  readonly keyTtlMs: number | undefined;
  readonly policy: RetryPolicy;
  /** May an UNCERTAIN operation be reconciled in this call? */
  readonly mayReconcile: boolean;
  /** May one more send follow positive evidence that nothing happened? */
  readonly mayRedispatch: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function inProgress(record: OperationRecord): RetrySafeError {
  return new RetrySafeError(
    "idempotency_key_in_progress",
    `Operation ${record.operationId} is already in progress (${record.state})`,
    record.operationId,
  );
}

function conflict(operationId: string, detail: string): RetrySafeError {
  return new RetrySafeError("idempotency_key_conflict", detail, operationId);
}

function isConfirmedLike(record: OperationRecord): boolean {
  return (
    record.state === "CONFIRMED" ||
    record.state === "COMPENSATED" ||
    (record.state === "RECONCILED" && record.outcome === "confirmed")
  );
}

function confirmedFromRecord(record: OperationRecord): GuardResult {
  return {
    status: "confirmed",
    operationId: record.operationId,
    receipt: record.receipt,
    deduplicated: true,
  };
}

/** JSON text of a result to keep for an undelivered reply, or null when it cannot be kept. */
function resultJson(result: unknown): string | null {
  if (result === undefined) return null;
  try {
    const text = JSON.stringify(result);
    return typeof text === "string" ? text : null;
  } catch {
    return null;
  }
}

function usableStrategies(
  strategies: readonly ReconciliationStrategy[],
  policy: RetryPolicy,
): readonly ReconciliationStrategy[] {
  // Replaying a request is only safe when the provider honours the key we control. Anywhere
  // else a replay is a second execution, so it is never offered.
  return strategies.filter((s) => s.name !== "replay_same_key" || policy === "reuse_key");
}

function uncertainResult(
  operationId: string,
  kind: "blocked" | "inconclusive" | "no_automatic_check" | "unresolved",
): UncertainDraft {
  const nextActions: string[] = [
    "Do not retry this action automatically: it may already have happened.",
    "Check with the provider whether the action took effect.",
  ];
  if (kind === "unresolved") {
    nextActions.push(
      "The time allowed for checking has passed and the outcome is permanently unknown. A person has to check with the provider and record what they found with ops resolve (commands below).",
    );
  } else if (kind === "inconclusive") {
    nextActions.push(
      `Retry operation ${operationId} later: RetrySafe will check with the provider again before sending anything.`,
    );
  } else if (kind === "no_automatic_check") {
    nextActions.push(
      `RetrySafe cannot check this action with the provider any more: asking again will not help. A person should check with the provider, then record what they found with ops resolve for operation ${operationId} (commands below).`,
    );
  } else {
    nextActions.push(
      `RetrySafe has no safe way to check this action itself. A person should check with the provider, then record what they found with ops resolve for operation ${operationId} (commands below).`,
    );
  }
  return {
    status: "uncertain",
    operationId,
    code: "retrysafe.uncertain",
    nextActions,
    reason: kind,
  };
}

/**
 * A read-only check found no record, but RetrySafe did not send the action again itself: the
 * check might be wrong, so the caller must not be told it is safe to retry blind.
 */
function notExecutedUnverifiedResult(operationId: string, why: string): UncertainDraft {
  return {
    status: "uncertain",
    operationId,
    code: "retrysafe.uncertain",
    reason: "not_executed_unverified",
    nextActions: [
      "The provider shows no record of this action, but RetrySafe cannot be sure it did not happen, so it did not send it again. Nothing was sent.",
      `Why RetrySafe did not send it: ${why}.`,
      `Do not repeat it automatically. A person should check with the provider, then record what they found with ops resolve for operation ${operationId}.`,
    ],
  };
}

/** A send after an ambiguous one was refused by the re-send rule. Nothing was sent. */
function resendRefusedResult(operationId: string, why: string): UncertainDraft {
  return {
    status: "uncertain",
    operationId,
    code: "retrysafe.uncertain",
    reason: "resend_refused",
    nextActions: [
      `RetrySafe did not send operation ${operationId} again: ${why}. Nothing was sent.`,
      "An earlier send may have reached the provider, and once the provider forgets the key a new send can repeat the action.",
      `Do not repeat it automatically. A person should check with the provider, then record what they found with ops resolve for operation ${operationId}.`,
    ],
  };
}

/** A re-send after an ambiguous send did not go through. The earlier send may still have. */
function resendFailedResult(operationId: string, error: string): UncertainDraft {
  return {
    status: "uncertain",
    operationId,
    code: "retrysafe.uncertain",
    reason: "resend_failed",
    nextActions: [
      `RetrySafe sent operation ${operationId} again with the same key, and that attempt did not go through: ${error}.`,
      "An earlier send may still have reached the provider, so this does not prove the action did not happen.",
      `Retry operation ${operationId} with the same ID: RetrySafe sends it again only while the provider still recognises its key. Otherwise a person should check with the provider and record what they found with ops resolve for operation ${operationId}.`,
    ],
  };
}

export function createGuard(options: GuardOptions): Guard {
  const { ledger, serverId } = options;
  const clock: Clock = options.clock ?? (() => new Date());
  const readRetries = options.readRetries ?? 2;
  if (!Number.isInteger(readRetries) || readRetries < 0) {
    throw new RangeError(`readRetries must be a whole number, zero or more, got ${readRetries}`);
  }
  const reissueWindowMs = options.reissueWindowMs ?? Number.POSITIVE_INFINITY;
  if (Number.isNaN(reissueWindowMs) || reissueWindowMs < 0) {
    throw new RangeError(`reissueWindowMs must be zero or more, got ${reissueWindowMs}`);
  }
  const resendMarginMs = checkDurationMs(
    options.resendMarginMs ?? DEFAULT_REPLAY_SAFETY_MARGIN_MS,
    "resendMarginMs",
  );
  const monotonic = options.monotonic ?? (() => performance.now());

  const now = (): string => clock().toISOString();

  const ref: LedgerRef = { serverId, ledgerPath: ledger.path };

  /**
   * Adds the refusal text and the resolve commands to an uncertain answer. Every uncertain
   * answer leaves the guard through here, so every blocked call is told the same way out.
   */
  function finish(result: InternalResult, sentNow: boolean): GuardResult {
    if (result.status !== "uncertain") return result;
    const id = result.operationId;
    return {
      ...result,
      nextActions: [
        ...result.nextActions,
        `If the earlier one happened, record that: ${resolveCommand(id, "confirmed", ref)}`,
        `If it did not happen, record that: ${resolveCommand(id, "not_executed", ref)}`,
      ],
      message: blockedActionText(id, ref, sentNow),
    };
  }

  /**
   * First sends made by this process, with the monotonic time they started. Bounded: losing an
   * entry only drops the extra backward-clock protection, never the rule itself.
   */
  const localFirstSends = new Map<
    string,
    { readonly firstSentAt: string; readonly mono: number }
  >();
  const LOCAL_FIRST_SENDS_MAX = 10_000;

  function rememberFirstSend(operationId: string, firstSentAt: string, mono: number): void {
    localFirstSends.delete(operationId);
    localFirstSends.set(operationId, { firstSentAt, mono });
    if (localFirstSends.size > LOCAL_FIRST_SENDS_MAX) {
      const oldest = localFirstSends.keys().next();
      if (!oldest.done) localFirstSends.delete(oldest.value);
    }
  }

  /** Null when a re-send is allowed now; otherwise why not. See `resend.ts`. */
  function resendRefusal(record: OperationRecord): string | null {
    const local = localFirstSends.get(record.operationId);
    const decision = resendDecision({
      record,
      nowMs: clock().getTime(),
      marginMs: resendMarginMs,
      ledgerHighWater: ledger.highWaterMark(),
      ...(local !== undefined && local.firstSentAt === record.firstSentAt
        ? { monotonicElapsedMs: monotonic() - local.mono }
        : {}),
    });
    return decision.allowed ? null : decision.reason;
  }

  /** True when an earlier send of this operation had an ambiguous outcome. */
  function followsAmbiguousSend(record: OperationRecord): boolean {
    if (record.state === "PLANNED") return false;
    // A person checked and said it did not happen. They are the proof, so the retry they
    // allowed is an ordinary send, not a re-send under the key-lifetime rule.
    if (isTrustedNotExecuted(record)) return false;
    if (record.state === "RECONCILED") return true;
    return ledger.events(record.operationId).some((e) => e.to === "UNCERTAIN");
  }

  /**
   * The only way this module changes state: validate with `transition`, persist with `apply`.
   * This is the raw form: a lost compare-and-set surfaces as the ledger's illegal-transition error.
   */
  function rawStep(
    record: OperationRecord,
    to: OperationState,
    reason: string,
    extra: {
      outcome?: ReconciledOutcome;
      receipt?: Receipt | null;
      at?: string;
      firstSend?: { readonly keyLifetimeEnd: string | null };
      clearFirstSend?: true;
    } = {},
  ): OperationRecord {
    const event = transition({
      operationId: record.operationId,
      from: record.state,
      fromOutcome: record.outcome,
      to,
      ...(extra.outcome === undefined ? {} : { outcome: extra.outcome }),
      attempt: record.attempt,
      reason,
      at: extra.at ?? now(),
    });
    const patch: ApplyPatch = {
      ...(extra.receipt ? { receipt: extra.receipt } : {}),
      ...(extra.firstSend === undefined ? {} : { firstSend: extra.firstSend }),
      ...(extra.clearFirstSend === true ? { clearFirstSend: true } : {}),
    };
    return ledger.apply(event, Object.keys(patch).length === 0 ? undefined : patch);
  }

  /**
   * `rawStep`, except that losing the compare-and-set to another process (the stored state is
   * no longer the one we read) is reported as `idempotency_key_in_progress`, not as an internal
   * illegal-transition error. A genuinely illegal move still throws as before.
   */
  function step(
    record: OperationRecord,
    to: OperationState,
    reason: string,
    extra: Parameters<typeof rawStep>[3] = {},
  ): OperationRecord {
    try {
      return rawStep(record, to, reason, extra);
    } catch (error) {
      if (error instanceof RetrySafeError && error.code === "retrysafe.illegal_transition") {
        const current = ledger.get(record.operationId);
        if (current && current.state !== record.state) throw inProgress(current);
      }
      throw error;
    }
  }

  /** A dispatcher that throws may have sent the request, so a throw is an ambiguous outcome. */
  async function send(dispatch: GuardDispatch, ctx: DispatchContext): Promise<DispatchOutcome> {
    try {
      return await dispatch(ctx);
    } catch (error) {
      return { kind: "ambiguous", error: `dispatch threw: ${errorMessage(error)}` };
    }
  }

  async function executeRead(req: GuardRequest): Promise<GuardResult> {
    // Reads write nothing to the ledger, so the ID only correlates attempts.
    const operationId = req.operationId ?? newOperationId();
    let lastError = "read did not complete";
    for (let attempt = 1; attempt <= readRetries + 1; attempt++) {
      const outcome = await send(req.dispatch, dispatchContext(operationId, attempt));
      if (outcome.kind === "success") {
        return {
          status: "confirmed",
          operationId,
          result: outcome.result,
          receipt: outcome.receipt,
          deduplicated: false,
        };
      }
      if (outcome.kind !== "ambiguous" && outcome.kind !== "not_sent") {
        return { status: "failed_safe", operationId, error: outcome.error, cause: "rejected" };
      }
      lastError = outcome.error;
    }
    // A read changes nothing, so a read that never completed is still a safe failure.
    return {
      status: "failed_safe",
      operationId,
      error: `read failed after ${readRetries + 1} attempts: ${lastError}`,
      cause: "not_sent",
    };
  }

  /**
   * Send for a PLANNED, FAILED_SAFE or RECONCILED(not_executed) operation.
   * `redispatches` is how many more sends may follow a "not executed" finding in this call.
   */
  async function dispatchOnce(
    record: OperationRecord,
    work: Work,
    redispatches: number,
  ): Promise<InternalResult> {
    // A send after an ambiguous one is a re-send: only inside the recorded key lifetime.
    const isResend = followsAmbiguousSend(record);
    if (isResend) {
      // Only a key RetrySafe controls makes a second send safe: without it the provider cannot
      // recognise the second send as the first, so a wrong check becomes a second action.
      const refusal =
        work.policy === "reuse_key"
          ? resendRefusal(record)
          : "the provider does not honour a key RetrySafe controls for this tool, so RetrySafe never sends it again automatically";
      if (refusal !== null) {
        return record.state === "RECONCILED" && record.outcome === "not_executed"
          ? notExecutedUnverifiedResult(work.operationId, refusal)
          : resendRefusedResult(work.operationId, refusal);
      }
    }
    // The first send that could reach the provider records the key lifetime, once.
    const makesFirstSend = record.firstSentAt === null;
    // Read before the write, so the elapsed time since the first send is never understated.
    const monoAtSend = monotonic();
    const at = now();
    let dispatched: OperationRecord;
    try {
      const keyLifetimeEnd =
        makesFirstSend && work.keyTtlMs !== undefined
          ? new Date(parseInstant(at, "dispatch time") + work.keyTtlMs).toISOString()
          : null;
      dispatched = rawStep(record, "DISPATCHED", "dispatch", {
        at,
        ...(makesFirstSend ? { firstSend: { keyLifetimeEnd } } : {}),
      });
      if (makesFirstSend) rememberFirstSend(work.operationId, at, monoAtSend);
    } catch (error) {
      if (error instanceof RetrySafeError && error.code === "retrysafe.illegal_transition") {
        // Someone else moved the operation first. Report what is true now.
        const current = ledger.get(record.operationId);
        if (current && isConfirmedLike(current)) return alreadyDone(current);
        throw inProgress(current ?? record);
      }
      throw error;
    }

    const outcome = await send(
      work.dispatch,
      dispatchContext(work.operationId, dispatched.attempt),
    );
    switch (outcome.kind) {
      case "success": {
        const confirmed = step(dispatched, "CONFIRMED", "success", { receipt: outcome.receipt });
        localFirstSends.delete(work.operationId);
        return {
          status: "confirmed",
          operationId: work.operationId,
          result: outcome.result,
          receipt: confirmed.receipt ?? outcome.receipt,
          deduplicated: false,
        };
      }
      case "not_sent":
        // Nothing left: if this attempt recorded the first send, undo it, so the next real send
        // starts the key lifetime.
        step(
          dispatched,
          "FAILED_SAFE",
          `not_sent: ${outcome.error}`,
          makesFirstSend ? { clearFirstSend: true } : {},
        );
        if (makesFirstSend) localFirstSends.delete(work.operationId);
        // This request never left, but an earlier ambiguous one may have reached the provider.
        if (isResend) return resendFailedResult(work.operationId, outcome.error);
        return {
          status: "failed_safe",
          operationId: work.operationId,
          error: outcome.error,
          cause: "not_sent",
        };
      case "rejected":
        step(dispatched, "FAILED_SAFE", `rejected: ${outcome.error}`);
        // A rejection of this request does not disprove an earlier ambiguous one.
        if (isResend) return resendFailedResult(work.operationId, outcome.error);
        return {
          status: "failed_safe",
          operationId: work.operationId,
          error: outcome.error,
          cause: "rejected",
        };
      case "key_mismatch":
        step(dispatched, "FAILED_SAFE", `key_mismatch: ${outcome.error}`);
        throw conflict(work.operationId, outcome.error);
      case "key_in_progress":
      case "ambiguous": {
        const uncertain = step(dispatched, "UNCERTAIN", `${outcome.kind}: ${outcome.error}`);
        return afterUncertain(uncertain, work, redispatches, false);
      }
    }
  }

  /**
   * What to tell the caller after a check that could not tell. "inconclusive" promises that asking
   * again will check again, so it is said only when a check can still run: a strategy other than
   * the replay is available (it can ask at any time before the checking deadline), or a replay
   * is still allowed now and the replay strategy's default safety margin has not been reached.
   * Otherwise only a person can settle it. A clock that moved backward counts as "cannot check":
   * a wrong "a person must check" is safe, a false "RetrySafe will check again" is not.
   */
  function inconclusiveKind(
    record: OperationRecord,
    work: Work,
  ): "inconclusive" | "no_automatic_check" {
    if (work.strategies.some((s) => s.name !== "replay_same_key")) return "inconclusive";
    if (!work.strategies.some((s) => s.name === "replay_same_key") || work.policy !== "reuse_key") {
      return "no_automatic_check";
    }
    if (resendRefusal(record) !== null) return "no_automatic_check";
    const end = record.keyLifetimeEnd;
    if (end === null) return "no_automatic_check";
    const replayStopsAt = parseInstant(end, "keyLifetimeEnd") - DEFAULT_REPLAY_SAFETY_MARGIN_MS;
    return clock().getTime() < replayStopsAt ? "inconclusive" : "no_automatic_check";
  }

  /**
   * Handle an UNCERTAIN operation: reconcile if allowed, otherwise stay blocked.
   * `predates` is true when the effect (if any) was created before this call started.
   */
  async function afterUncertain(
    record: OperationRecord,
    work: Work,
    redispatches: number,
    predates: boolean,
  ): Promise<InternalResult> {
    const strategies = work.strategies;
    if (!work.mayReconcile) return uncertainResult(work.operationId, "blocked");
    if (strategies.length === 0) {
      // Nothing to ask. Once the checking deadline has passed the question is never answered.
      if (!deadlinePassed(record.checkDeadline, clock))
        return uncertainResult(work.operationId, "blocked");
      step(record, "RECONCILED", "unresolved: no strategy and the checking deadline passed", {
        outcome: "unresolved",
      });
      return uncertainResult(work.operationId, "unresolved");
    }

    const reconciling = step(record, "RECONCILING", "reconciliation started");
    let resent = false;
    // The only way anything is sent during a check, and only the replay strategy receives it.
    const resend = async (): Promise<ResendOutcome> => {
      if (resent) return { kind: "refused", reason: "only one re-send per check" };
      if (work.policy !== "reuse_key") {
        return { kind: "refused", reason: "the provider key is not one RetrySafe controls" };
      }
      const current = ledger.get(work.operationId);
      if (
        current === null ||
        current.state !== "RECONCILING" ||
        current.attempt !== reconciling.attempt
      ) {
        return { kind: "refused", reason: "the operation changed during the check" };
      }
      const refusal = resendRefusal(current);
      if (refusal !== null) return { kind: "refused", reason: refusal };
      resent = true;
      const started = ledger.beginResend(work.operationId, current.attempt, now());
      const outcome = await send(work.dispatch, dispatchContext(work.operationId, started.attempt));
      try {
        ledger.endResend(work.operationId, started.attempt, now(), `replay ${outcome.kind}`);
      } catch {
        // The re-send already happened; recovery closes the row if this write fails.
      }
      return outcome;
    };
    let run: ReconciliationRun;
    try {
      run = await runReconciliation(
        strategies,
        { record: reconciling, args: work.args, clock, resend },
        reconciling.checkDeadline,
      );
    } catch (error) {
      // Defensive: runReconciliation absorbs strategy errors, so this is an internal fault.
      // Leave the operation blocked rather than guessing.
      step(
        latestReconciling(reconciling),
        "UNCERTAIN",
        `reconciliation failed: ${errorMessage(error)}`,
      );
      return uncertainResult(work.operationId, inconclusiveKind(reconciling, work));
    }
    // A re-send moved the attempt number on; continue from what the ledger holds now.
    const current = latestReconciling(reconciling);

    switch (run.outcome) {
      case "confirmed": {
        const done = step(current, "RECONCILED", `confirmed by ${run.strategy}`, {
          outcome: "confirmed",
          receipt: run.receipt,
        });
        return {
          status: "confirmed",
          operationId: work.operationId,
          result: run.result,
          receipt: done.receipt ?? run.receipt,
          deduplicated: predates,
        };
      }
      case "not_executed": {
        const done = step(current, "RECONCILED", `not executed, per ${run.strategy}`, {
          outcome: "not_executed",
        });
        // The check may be wrong. Unless RetrySafe itself sends again under the key-lifetime
        // rule, where the provider absorbs a wrong finding, the caller hears "uncertain" and
        // identical no-ID calls stay matched to this operation (see Ledger.findOpen).
        if (!work.mayRedispatch || redispatches <= 0) {
          return notExecutedUnverifiedResult(
            work.operationId,
            `the check by ${run.strategy} is not proof on its own, and RetrySafe sends again by itself only once per call and only for tools it may retry`,
          );
        }
        // The one extra send is a re-send: dispatchOnce applies the key-lifetime rule.
        return dispatchOnce(done, work, redispatches - 1);
      }
      case "inconclusive": {
        const back = step(current, "UNCERTAIN", `inconclusive: ${run.reasons.join("; ")}`);
        return uncertainResult(work.operationId, inconclusiveKind(back, work));
      }
      case "unresolved": {
        step(current, "RECONCILED", `unresolved: ${run.reasons.join("; ")}`, {
          outcome: "unresolved",
        });
        return uncertainResult(work.operationId, "unresolved");
      }
    }
  }

  /** True while the operation's "reply not delivered" flag still counts. */
  function flagCounts(record: OperationRecord): boolean {
    if (!record.replyUndelivered || record.replyUndeliveredUntil === null) return false;
    return Date.parse(record.replyUndeliveredUntil) > clock().getTime();
  }

  /**
   * The answer for an operation that is already confirmed. If its first reply never reached the
   * caller, this is that caller's re-issue: hand back the stored result. The flag stays set
   * until the runtime reports, through `markReplyDelivered`, that this answer was written, so a
   * second re-issue at the same time, or after a crash before the write, gets the same stored
   * answer. Never a second send. If this reply is lost too, `execute` flags it again.
   */
  function alreadyDone(record: OperationRecord): GuardResult {
    if (!flagCounts(record)) return confirmedFromRecord(record);
    const stored = ledger.undeliveredResult(record.operationId);
    let result: unknown;
    if (stored !== null) {
      try {
        result = JSON.parse(stored);
      } catch {
        result = undefined;
      }
    }
    return {
      status: "confirmed",
      operationId: record.operationId,
      ...(result === undefined ? {} : { result }),
      receipt: record.receipt,
      deduplicated: true,
    };
  }

  /**
   * The operation as the ledger holds it now, which must still be RECONCILING; a re-send may have
   * moved its attempt number. Anything else means another process moved it.
   */
  function latestReconciling(fallback: OperationRecord): OperationRecord {
    const current = ledger.get(fallback.operationId);
    if (current === null) return fallback;
    if (current.state !== "RECONCILING") throw inProgress(current);
    return current;
  }

  /** Stores a caller's checking deadline unless the operation is finished or in flight. */
  function applyCheckDeadline(
    record: OperationRecord,
    deadline: string | undefined,
  ): OperationRecord {
    if (deadline === undefined || deadline === record.checkDeadline) return record;
    if (record.state !== "UNCERTAIN" && record.state !== "FAILED_SAFE") {
      if (record.state !== "RECONCILED" || record.outcome !== "not_executed") return record;
    }
    return ledger.setCheckDeadline(record.operationId, deadline);
  }

  function checkSameOperation(record: OperationRecord, toolName: string, hash: string): void {
    // The tool is checked first: an ID reused on another tool is reported as that, whatever the
    // arguments are, so the refusal's words fit what happened.
    if (record.serverId !== serverId || record.toolName !== toolName) {
      throw conflict(
        record.operationId,
        `Operation ${record.operationId} already exists for ${record.serverId}/${record.toolName}`,
      );
    }
    if (record.argumentHash !== hash) {
      throw conflict(
        record.operationId,
        `Operation ${record.operationId} already exists with different arguments`,
      );
    }
  }

  /** Only a confirmed operation is flagged: an unknown one already blocks identical calls. */
  function markUndelivered(operationId: string, result: unknown): void {
    const record = ledger.get(operationId);
    if (record === null || !isConfirmedLike(record)) return;
    ledger.markReplyUndelivered(operationId, resultJson(result), now());
  }

  async function executeMutating(req: GuardRequest): Promise<GuardResult> {
    // Did this call hand the request to its dispatcher? Then the refusal cannot say "nothing
    // was sent". The wrapper is the only place that knows, so it sits on the dispatcher itself.
    let sentNow = false;
    const result = finish(
      await executeMutatingCall({
        ...req,
        dispatch: (ctx) => {
          sentNow = true;
          return req.dispatch(ctx);
        },
      }),
      sentNow,
    );
    // No await between the ledger write that ended the call and this check, so no other
    // request in this process can find the operation confirmed but not yet flagged.
    if (result.status === "confirmed" && req.replySignal?.aborted === true) {
      markUndelivered(result.operationId, result.result);
    }
    return result;
  }

  async function executeMutatingCall(req: GuardRequest): Promise<InternalResult> {
    const hash = argumentHash(req.args);

    // EG-034: after a broken stream the client sends the request again as a new
    // request (many clients do; the specification does not require it). With no operation ID, an identical call to an operation whose outcome is not
    // known for sure is that re-issue, not a new intent: open, reconciled as unresolved,
    // reconciled as not executed (a read-only check can be wrong), or failed safely after an
    // ambiguous send. So is an identical call after a success whose reply provably never
    // reached the client, while that flag counts: it gets the original result, marked as a
    // repeat, and nothing is sent. Other proven outcomes never match, so a deliberate repeat
    // after a delivered success or a clean safe failure gets its own operation (EG-003,
    // EG-040). A deliberate repeat while unknown needs a new ID. Accepted limits: a client that
    // loses a reply without any sign RetrySafe can see in time (no hang-up, no cancel, no failed
    // write before the reply was fully written) and re-issues it is a new intent; so is a
    // re-issue after the flag's life has ended.
    let operationId = req.operationId;
    if (operationId === undefined) {
      // "" sorts before every ISO timestamp, so an unlimited window matches any age.
      const since = Number.isFinite(reissueWindowMs)
        ? new Date(clock().getTime() - reissueWindowMs).toISOString()
        : "";
      operationId =
        ledger.findOpen(serverId, req.toolName, hash, since, now())?.operationId ??
        newOperationId();
    }

    // An ID that exists for another tool is refused as that, before the ledger compares the
    // arguments. Throws idempotency_key_conflict if it exists with different arguments (EG-002).
    const existing = ledger.get(operationId);
    if (existing !== null) checkSameOperation(existing, req.toolName, hash);
    const planned = ledger.plan({
      operationId,
      serverId,
      toolName: req.toolName,
      argumentHash: hash,
      classification: req.classification,
      checkDeadline: req.reconcileDeadline ?? null,
      at: now(),
    });
    checkSameOperation(planned.record, req.toolName, hash);
    const record = planned.created
      ? planned.record
      : applyCheckDeadline(planned.record, req.reconcileDeadline);

    // An operation that already exists keeps the policy it was created under.
    const policy = record.classification.policy;
    const mayAct = policy === "reuse_key" || policy === "reconcile_first";
    const strategies = usableStrategies(req.strategies ?? [], policy);
    const work: Work = {
      operationId,
      args: req.args,
      dispatch: req.dispatch,
      strategies,
      keyTtlMs: req.keyTtlMs,
      policy,
      mayReconcile: mayAct,
      mayRedispatch: mayAct,
    };

    switch (record.state) {
      case "CONFIRMED":
        return alreadyDone(record);
      case "COMPENSATED":
        return confirmedFromRecord(record);
      case "RECONCILED":
        if (record.outcome === "confirmed") return alreadyDone(record);
        if (record.outcome === "unresolved") return uncertainResult(operationId, "unresolved");
        return dispatchOnce(record, work, 0);
      case "PLANNED":
      case "FAILED_SAFE":
        return dispatchOnce(record, work, 1);
      case "DISPATCHED":
      case "RECONCILING":
        throw inProgress(record);
      case "UNCERTAIN":
        return afterUncertain(record, work, 1, true);
    }
  }

  return {
    async execute(req) {
      if (req.operationId !== undefined && req.operationId === "") {
        throw new TypeError("operationId must not be empty");
      }
      if (req.reconcileDeadline !== undefined) {
        parseInstant(req.reconcileDeadline, "reconcileDeadline");
      }
      if (req.keyTtlMs !== undefined) checkKeyTtlMs(req.keyTtlMs, "keyTtlMs");
      if (!req.classification.mutating) return executeRead(req);
      return executeMutating(req);
    },

    markReplyUndelivered(operationId, result) {
      markUndelivered(operationId, result);
    },

    markReplyDelivered(operationId) {
      if (ledger.get(operationId)?.replyUndelivered === true) {
        ledger.markReplyDelivered(operationId);
      }
    },

    async reconcile(operationId, args, strategies, dispatch, manual = {}) {
      if (manual.reconcileDeadline !== undefined) {
        parseInstant(manual.reconcileDeadline, "reconcileDeadline");
      }
      const record = ledger.get(operationId);
      if (!record) {
        throw new RetrySafeError(
          "retrysafe.illegal_transition",
          `Unknown operation ${operationId}`,
          operationId,
        );
      }
      checkSameOperation(record, record.toolName, argumentHash(args));

      switch (record.state) {
        case "CONFIRMED":
        case "COMPENSATED":
          return confirmedFromRecord(record);
        case "RECONCILED":
          if (record.outcome === "confirmed") return confirmedFromRecord(record);
          if (record.outcome === "unresolved") {
            return finish(uncertainResult(operationId, "unresolved"), false);
          }
          if (isTrustedNotExecuted(record)) {
            return {
              status: "failed_safe",
              operationId,
              error: `Nothing to reconcile: operation ${operationId} was resolved by hand as not happened. Retry it with the same operation ID to send it once.`,
              cause: "nothing_to_reconcile",
            };
          }
          return finish(
            notExecutedUnverifiedResult(
              operationId,
              `it was already checked and found not executed, and a retry of operation ${operationId} sends it again only while the provider still recognises its key`,
            ),
            false,
          );
        case "PLANNED":
        case "FAILED_SAFE":
          if (followsAmbiguousSend(record)) {
            return finish(
              resendFailedResult(
                operationId,
                `operation ${operationId} is ${record.state} after a re-send that did not go through`,
              ),
              false,
            );
          }
          return {
            status: "failed_safe",
            operationId,
            error: `Nothing to reconcile: operation ${operationId} is ${record.state}.`,
            cause: "nothing_to_reconcile",
          };
        case "DISPATCHED":
        case "RECONCILING":
          throw inProgress(record);
        case "UNCERTAIN": {
          const policy = record.classification.policy;
          const usable = usableStrategies(strategies, policy);
          // A manual deadline only says how long to keep asking; it never touches the key
          // lifetime, so it can never open a window for a re-send. Once it has passed, no
          // replay is tried.
          // A check may replay the request; then the refusal cannot say nothing was sent.
          let sentNow = false;
          return finish(
            await afterUncertain(
              applyCheckDeadline(record, manual.reconcileDeadline),
              {
                operationId,
                args,
                dispatch: (ctx) => {
                  sentNow = true;
                  return dispatch(ctx);
                },
                strategies: usable,
                keyTtlMs: undefined,
                policy,
                mayReconcile: true,
                // A deliberate manual check never triggers an automatic send on a fail-closed tool.
                mayRedispatch: policy === "reuse_key" || policy === "reconcile_first",
              },
              1,
              true,
            ),
            sentNow,
          );
        }
      }
    },
  };
}
