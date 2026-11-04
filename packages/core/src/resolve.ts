/**
 * Resolving an operation by hand (`retrysafe ops resolve`).
 *
 * A person who has checked with the provider says what happened. This module records that as a
 * state-machine move with the person's note, who they are and when. It takes a ledger and
 * nothing else: it has no way to send, and it never asks a provider, so resolving can never
 * cause an action.
 *
 * Which operations can be resolved: the ones whose outcome is not known for sure. That is
 * UNCERTAIN, RECONCILED as unresolved, RECONCILED as not executed when only a read-only check
 * said so, and FAILED_SAFE after an ambiguous send. Anything already known is refused in plain
 * words, as are operations still running or never sent.
 */
import type { Ledger } from "./ledger.js";
import { isPlaceholderNote, isTooShortNote, MIN_NOTE_CHARS } from "./refusal.js";
import { transition } from "./state-machine.js";
import { parseInstant } from "./time.js";
import type {
  ManualResolutionKind,
  ManualResolutionRanBy,
  OperationRecord,
  TransitionEvent,
} from "./types.js";

/**
 * How a hand resolution was run, in words for the person reading the list. A record written
 * before this was kept has no value: it says so rather than guessing.
 */
export function describeRanBy(ranBy: ManualResolutionRanBy | undefined): string {
  switch (ranBy) {
    case "interactive":
      return "settled by a person at a terminal";
    case "script":
      return "settled by a script or agent";
    default:
      return "how it was settled was not recorded";
  }
}

/** The longest note kept, in characters. A note is a sentence, not a log. */
export const MAX_NOTE_CHARS = 2000;

export type ResolveRefusalKind =
  | "missing_note"
  | "placeholder_note"
  | "note_too_short"
  | "note_too_long"
  | "unknown_operation"
  | "already_known"
  | "still_running"
  | "never_sent"
  | "changed";

/** A refusal with a message written for the person who ran the command. */
export class ResolveRefusedError extends Error {
  readonly kind: ResolveRefusalKind;
  readonly operationId: string;

  constructor(kind: ResolveRefusalKind, operationId: string, message: string) {
    super(message);
    this.name = "ResolveRefusedError";
    this.kind = kind;
    this.operationId = operationId;
  }
}

export interface ResolveInput {
  readonly operationId: string;
  readonly resolution: ManualResolutionKind;
  /** Why. Required: it is kept with the record. */
  readonly note: string;
  /** Who resolved it: the local operating system user name. */
  readonly by: string;
  /** When (ISO 8601 with a time zone). Default: now. */
  readonly at?: string;
  /** How the command was run. Default: not recorded (the field is left out). */
  readonly ranBy?: ManualResolutionRanBy;
}

export interface ResolveResult {
  readonly record: OperationRecord;
  readonly event: TransitionEvent;
}

/** True when a person resolved this operation as not executed and the retry is still unsent. */
export function isTrustedNotExecuted(record: OperationRecord): boolean {
  return (
    record.state === "RECONCILED" &&
    record.outcome === "not_executed" &&
    record.manualResolution !== null &&
    record.manualResolution.resolution === "not_executed"
  );
}

const SAFE_FAILURE_REASONS = ["not_sent:", "rejected:", "key_mismatch:"] as const;

/**
 * True when nothing about this operation proves what happened, so a person may say. It mirrors
 * what blocks an identical call with no operation ID (`Ledger.findOpen`).
 */
export function outcomeIsUnknown(record: OperationRecord, ledger: Pick<Ledger, "events">): boolean {
  switch (record.state) {
    case "UNCERTAIN":
      return true;
    case "RECONCILED":
      return (
        record.outcome === "unresolved" ||
        (record.outcome === "not_executed" && !isTrustedNotExecuted(record))
      );
    case "FAILED_SAFE": {
      const events = ledger.events(record.operationId);
      if (events.some((e) => e.to === "UNCERTAIN")) return true;
      const reason = events.findLast((e) => e.to === "FAILED_SAFE")?.reason ?? "";
      return !SAFE_FAILURE_REASONS.some((prefix) => reason.startsWith(prefix));
    }
    default:
      return false;
  }
}

function describeKnown(record: OperationRecord): string {
  const id = record.operationId;
  switch (record.state) {
    case "CONFIRMED":
      return `Operation ${id} already happened, so there is nothing to resolve.`;
    case "COMPENSATED":
      return `Operation ${id} already happened and was then undone, so there is nothing to resolve.`;
    case "RECONCILED": {
      const hand = record.manualResolution;
      if (record.outcome === "confirmed") {
        return hand
          ? `Operation ${id} was already resolved by hand as happened, by ${hand.by} on ${hand.at}. Its note: ${hand.note}`
          : `Operation ${id} already happened (the provider confirmed it), so there is nothing to resolve.`;
      }
      if (hand) {
        return `Operation ${id} was already resolved by hand as not happened, by ${hand.by} on ${hand.at}. Its note: ${hand.note} A retry with the same operation ID sends it once.`;
      }
      return `Operation ${id} is already resolved.`;
    }
    case "FAILED_SAFE":
      return `Operation ${id} did not happen: the request never left, or the provider rejected it. There is nothing to resolve. A retry with the same operation ID can send it.`;
    case "PLANNED":
      return `Operation ${id} was recorded but never sent, so its outcome is not in doubt. There is nothing to resolve.`;
    default:
      return `Operation ${id} is ${record.state}, so there is nothing to resolve.`;
  }
}

function refuseRunning(record: OperationRecord): ResolveRefusedError {
  return new ResolveRefusedError(
    "still_running",
    record.operationId,
    `Operation ${record.operationId} is still running or being checked. Wait for it to finish. If RetrySafe stopped while it ran, start the runtime or server that uses this record once: it marks cut-off actions as uncertain. Then resolve it.`,
  );
}

/**
 * Records, by hand, what happened to an operation whose outcome is not known. Sends nothing.
 * Throws `ResolveRefusedError` for a missing note, an unknown ID, an operation already known or
 * still running, or one that changed while this ran.
 */
export function resolveByHand(ledger: Ledger, input: ResolveInput): ResolveResult {
  const { operationId, resolution } = input;
  const note = input.note.trim();
  if (note === "") {
    throw new ResolveRefusedError(
      "missing_note",
      operationId,
      'A note is required. Say in a few words how you know, for example --note "checked the dashboard, no refund". It is saved with your user name and the time.',
    );
  }
  if (isPlaceholderNote(note)) {
    throw new ResolveRefusedError(
      "placeholder_note",
      operationId,
      `The note is still the placeholder. Replace it with what you checked with the provider, for example --note "checked the dashboard, no refund". It is saved with your user name and the time.`,
    );
  }
  if (isTooShortNote(note)) {
    throw new ResolveRefusedError(
      "note_too_short",
      operationId,
      `The note is too short to say what you checked. Write at least ${MIN_NOTE_CHARS} characters, for example --note "checked the dashboard, no refund". It is saved with your user name and the time.`,
    );
  }
  if (note.length > MAX_NOTE_CHARS) {
    throw new ResolveRefusedError(
      "note_too_long",
      operationId,
      `The note is ${note.length} characters; the most kept is ${MAX_NOTE_CHARS}. Shorten it.`,
    );
  }
  const by = input.by.trim() === "" ? "unknown user" : input.by.trim();
  const at = input.at ?? new Date().toISOString();
  parseInstant(at, "resolution time");

  const record = ledger.get(operationId);
  if (record === null) {
    throw new ResolveRefusedError(
      "unknown_operation",
      operationId,
      `There is no operation ${operationId} in ${ledger.path}. Run retrysafe ops list to see the operation IDs it holds.`,
    );
  }
  if (record.state === "DISPATCHED" || record.state === "RECONCILING") throw refuseRunning(record);
  if (!outcomeIsUnknown(record, ledger)) {
    throw new ResolveRefusedError("already_known", operationId, describeKnown(record));
  }

  const label = resolution === "confirmed" ? "happened" : "did not happen";
  const event = transition({
    operationId,
    from: record.state,
    fromOutcome: record.outcome,
    to: "RECONCILED",
    outcome: resolution,
    attempt: record.attempt,
    reason: `resolved by hand as ${label} by ${by}: ${note}`,
    at,
    manual: true,
  });
  try {
    const updated = ledger.apply(event, {
      manualResolution: {
        resolution,
        note,
        by,
        at,
        ...(input.ranBy === undefined ? {} : { ranBy: input.ranBy }),
      },
    });
    return { record: updated, event };
  } catch (error) {
    // Another process moved the operation between the read and the write.
    const now = ledger.get(operationId);
    if (now !== null && (now.state !== record.state || now.outcome !== record.outcome)) {
      throw new ResolveRefusedError(
        "changed",
        operationId,
        `Operation ${operationId} changed while you were resolving it (it is now ${now.state}). Nothing was changed. Run retrysafe ops list and try again if it is still unknown.`,
      );
    }
    throw error;
  }
}
