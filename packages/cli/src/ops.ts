import { existsSync, readdirSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import {
  defaultLedgerDir,
  defaultLedgerPath,
  describeRanBy,
  isPlaceholderNote,
  isTooShortNote,
  type Ledger,
  LedgerSchemaError,
  type ManualResolutionRanBy,
  MIN_NOTE_CHARS,
  type OperationRecord,
  type OperationState,
  openLedger,
  ResolveRefusedError,
  resolveByHand,
} from "@retrysafe/core";
import { type OpsListArgs, type OpsResolveArgs, UsageError } from "./args.js";

const STATES: readonly OperationState[] = [
  "PLANNED",
  "DISPATCHED",
  "UNCERTAIN",
  "RECONCILING",
  "RECONCILED",
  "CONFIRMED",
  "FAILED_SAFE",
  "COMPENSATED",
];

export function parseState(value: string): OperationState {
  const upper = value.toUpperCase().replaceAll("-", "_");
  const found = STATES.find((s) => s === upper);
  if (found === undefined) {
    throw new UsageError(`Unknown state "${value}". Choose one of: ${STATES.join(", ")}`);
  }
  return found;
}

/** "45s", "12m", "3h", "2d". */
export function formatAge(fromIso: string, now: Date): string {
  const ms = now.getTime() - Date.parse(fromIso);
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function stateLabel(record: OperationRecord): string {
  if (record.state !== "RECONCILED" || record.outcome === null) return record.state;
  return record.manualResolution === null
    ? `RECONCILED(${record.outcome})`
    : `RECONCILED(${record.outcome}, by hand)`;
}

/**
 * What a state means for the person reading the list. The raw state names are not safe to read
 * on their own: a FAILED_SAFE after an ambiguous send, or RECONCILED(not_executed), can still
 * hide an action that happened. "Did not happen" is said only for a true safe failure: the
 * request never left, or the provider rejected it, with no ambiguous send before.
 */
export function plainState(record: OperationRecord, ledger: Pick<Ledger, "events">): string {
  switch (record.state) {
    case "PLANNED":
      return "recorded, not sent yet";
    case "DISPATCHED":
      return "sent, waiting for the reply";
    case "UNCERTAIN":
      return "may have happened, check before retrying";
    case "RECONCILING":
      return "being checked with the provider";
    case "CONFIRMED":
      return record.replyUndelivered
        ? "happened; the reply never reached the caller, so its repeat gets this result"
        : "happened";
    case "COMPENSATED":
      return "happened, then undone";
    case "RECONCILED":
      if (record.manualResolution?.resolution === "confirmed" && record.outcome === "confirmed") {
        return "happened (confirmed by hand)";
      }
      if (
        record.manualResolution?.resolution === "not_executed" &&
        record.outcome === "not_executed"
      ) {
        return "did not happen (resolved by hand); a retry with the same operation ID sends it once";
      }
      if (record.outcome === "confirmed") {
        return record.replyUndelivered
          ? "happened (the provider confirmed it); the reply never reached the caller, so its repeat gets this result"
          : "happened (the provider confirmed it)";
      }
      if (record.outcome === "not_executed") {
        return "provider shows no record, RetrySafe is not sure";
      }
      return "may have happened, no answer in time; decide by hand";
    case "FAILED_SAFE": {
      const events = ledger.events(record.operationId);
      if (events.some((e) => e.to === "UNCERTAIN")) {
        return "may have happened, check before retrying";
      }
      const reason = events.findLast((e) => e.to === "FAILED_SAFE")?.reason ?? "";
      if (reason.startsWith("not_sent:") || reason.startsWith("rejected:")) {
        return "did not happen";
      }
      if (reason.startsWith("key_mismatch:")) {
        return "refused: this operation ID was already used with different details";
      }
      return "may have happened, check before retrying";
    }
  }
}

export interface OpsListResult {
  readonly exitCode: number;
  readonly out: string;
  readonly err: string;
}

function fail(err: string): OpsListResult {
  return { exitCode: 1, out: "", err };
}

/** The ledger to read: --ledger, else the server's default file, else the only one there is. */
function findLedger(
  args: Pick<OpsListArgs, "ledger" | "serverId">,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): { path: string } | OpsListResult {
  if (args.ledger !== undefined) return { path: resolve(cwd, args.ledger) };
  if (args.serverId !== undefined) return { path: defaultLedgerPath(args.serverId, { env }) };
  const dir = defaultLedgerDir({ env });
  let files: string[] = [];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".db"))
      .sort();
  } catch {
    files = [];
  }
  if (files.length === 1 && files[0] !== undefined) return { path: join(dir, files[0]) };
  if (files.length === 0) {
    return fail(`No ledger found in ${dir}. Name one with --ledger <path> or --server-id <id>.\n`);
  }
  return fail(
    `There are ${files.length} ledgers in ${dir}, one per server:\n${files.map((f) => `  ${f}`).join("\n")}\nChoose one with --server-id <id> or --ledger <path>.\n`,
  );
}

/**
 * One line per operation: id, tool, age, then what the state means in plain words, with the raw
 * state in brackets. Oldest first. Opens the ledger read-only: it never changes or upgrades it.
 */
export function opsList(
  args: OpsListArgs,
  cwd: string,
  now: Date,
  env: Readonly<Record<string, string | undefined>> = process.env,
): OpsListResult {
  const found = findLedger(args, cwd, env);
  if (!("path" in found)) return found;
  const { path } = found;
  if (!existsSync(path)) return fail(`No ledger found at ${path}\n`);
  const only = args.state === undefined ? undefined : parseState(args.state);
  let lines: Array<{ record: OperationRecord; plain: string }>;
  let warning = "";
  try {
    const ledger = openLedger(path, { readOnly: true });
    try {
      const records = (only === undefined ? STATES : [only]).flatMap((s) => ledger.listByState(s));
      lines = records.map((record) => ({ record, plain: plainState(record, ledger) }));
      const mark = ledger.highWaterMark();
      if (mark !== null && Date.parse(mark) > now.getTime()) {
        warning =
          `Warning: this ledger holds a time in the future (${mark}), so the clock was ahead when it was written, or is behind now. ` +
          "Until the clock passes that time, RetrySafe will not send any recorded action again on its own; uncertain actions stay uncertain. " +
          "Check the system clock.\n";
      }
    } finally {
      ledger.close();
    }
  } catch (error) {
    if (error instanceof LedgerSchemaError) return fail(`${error.message}\n`);
    return fail(
      `Could not read the ledger at ${path}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
  lines.sort(
    (a, b) =>
      a.record.createdAt.localeCompare(b.record.createdAt) ||
      a.record.operationId.localeCompare(b.record.operationId),
  );
  if (lines.length === 0) {
    return {
      exitCode: 0,
      out: only === undefined ? "No operations.\n" : `No ${only} operations.\n`,
      err: warning,
    };
  }
  const out = lines
    .map(({ record, plain }) => {
      const first = `${record.operationId}  ${printable(record.toolName)}  ${formatAge(record.createdAt, now)}  ${plain} [${stateLabel(record)}]`;
      const hand = record.manualResolution;
      if (hand === null) return first;
      const note = printable(hand.note);
      return `${first}\n    ${capitalise(describeRanBy(hand.ranBy))}. Note: ${note}`;
    })
    .join("\n");
  return { exitCode: 0, out: `${out}\n`, err: warning };
}

/**
 * Text from a record, made safe to print on one line: control characters (a newline, a carriage
 * return, an escape sequence, a backspace), format characters and line separators all become a
 * space, and runs of white space become one. A note typed by a script cannot then start a new
 * line, redraw the line above it, or fake the "Settled by a person at a terminal" line.
 */
export function printable(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * True when both input and output are a terminal, which is the only thing RetrySafe can see of
 * whether a person is at the keyboard. A script, a pipe or a redirect is not interactive. An
 * agent driving a pseudo-terminal can look interactive; that is a known limit (docs/limits.md).
 */
export function isInteractiveTerminal(streams: {
  readonly stdin: object;
  readonly stdout: object;
}): boolean {
  const tty = (stream: object): boolean => (stream as { isTTY?: unknown }).isTTY === true;
  return tty(streams.stdin) && tty(streams.stdout);
}

/** The name of the person at this keyboard: the operating system user name. */
export function localUserName(env: Readonly<Record<string, string | undefined>>): string {
  try {
    const name = userInfo().username;
    if (name !== "") return name;
  } catch {
    // Some containers have no user entry for the current user id.
  }
  return env.USER || env.USERNAME || "unknown user";
}

/**
 * `retrysafe ops resolve`: record, by hand, what happened to an action whose outcome is not
 * known. Sends nothing, asks no provider. Writes to the ledger even while a runtime is using it:
 * every change is a compare-and-set, so a race with a live call is refused, never merged.
 */
export function opsResolve(
  args: OpsResolveArgs,
  cwd: string,
  now: Date,
  env: Readonly<Record<string, string | undefined>> = process.env,
  user: string = localUserName(env),
  ranBy: ManualResolutionRanBy = "script",
): OpsListResult {
  // A missing note, or the placeholder from the printed command, is refused before anything
  // else is looked at.
  if (args.note === undefined || args.note.trim() === "") {
    return fail(
      'A note is required. Say in a few words how you know, for example --note "checked the dashboard, no refund". It is saved with your user name and the time. Nothing was changed.\n',
    );
  }
  if (isPlaceholderNote(args.note)) {
    return fail(
      'The note is still the placeholder from the printed command. First check with the provider. Then replace the note with what you found, for example --note "checked the dashboard, no refund". It is saved with your user name and the time. Nothing was changed.\n',
    );
  }
  if (isTooShortNote(args.note)) {
    return fail(
      `The note is too short to say what you checked. Write at least ${MIN_NOTE_CHARS} characters, for example --note "checked the dashboard, no refund". It is saved with your user name and the time. Nothing was changed.\n`,
    );
  }
  const found = findLedger(args, cwd, env);
  if (!("path" in found)) return found;
  const { path } = found;
  if (!existsSync(path)) return fail(`No ledger found at ${path}\n`);
  try {
    const ledger = openLedger(path);
    try {
      const { record } = resolveByHand(ledger, {
        operationId: args.operationId,
        resolution: args.resolution,
        note: args.note,
        by: user,
        at: now.toISOString(),
        ranBy,
      });
      const done =
        args.resolution === "confirmed"
          ? "recorded as: happened (confirmed by hand). An identical request with no operation ID now runs as a new, separate action."
          : "recorded as: did not happen (resolved by hand). A retry of the same request, or with the same operation ID, now sends it once.";
      return {
        exitCode: 0,
        out: `Operation ${record.operationId} ${done}\nNote: ${record.manualResolution?.note ?? args.note.trim()}\nResolved by ${user} at ${now.toISOString()}; ${describeRanBy(ranBy)}. Nothing was sent to the provider.\n`,
        err: "",
      };
    } finally {
      ledger.close();
    }
  } catch (error) {
    if (error instanceof ResolveRefusedError)
      return fail(`${error.message}\nNothing was changed.\n`);
    if (error instanceof LedgerSchemaError) return fail(`${error.message}\n`);
    return fail(
      `Could not resolve in the ledger at ${path}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}
