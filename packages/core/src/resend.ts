/**
 * The re-send rule. After a send whose outcome was ambiguous, sending the request again with the
 * same key is only safe while the provider still remembers that key; once it has forgotten, the
 * same request is a brand-new action. This applies to every second send after an ambiguous one:
 * a replay during reconciliation, the one extra send after a "not executed" finding, and any
 * later retry of such an operation.
 *
 * A re-send is allowed only when all of these hold:
 * - a key lifetime end was recorded at the first send (none recorded: never);
 * - the clock does not read earlier than the first send, than the ledger's last write for this
 *   operation, or than the newest time written anywhere in the ledger (any of these means it has
 *   moved backward, for example across a restart);
 * - the time since the first send, taken as the larger of the wall-clock and the monotonic
 *   measurement when this process made the first send, leaves the first send plus that time
 *   strictly before the key lifetime end minus the safety margin.
 *
 * Inside one process the monotonic measurement catches a wall clock that was wrong at the first
 * send and stepped later, in either direction. Accepted limit: a clock that is wrong by more
 * than the one-hour margin, in either direction, across a restart. A clock fast at the first
 * send records a key lifetime end that is too late; once it is corrected before a restart, real
 * time passes the high-water mark long before the key expires, so nothing reveals it.
 *
 * A future-dated write (a clock that briefly read far ahead) raises the ledger's high-water mark,
 * and every re-send in that ledger is refused until real time catches up. Kept on purpose: it is
 * the safe direction. `retrysafe ops list` warns when the mark is in the future.
 */
import { checkDurationMs, parseInstant } from "./time.js";
import type { OperationRecord } from "./types.js";

export interface ResendInput {
  readonly record: Pick<OperationRecord, "firstSentAt" | "keyLifetimeEnd" | "updatedAt">;
  /** The wall clock, epoch milliseconds. */
  readonly nowMs: number;
  /** Re-sending stops this long before the key lifetime end. Finite, zero or more. */
  readonly marginMs: number;
  /**
   * Time since the first send measured on a monotonic clock, when this same process made the
   * first send. Catches a wall clock that stepped backward after the first send.
   */
  readonly monotonicElapsedMs?: number;
  /**
   * The newest time written anywhere in the ledger, by any operation (ISO 8601), or null when
   * nothing has been written. A clock that reads earlier than this has moved backward, even if
   * it still reads later than everything written for this one operation.
   */
  readonly ledgerHighWater?: string | null;
}

export type ResendDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string };

function refuse(reason: string): ResendDecision {
  return { allowed: false, reason };
}

export function resendDecision(input: ResendInput): ResendDecision {
  const marginMs = checkDurationMs(input.marginMs, "re-send safety margin");
  const { firstSentAt, keyLifetimeEnd, updatedAt } = input.record;
  if (keyLifetimeEnd === null || firstSentAt === null) {
    return refuse("no provider key lifetime was recorded at the first send");
  }
  const first = parseInstant(firstSentAt, "firstSentAt");
  const end = parseInstant(keyLifetimeEnd, "keyLifetimeEnd");
  const now = input.nowMs;
  if (!Number.isFinite(now)) return refuse("the clock could not be read");
  if (now < first) {
    return refuse("the clock reads earlier than the first send, so it has moved backward");
  }
  if (now < parseInstant(updatedAt, "updatedAt")) {
    return refuse(
      "the clock reads earlier than the last ledger write for this operation, so it has moved backward",
    );
  }
  if (
    input.ledgerHighWater !== undefined &&
    input.ledgerHighWater !== null &&
    now < parseInstant(input.ledgerHighWater, "ledger high-water mark")
  ) {
    return refuse(
      "the clock reads earlier than a time already written in the ledger, so it has moved backward",
    );
  }
  let elapsed = now - first;
  if (input.monotonicElapsedMs !== undefined) {
    const mono = input.monotonicElapsedMs;
    if (!Number.isFinite(mono) || mono < 0) return refuse("the monotonic clock could not be read");
    elapsed = Math.max(elapsed, mono);
  }
  if (first + elapsed >= end - marginMs) {
    return refuse("the provider's key lifetime has ended or is within the safety margin");
  }
  return { allowed: true };
}
