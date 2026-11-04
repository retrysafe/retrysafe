/**
 * Operation state machine.
 *
 *   PLANNED -> DISPATCHED -> CONFIRMED
 *                        \-> FAILED_SAFE
 *                        \-> UNCERTAIN -> RECONCILING -> RECONCILED(confirmed | not_executed | unresolved)
 *   Optional: CONFIRMED -> COMPENSATED
 *
 * Additions to the plain diagram above, each needed by an acceptance test or by the retry policy:
 * - PLANNED -> FAILED_SAFE: failure before anything was sent (EG-010).
 * - FAILED_SAFE -> DISPATCHED: retry of the same operation is allowed after a safe failure.
 * - RECONCILING -> UNCERTAIN: a reconciliation pass was inconclusive but the deadline has
 *   not passed; the operation stays blocked and may be reconciled again.
 * - RECONCILED(not_executed) -> DISPATCHED: positive evidence nothing happened, so the
 *   intended action may now be sent (reusing the same key).
 * - RECONCILED(confirmed) -> COMPENSATED: same as CONFIRMED -> COMPENSATED.
 * - UNCERTAIN -> RECONCILED(unresolved): deadline passed with no reconciliation possible.
 *
 * Resolution by hand (`retrysafe ops resolve`; never sends, never asks a provider). A person who
 * has checked says what happened, and the move is recorded as an event with their note. These
 * moves are legal only when the caller says `manual`, and only to confirmed or not executed:
 * - UNCERTAIN -> RECONCILED(confirmed | not_executed)
 * - FAILED_SAFE -> RECONCILED(confirmed | not_executed): a failure after an ambiguous send.
 * - RECONCILED(unresolved | not_executed) -> RECONCILED(confirmed | not_executed): the outcome
 *   was never known for sure; a "not executed" finding by a read-only check can be wrong.
 * Resolved as confirmed, the operation is RECONCILED(confirmed) like any confirmed one. Resolved
 * as not executed it is RECONCILED(not_executed) with a hand resolution on the record, which
 * the guard trusts: a retry with the same operation ID may send. Refusing to resolve an
 * operation that was already resolved by hand is the resolver's job: it can see the record, and
 * this table cannot.
 */
import {
  type OperationState,
  type ReconciledOutcome,
  RetrySafeError,
  type TransitionEvent,
} from "./types.js";

const TRANSITIONS: Readonly<Record<OperationState, readonly OperationState[]>> = {
  PLANNED: ["DISPATCHED", "FAILED_SAFE"],
  DISPATCHED: ["CONFIRMED", "FAILED_SAFE", "UNCERTAIN"],
  CONFIRMED: ["COMPENSATED"],
  FAILED_SAFE: ["DISPATCHED", "RECONCILED"],
  UNCERTAIN: ["RECONCILING", "RECONCILED"],
  RECONCILING: ["RECONCILED", "UNCERTAIN"],
  RECONCILED: ["DISPATCHED", "COMPENSATED", "RECONCILED"],
  COMPENSATED: [],
};

export const ALL_STATES: readonly OperationState[] = Object.keys(TRANSITIONS) as OperationState[];

/** States in which an automatic repeat of the operation is prohibited. */
export const BLOCKING_STATES: ReadonlySet<OperationState> = new Set([
  "DISPATCHED",
  "UNCERTAIN",
  "RECONCILING",
]);

export interface TransitionInput {
  readonly operationId: string;
  readonly from: OperationState;
  /** Outcome currently stored on the operation (only meaningful when `from` is RECONCILED). */
  readonly fromOutcome: ReconciledOutcome | null;
  readonly to: OperationState;
  /** Required when `to` is RECONCILED, forbidden otherwise. */
  readonly outcome?: ReconciledOutcome;
  readonly attempt: number;
  readonly reason: string;
  readonly at?: string;
  /** A person resolving by hand. Default false: only the automatic moves are legal. */
  readonly manual?: boolean;
}

/** Whether `from -> to` is legal, taking the RECONCILED outcome into account. */
export function canTransition(
  from: OperationState,
  fromOutcome: ReconciledOutcome | null,
  to: OperationState,
  outcome?: ReconciledOutcome,
  manual = false,
): boolean {
  if (!TRANSITIONS[from].includes(to)) return false;
  if (manual) {
    // A hand resolution says what happened; it is never "unresolved" and never anything else.
    if (to !== "RECONCILED" || (outcome !== "confirmed" && outcome !== "not_executed")) {
      return false;
    }
    if (from === "UNCERTAIN" || from === "FAILED_SAFE") return true;
    return (
      from === "RECONCILED" && (fromOutcome === "unresolved" || fromOutcome === "not_executed")
    );
  }
  // These two moves exist only for a person resolving by hand.
  if (to === "RECONCILED" && (from === "FAILED_SAFE" || from === "RECONCILED")) return false;
  if (to === "RECONCILED" && outcome === undefined) return false;
  if (to !== "RECONCILED" && outcome !== undefined) return false;
  // UNCERTAIN may skip RECONCILING only to give up: deadline passed, nothing to try.
  if (from === "UNCERTAIN" && to === "RECONCILED" && outcome !== "unresolved") return false;
  if (from === "RECONCILED") {
    if (to === "DISPATCHED") return fromOutcome === "not_executed";
    if (to === "COMPENSATED") return fromOutcome === "confirmed";
  }
  return true;
}

/**
 * Validates a transition and returns the event to persist and emit.
 * Throws `retrysafe.illegal_transition` for anything not in the table above.
 */
export function transition(input: TransitionInput): TransitionEvent {
  const { operationId, from, fromOutcome, to, outcome } = input;
  if (!canTransition(from, fromOutcome, to, outcome, input.manual === true)) {
    const shown = (s: OperationState, o: ReconciledOutcome | null | undefined) =>
      s === "RECONCILED" && o ? `${s}(${o})` : s;
    throw new RetrySafeError(
      "retrysafe.illegal_transition",
      `Illegal transition ${shown(from, fromOutcome)} -> ${shown(to, outcome)}`,
      operationId,
    );
  }
  return {
    operationId,
    from,
    to,
    outcome: outcome ?? null,
    attempt: to === "DISPATCHED" ? input.attempt + 1 : input.attempt,
    at: input.at ?? new Date().toISOString(),
    reason: input.reason,
  };
}
