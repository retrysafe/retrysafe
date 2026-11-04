/**
 * Shared types for RetrySafe core.
 * Every other core module (ledger, classifier, reconciler, guard) builds on these.
 */

/** Where an operation is in its life; see the state machine for the allowed moves. */
export type OperationState =
  | "PLANNED"
  | "DISPATCHED"
  | "CONFIRMED"
  | "FAILED_SAFE"
  | "UNCERTAIN"
  | "RECONCILING"
  | "RECONCILED"
  | "COMPENSATED";

/** Resolution recorded when an operation enters RECONCILED. */
export type ReconciledOutcome = "confirmed" | "not_executed" | "unresolved";

/**
 * What a person recorded when they resolved an operation by hand (`retrysafe ops resolve`). Only
 * the outcomes a person can state: nothing here is sent, and nothing is checked with a provider.
 */
export type ManualResolutionKind = "confirmed" | "not_executed";

/**
 * How a hand resolution was run: "interactive" when both input and output of the command were a
 * terminal (a person at a keyboard, as far as RetrySafe can tell), "script" for anything else (a
 * script, a pipe, an agent). An agent driving a pseudo-terminal can look interactive.
 */
export type ManualResolutionRanBy = "interactive" | "script";

/** A hand resolution as the ledger stores it. */
export interface ManualResolution {
  readonly resolution: ManualResolutionKind;
  /** Why, in the person's words. Required. */
  readonly note: string;
  /** Who resolved it: the local operating system user name. */
  readonly by: string;
  /** When (ISO 8601). */
  readonly at: string;
  /**
   * How the command was run. Kept inside the stored JSON, so it needs no schema change. Records
   * written before it existed have no value here: read that as "not recorded".
   */
  readonly ranBy?: ManualResolutionRanBy;
}

/** The profile's `effect.class`: what kind of change the tool makes. */
export type EffectClass = "read" | "additive" | "reversible" | "irreversible";

/** How far a profile's facts are trusted. */
export type TrustLevel = "VERIFIED" | "DOCUMENTED" | "COMMUNITY" | "UNKNOWN";

/** Where a call carries its idempotency key. */
export type KeyCarrier =
  | "tool_argument"
  | "http_header"
  | "request_param"
  | "signed_nonce"
  | "none";

/** What the runtime may do after an ambiguous failure. */
export type RetryPolicy =
  /** Read-only: bounded retry allowed. */
  | "bounded_retry"
  /** Provider-native idempotency through a carrier we control: retry with the same key. */
  | "reuse_key"
  /** Mutating with a reconciliation path: reconcile before any repeat. */
  | "reconcile_first"
  /** Mutating with no reconciliation path: enter UNCERTAIN and stop. */
  | "fail_closed";

/** The profile's `reconciliation.*.strategy`: how to ask the provider what happened. */
export type ReconciliationStrategyName =
  | "replay_same_key"
  | "list_scan"
  | "lookup_by_token"
  | "chain_nonce";

/** The strategies that only read from the provider. They are never given a way to send. */
export type ReadOnlyStrategyName = Exclude<ReconciliationStrategyName, "replay_same_key">;

/** MCP tool annotations. Untrusted unless the server is trusted. */
export interface ToolAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface Classification {
  readonly mutating: boolean;
  readonly effectClass: EffectClass;
  readonly policy: RetryPolicy;
  readonly carrier: KeyCarrier;
  /** Where the classification came from; profile evidence always beats annotations. */
  readonly source: "profile" | "override" | "trusted_annotation" | "default";
  readonly trustLevel: TrustLevel;
}

/** Provider-side evidence that an effect committed (e.g. Stripe refund id, Resend email id, tx hash). */
export interface Receipt {
  readonly field: string;
  readonly value: string;
  readonly observedAt: string;
}

export interface OperationRecord {
  /** ULID assigned and persisted before dispatch. */
  readonly operationId: string;
  readonly serverId: string;
  readonly toolName: string;
  /** sha256 hex of canonical JSON of the arguments, excluding RetrySafe's own `_meta`. */
  readonly argumentHash: string;
  readonly state: OperationState;
  /** Set only when state is RECONCILED. */
  readonly outcome: ReconciledOutcome | null;
  /** Number of dispatch attempts so far; 0 while PLANNED. */
  readonly attempt: number;
  readonly classification: Classification;
  readonly receipt: Receipt | null;
  /**
   * When RetrySafe stops asking the provider (ISO 8601). Set by the caller's reconcile deadline
   * or a manual reconcile. It never allows a re-send or extends the key lifetime, but a replay is
   * a way of asking, so once it has passed no replay is tried, even inside the key lifetime.
   * Null: never give up asking.
   */
  readonly checkDeadline: string | null;
  /**
   * When the first send that could have reached the provider started (ISO 8601). Set once, at
   * that send. A send proven never to have left (not_sent) does not count. Null: never sent.
   */
  readonly firstSentAt: string | null;
  /**
   * When the provider forgets the idempotency key (ISO 8601): `firstSentAt` plus the key
   * lifetime known at that send. Set once, at the same moment, and never created later, moved
   * or extended. Null: no lifetime was known at the first send, so nothing is ever re-sent.
   */
  readonly keyLifetimeEnd: string | null;
  readonly createdAt: string;
  /** The latest time written for this operation. Never moves backward, even if the clock does. */
  readonly updatedAt: string;
  /**
   * True when the operation ended confirmed but its reply provably never reached the client (it
   * hung up, cancelled, or the reply could not be written). The next identical call with no
   * operation ID is then that client's re-issue and gets the original result back; nothing is
   * sent; the answer says it is a repeat. Cleared only once a runtime has written that answer
   * to the client successfully. Ignored once `replyUndeliveredUntil` has passed.
   */
  readonly replyUndelivered: boolean;
  /**
   * When the "reply not delivered" flag stops counting (ISO 8601): the operation's key lifetime
   * end, but never less than one hour after the flag was last set. Null when the flag is not set.
   * After it, an identical call with no operation ID is a new action.
   */
  readonly replyUndeliveredUntil: string | null;
  /**
   * Set when a person resolved the operation by hand. RECONCILED as confirmed with this set is
   * "confirmed by hand". RECONCILED as not executed with this set is trusted: the person said
   * it did not happen, so a retry with the same operation ID may send. It is cleared when that
   * retry is sent (the transition event keeps the note, the user and the time).
   */
  readonly manualResolution: ManualResolution | null;
}

/** Emitted on every state transition. */
export interface TransitionEvent {
  readonly operationId: string;
  readonly from: OperationState | null;
  readonly to: OperationState;
  readonly outcome: ReconciledOutcome | null;
  readonly attempt: number;
  readonly at: string;
  readonly reason: string;
}

/**
 * How a single dispatch attempt ended, as observed by the caller of the downstream tool.
 * Whoever performs the dispatch (proxy, hardened server, test harness) must map its
 * transport/provider result to exactly one of these.
 */
export type DispatchOutcome =
  /** The downstream returned a result. */
  | { readonly kind: "success"; readonly result: unknown; readonly receipt: Receipt | null }
  /** Nothing left this process; no effect can have happened (EG-010). */
  | { readonly kind: "not_sent"; readonly error: string }
  /** Positive evidence the effect did not commit (e.g. provider 4xx that is never cached). */
  | { readonly kind: "rejected"; readonly error: string; readonly result: unknown }
  /** Provider refused because the same key carried different arguments. */
  | { readonly kind: "key_mismatch"; readonly error: string }
  /** Provider reports another request with the same key is still running. */
  | { readonly kind: "key_in_progress"; readonly error: string }
  /** The request may have reached the provider; outcome unknown (timeout, dropped response). */
  | { readonly kind: "ambiguous"; readonly error: string };

/** Result of one reconciliation strategy run. */
export type ReconciliationResult =
  | { readonly outcome: "confirmed"; readonly receipt: Receipt | null; readonly result: unknown }
  | { readonly outcome: "not_executed" }
  /** This strategy could not decide; try the next one or retry later before the deadline. */
  | { readonly outcome: "inconclusive"; readonly reason: string };

/**
 * Errors RetrySafe itself raises. Codes follow SEP-3182 where one exists.
 * An operation mismatch (same operation ID, different arguments) is reported on
 * the wire as `idempotency_key_conflict`.
 */
export type RetrySafeErrorCode =
  | "idempotency_key_conflict"
  | "idempotency_key_in_progress"
  | "retrysafe.uncertain"
  | "retrysafe.illegal_transition";

export class RetrySafeError extends Error {
  readonly code: RetrySafeErrorCode;
  readonly operationId: string | null;

  constructor(code: RetrySafeErrorCode, message: string, operationId: string | null = null) {
    super(message);
    this.name = "RetrySafeError";
    this.code = code;
    this.operationId = operationId;
  }
}
