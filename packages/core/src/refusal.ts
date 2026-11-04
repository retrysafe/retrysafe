/**
 * The words a person sees when an action is blocked because an earlier identical one may have
 * happened, and the exact command that clears it. One text, used by both runtimes and the
 * hardened servers, so the way out is the same everywhere.
 *
 * Plain words on purpose: no state names, no "ledger", no "reconcile". It names the resolve
 * command with the operation ID filled in, says that resolving sends nothing, and gives the
 * new-operation-ID way out. The printed note is a placeholder that resolve refuses. The text says
 * to check with the provider first and that settling without checking is a guess. It does not
 * forbid an agent from running the command: unattended runs are allowed, and the ledger records
 * how each settle was run.
 */
import { resolve } from "node:path";
import { defaultLedgerPath } from "./ledger-location.js";
import {
  MAX_OPERATION_ID_LENGTH,
  type OperationIdRefusal,
  type OperationIdRefusalReason,
} from "./read-operation-id.js";

/** Which record the resolve command must be pointed at. */
export interface LedgerRef {
  readonly serverId: string;
  /** Where this server's record is kept. Compared with the per-user default for the server. */
  readonly ledgerPath: string;
}

/** A word safe to paste into a shell: bare when plain, otherwise in single quotes. */
export function shellWord(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * `--server-id <id>` when the record is that server's default one, otherwise `--ledger <path>`,
 * so the command always reads the record the blocked call was made against.
 */
export function ledgerFlag(ref: LedgerRef): string {
  const path = resolve(ref.ledgerPath);
  let isDefault = false;
  try {
    isDefault = resolve(defaultLedgerPath(ref.serverId)) === path;
  } catch {
    isDefault = false;
  }
  return isDefault ? `--server-id ${shellWord(ref.serverId)}` : `--ledger ${shellWord(path)}`;
}

/**
 * The note placeholder in the printed commands. It is refused as a note (see `isPlaceholderNote`),
 * so the printed command cannot be run as is: a person has to write what they checked.
 */
export const NOTE_PLACEHOLDER = "<describe what you checked with the provider>";

/** The fewest characters a note may have once it is normalised (see `normalizeNote`). */
export const MIN_NOTE_CHARS = 12;

/**
 * A note reduced for comparison: lower case, punctuation removed, runs of spaces made single,
 * surrounding spaces trimmed. "N/A." becomes "na".
 */
export function normalizeNote(note: string): string {
  return note
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Notes that only say nothing was written: the current and earlier printed placeholders and the
 * usual stand-ins. Compared after `normalizeNote`.
 */
const PLACEHOLDER_NOTES: readonly string[] = [
  "what you checked",
  "describe what you checked with the provider",
  "todo",
  "tbd",
  "n/a",
  "na",
  "none",
  "x",
  "test",
].map(normalizeNote);

/**
 * True for a note that only repeats a placeholder: the printed one (with or without its angle
 * brackets), one printed by an earlier version, a stand-in such as "todo" or "n/a", or any text
 * wrapped whole in angle brackets, which is a template nobody filled in. Case, punctuation and
 * surrounding spaces are ignored. An empty note is not a placeholder; it is a missing note.
 */
export function isPlaceholderNote(note: string): boolean {
  if (note.trim() === "") return false;
  if (/^<[^<>]*>$/.test(note.trim())) return true;
  return PLACEHOLDER_NOTES.includes(normalizeNote(note));
}

/**
 * True when the note is too short to say what was checked: fewer than `MIN_NOTE_CHARS`
 * characters after `normalizeNote`. An empty note is a missing note, not a short one.
 */
export function isTooShortNote(note: string): boolean {
  if (note.trim() === "") return false;
  return normalizeNote(note).length < MIN_NOTE_CHARS;
}

/** The exact command to record what a person found, with the operation ID filled in. */
export function resolveCommand(
  operationId: string,
  found: "confirmed" | "not_executed",
  ref: LedgerRef,
): string {
  const flag = found === "confirmed" ? "--confirmed" : "--not-executed";
  return `retrysafe ops resolve ${shellWord(operationId)} ${flag} --note "${NOTE_PLACEHOLDER}" ${ledgerFlag(ref)}`;
}

/** First lines when this very call sent nothing: an earlier identical request is the blocker. */
const LEAD_BLOCKED =
  "RetrySafe did not run this action again. An earlier identical request may already have gone through, and RetrySafe cannot tell whether it did. Running it again could do the same thing twice. Nothing was sent.";

/** First lines when this call sent the request (or may have) and got no clear answer. */
const LEAD_UNCLEAR =
  "This action may or may not have happened. RetrySafe did not get a clear answer from the provider, so it stopped the action from running again. Running it again could do the same thing twice.";

/**
 * What a blocked call is told. The operation ID is the earlier operation that blocks it.
 * `sentNow` is true when the call itself sent the request and got no clear answer; the first
 * lines then say so instead of claiming that nothing was sent. The rest is the same.
 */
export function blockedActionText(operationId: string, ref: LedgerRef, sentNow = false): string {
  return [
    sentNow ? LEAD_UNCLEAR : LEAD_BLOCKED,
    "",
    `To go ahead, first check with the provider whether ${sentNow ? "it" : "the earlier one"} happened (operation ${operationId}). Then record what you found by running one of these:`,
    "",
    `  It happened:       ${resolveCommand(operationId, "confirmed", ref)}`,
    `  It did not happen: ${resolveCommand(operationId, "not_executed", ref)}`,
    "",
    "Check with the provider first, then run one of these, replacing the note with what you found. Settling without checking with the provider is a guess, and a wrong guess can make the action run twice or not at all.",
    "",
    'This only updates RetrySafe\'s record and sends nothing. After "It did not happen", ask again and it runs once. After "It happened", asking again starts a new, separate action.',
    "",
    `Or, only if a person has checked with the provider and ${sentNow ? "it" : "the earlier one"} did not happen, or you want this done a second time as a separate action, send it again with a new operation ID.`,
  ].join("\n");
}

/**
 * Why a refused operation ID is refused, in words an agent can follow literally. Every text
 * here keeps one rule: for the same action, keep the operation ID that was used before and send
 * exactly the earlier details. Dropping the ID, switching to another one or changing the details
 * could make the action run twice, so none of these texts ever suggests it. A new operation ID is
 * named only for a separate action the caller wants done as well.
 */
const NEW_ID_ONLY_FOR_SEPARATE =
  "Use a new operation ID only for a separate action that you want done as well.";

/** What to do about an operation ID that was used with other details. */
export const SAME_ACTION_ADVICE = `If this is the same action as before, send it again with exactly the earlier details and the same operation ID. Do not drop the operation ID or change the details: that could make it run twice. ${NEW_ID_ONLY_FOR_SEPARATE}`;

/** The same ID, sent with other details than the earlier call. */
export function conflictDetailsText(operationId: string): string {
  return `RetrySafe refused this call and sent nothing. Operation ID ${operationId} was already used for a call with different details. ${SAME_ACTION_ADVICE}`;
}

/** The same ID, sent to another tool than the earlier call. */
export function conflictToolText(operationId: string): string {
  return `RetrySafe refused this call and sent nothing. Operation ID ${operationId} was already used for a different tool. If this is the same action as before, send it again to that same tool, with exactly the earlier details and the same operation ID. Do not drop the operation ID or use another one for it: that could make it run twice. ${NEW_ID_ONLY_FOR_SEPARATE}`;
}

/**
 * The words for a guard's `idempotency_key_conflict`, picked from what the guard said went wrong.
 * An unknown message gets the details text, which is safe for every case.
 */
export function conflictRefusalText(
  guardMessage: string,
  operationId: string | null | undefined,
): string {
  const id = operationId ?? "this one";
  return guardMessage.includes("already exists for")
    ? conflictToolText(id)
    : conflictDetailsText(id);
}

/** Another request with the same operation ID is still running. */
export function inProgressText(operationId: string | null | undefined): string {
  const id = operationId === undefined || operationId === null ? "" : ` ${operationId}`;
  return `RetrySafe did not start this call: another request with operation ID${id} is still running. Wait for it to finish, then ask again with the same operation ID and exactly the same details.`;
}

/** The command that lists the earlier operations of a record, with the record named when known. */
export function opsListCommand(ref?: LedgerRef): string {
  return ref === undefined ? "retrysafe ops list" : `retrysafe ops list ${ledgerFlag(ref)}`;
}

/** The first sentences of an operation-ID refusal: what was wrong with the ID. */
const ID_REFUSAL_LEAD: Readonly<Record<OperationIdRefusalReason, string>> = {
  not_text:
    "RetrySafe refused this call. Nothing was sent. An operation ID in it is not text: it is a number, true or false, a list or an object.",
  different_ids:
    "RetrySafe refused this call. Nothing was sent. It carries two different operation IDs, in different places: the tool argument and _meta, or the two _meta keys.",
  bad_format: `RetrySafe refused this call. Nothing was sent. Its operation ID does not fit the format: 1 to ${MAX_OPERATION_ID_LENGTH} visible characters, with no spaces.`,
};

/**
 * For a badly formed ID on a call that may be the first of its action: there is no earlier ID to
 * send, so say what a first call may carry. The earlier-ID advice stays first.
 */
export const FIRST_CALL_ID_ADVICE = `If this is the first time you send this action, send a well-formed operation ID (1 to ${MAX_OPERATION_ID_LENGTH} visible characters, no spaces), or none.`;

/**
 * What every operation-ID refusal says, whatever the reason, in the runtimes and in the hardened
 * servers alike. Followed word for word it cannot make a duplicate: the caller sends the ID that
 * was used before for this action, as text, in every place, with the earlier details. A new ID
 * is named only for a separate action. `opsList` is the command that lists earlier operations.
 */
export function operationIdRefusalText(reason: OperationIdRefusalReason, opsList: string): string {
  return [
    ID_REFUSAL_LEAD[reason],
    "Send the operation ID that was used before for this action, as text, in every place where you give an operation ID, with exactly the earlier details. Do not drop it, switch to another ID or change the details: that could make the action run twice.",
    `If you do not know which ID was used before, check before sending:\n  ${opsList}\n${NEW_ID_ONLY_FOR_SEPARATE}`,
    ...(reason === "bad_format" ? [FIRST_CALL_ID_ADVICE] : []),
  ].join(" ");
}

/**
 * What a hardened server says to a refund sent with no operation ID, whatever the reason. Nothing
 * was sent. The caller may have sent this refund before and dropped its ID on the retry, so the
 * first thing it is told is to send the ID used then, with the same details, and how to find it.
 * Naming a fresh ID is allowed only for a refund never asked for before. `opsList` is the command
 * that lists the earlier operations of the server's own record.
 */
export function refundOperationIdRequiredText(opsList: string): string {
  return `A refund needs an operation_id: a name for this one refund. No refund was made and nothing was sent. If you sent this refund before, send it again with the operation ID you used then, as text, with exactly the same details. If you do not know it, check before sending:\n  ${opsList}\nOnly if this is a refund you have never asked for before, choose a new operation ID and use that same ID on every retry.`;
}

/**
 * The structured part of an operation-ID refusal, the same in the runtimes and the hardened
 * servers. It names no given ID as the operation ID (`operation_id` is null): every value given
 * is listed under `given_ids`, and the text says which one to keep.
 */
export function operationIdRefusalData(refusal: OperationIdRefusal): {
  readonly code: "idempotency_key_conflict";
  readonly reason: OperationIdRefusalReason;
  readonly operation_id: null;
  readonly given_ids: readonly unknown[];
} {
  return {
    code: "idempotency_key_conflict",
    reason: refusal.reason,
    operation_id: null,
    given_ids: [...refusal.givenIds],
  };
}

/**
 * What a caller is told when something failed inside RetrySafe or inside a hardened server while
 * it handled an action. It may have failed after the action went out, so it never says the action
 * did not happen, and its advice keeps the one rule: the same ID, the same details.
 */
export const INTERNAL_ERROR_TEXT = `RetrySafe hit an internal error while handling this action. It may or may not have happened. Check with the provider before trying again. If you try again, send the operation ID that was used before for this action, as text, with exactly the earlier details. Do not drop it or switch to another ID: that could make the action run twice. ${NEW_ID_ONLY_FOR_SEPARATE}`;

/** The same for a tool that failed in an unexpected way inside a server built with the kit. */
export const TOOL_FAILURE_TEXT = `The tool failed in an unexpected way. If it changes something at the provider, it may have taken effect before the failure. Check with the provider before trying it again. If you try again, send the operation ID that was used before for this action, as text, with exactly the earlier details. Do not drop it or switch to another ID: that could make the action run twice. ${NEW_ID_ONLY_FOR_SEPARATE}`;
