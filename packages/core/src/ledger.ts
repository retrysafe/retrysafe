/**
 * Durable operation ledger on SQLite.
 *
 * Guarantees:
 * - WAL with synchronous=FULL: a committed write is on disk before the call returns, so the
 *   PLANNED row exists durably before anything is dispatched. On macOS plain fsync does not
 *   flush the drive's cache, so fullfsync and checkpoint_fullfsync are also on (no-ops
 *   elsewhere); without them a power loss could lose a row that was reported as written.
 * - Every state change is a compare-and-set inside BEGIN IMMEDIATE. Two handles, threads or
 *   processes racing PLANNED -> DISPATCHED for one operation: exactly one wins.
 * - Every transition is stored as an event in the same transaction as the state change.
 * - `recover()` only ever moves work towards UNCERTAIN, never towards a fresh dispatch.
 * - The first send is recorded once, on the first move to DISPATCHED: its time, and the end of
 *   the provider's key lifetime if one was known then. Neither is ever moved or extended. The
 *   only exception: an attempt proven never to have left (not_sent) may clear the first send it
 *   itself recorded, so the next real send starts the lifetime.
 * - Every request that goes out is an attempt row, including a re-send during reconciliation.
 * - Every date written is an ISO 8601 time with an explicit time zone; anything else throws.
 * - The ledger keeps one high-water mark: the newest time ever written to it, by any operation.
 *   It never moves backward and is stored on disk, so after a restart a clock that reads earlier
 *   than it is known to have moved backward. Accepted limit: one write with a future date (a
 *   clock that briefly read far ahead) raises the mark, and every re-send in this ledger is then
 *   refused until real time catches up. That is the safe direction; `retrysafe ops list` warns
 *   when the mark is in the future.
 * - Each operation carries a durable "reply not delivered" flag: the call ended confirmed but
 *   the client provably never got the answer (it hung up, cancelled, or the write failed). The
 *   next identical call with no operation ID is that client's re-issue and gets the stored
 *   result back, marked as a repeat, instead of a second send (EG-034). The flag has
 *   a bounded life: it lasts until the operation's key lifetime end, but never less than one
 *   hour after it was last set (`UNDELIVERED_FLAG_MIN_LIFE_MS`). After that, an identical no-ID
 *   call is a new action.
 * - A person can resolve an unknown outcome by hand (`retrysafe ops resolve`). That is one more
 *   transition, applied with a `manualResolution` patch: it stores the note, who and when on
 *   the operation and in the transition event, in the same transaction as the state change.
 *   Nothing is sent. A hand "not executed" is trusted until the retry that sends it.
 * - Each server's tool has at most one identity rule (which argument, if any, holds the
 *   operation ID). Once frozen it changes only through `setIdentityRule`, so calls are read the
 *   same way across restarts. The runtime changes a rule only while the tool has no unsettled
 *   operation (`unsettledOperations`): a retry of an unsettled call is always read the way the
 *   call itself was read.
 * - A ledger opened read-only is never written. There is no migration at all: format 7 is the
 *   first release format. A file of any other format is refused and left byte for byte as it
 *   was (see `PreReleaseLedgerError`).
 */
import { existsSync, statSync } from "node:fs";
import Database from "better-sqlite3";
import { shellWord } from "./refusal.js";
import { canTransition } from "./state-machine.js";
import { checkOptionalInstant, parseInstant } from "./time.js";
import {
  type Classification,
  type ManualResolution,
  type OperationRecord,
  type OperationState,
  type Receipt,
  type ReconciledOutcome,
  RetrySafeError,
  type TransitionEvent,
} from "./types.js";

/**
 * The ledger file format. 8 is the first release format. Formats 1 to 7 were written by
 * pre-release development builds (format 7 by the last of them); they are refused,
 * never upgraded (`PreReleaseLedgerError`). There is no schema change between 7 and 8: the number
 * only keeps those builds' files out.
 */
export const LEDGER_SCHEMA_VERSION = 8;

/** The most a stored undelivered result may take, in characters of JSON. Larger: not kept. */
export const MAX_UNDELIVERED_RESULT_CHARS = 1_000_000;

/**
 * The shortest life of a "reply not delivered" flag: one hour after it was last set. It lasts
 * longer when the operation's key lifetime ends later.
 */
export const UNDELIVERED_FLAG_MIN_LIFE_MS = 3_600_000;

/** When a flag set at `atMs` stops counting, for an operation with this key lifetime end. */
export function undeliveredFlagUntilMs(atMs: number, keyLifetimeEnd: string | null): number {
  const floor = atMs + UNDELIVERED_FLAG_MIN_LIFE_MS;
  if (keyLifetimeEnd === null) return floor;
  const end = Date.parse(keyLifetimeEnd);
  return Number.isFinite(end) && end > floor ? end : floor;
}

export interface OpenLedgerOptions {
  /**
   * Open without writing anything: no journal or sync settings, no recovery. Every write
   * method throws. A file of another format is refused with a LedgerSchemaError. Default false.
   */
  readonly readOnly?: boolean;
}

/** The ledger file's format does not match what this build reads without changing it. */
export class LedgerSchemaError extends Error {
  readonly found: number;
  readonly expected: number;

  constructor(message: string, found: number, expected: number) {
    super(message);
    this.name = "LedgerSchemaError";
    this.found = found;
    this.expected = expected;
  }
}

/**
 * A ledger written by a pre-release development build (format 1 to 7). It is never read or
 * upgraded, and nothing in the file is changed. The message says what to do.
 */
export class PreReleaseLedgerError extends LedgerSchemaError {
  constructor(message: string, found: number, expected: number) {
    super(message, found, expected);
    this.name = "PreReleaseLedgerError";
  }
}

export interface PlanInput {
  readonly operationId: string;
  readonly serverId: string;
  readonly toolName: string;
  readonly argumentHash: string;
  readonly classification: Classification;
  /** When RetrySafe stops asking (ISO 8601 with a time zone). Default null: never. */
  readonly checkDeadline?: string | null;
  /** Creation time (ISO 8601). Default: now. Injectable so a guard clock stays consistent. */
  readonly at?: string;
}

export interface PlanResult {
  readonly record: OperationRecord;
  /** False when the operation ID already existed with the same argument hash. */
  readonly created: boolean;
}

export interface ApplyPatch {
  readonly receipt?: Receipt;
  /**
   * Only on a move to DISPATCHED while no first send is stored. The first send's time is the
   * event's time; this gives the end of the key lifetime known at that send (null for none).
   */
  readonly firstSend?: { readonly keyLifetimeEnd: string | null };
  /**
   * Only on DISPATCHED -> FAILED_SAFE, for the attempt that recorded the first send: the
   * request provably never left, so the first send (and its key lifetime) is cleared.
   */
  readonly clearFirstSend?: true;
  /**
   * Only on a move to RECONCILED(confirmed | not_executed) made by hand: what the person said.
   * Its presence is what makes the move a hand resolution (see `canTransition`). Its resolution
   * must equal the event's outcome. Stored on the operation; the event's reason should carry it
   * too, so the history shows it.
   */
  readonly manualResolution?: ManualResolution;
}

/** One request that went out (or was about to) for an operation. */
export interface AttemptRecord {
  readonly attempt: number;
  readonly dispatchedAt: string;
  readonly endedAt: string | null;
  readonly endState: string | null;
  readonly endReason: string | null;
}

export type TransitionListener = (event: TransitionEvent) => void;

/**
 * Which argument of a tool's call, if any, holds the operation ID. It decides how a call is read
 * and hashed, so it decides which earlier call a retry is the same as. `none`: no argument is
 * read as the ID, and every argument counts as a detail of the action.
 */
export type IdentityRule =
  | { readonly kind: "none" }
  | { readonly kind: "arg"; readonly name: string };

/**
 * Where a frozen identity rule came from: the first tools/list that showed the tool, a call
 * planned before any listing showed it (always `none`, and provisional: the first listing
 * replaces it once the tool has no unsettled operation), or the operator's own carrier setting.
 */
export type IdentityRuleSource = "listing" | "first_call" | "operator";

/** One tool's identity rule, as frozen in the ledger. */
export interface FrozenIdentityRule {
  readonly serverId: string;
  readonly toolName: string;
  readonly rule: IdentityRule;
  readonly source: IdentityRuleSource;
  /**
   * When this reading was first frozen or last changed (ISO 8601). Setting the same rule again,
   * from another source, keeps it. An operation created before it was read under another rule.
   */
  readonly frozenAt: string;
}

/** The stored text of a rule: `none` or `arg:<name>`. */
export function identityRuleText(rule: IdentityRule): string {
  return rule.kind === "none" ? "none" : `arg:${rule.name}`;
}

/** True when two rules read a call the same way. */
export function sameIdentityRule(a: IdentityRule, b: IdentityRule): boolean {
  return identityRuleText(a) === identityRuleText(b);
}

function parseIdentityRule(text: string): IdentityRule {
  if (text === "none") return { kind: "none" };
  if (text.startsWith("arg:") && text.length > "arg:".length) {
    return { kind: "arg", name: text.slice("arg:".length) };
  }
  throw new Error(`ledger: unreadable identity rule ${JSON.stringify(text)}`);
}

const IDENTITY_RULE_SOURCES: readonly IdentityRuleSource[] = ["listing", "first_call", "operator"];

export interface Ledger {
  readonly path: string;
  /** Insert-or-get. Throws `idempotency_key_conflict` if the ID exists with different arguments. */
  plan(input: PlanInput): PlanResult;
  get(operationId: string): OperationRecord | null;
  /**
   * Compare-and-set transition. The stored state must equal `event.from` and the move must be
   * legal; otherwise throws `retrysafe.illegal_transition` and changes nothing.
   */
  apply(event: TransitionEvent, patch?: ApplyPatch): OperationRecord;
  /**
   * Sets when RetrySafe stops asking. Not a state change, so no event. It never touches the
   * first send or the key lifetime.
   */
  setCheckDeadline(operationId: string, checkDeadline: string | null): OperationRecord;
  /**
   * Records a re-send of the identical request during reconciliation as a new attempt.
   * Compare-and-set: the operation must be RECONCILING at `expectedAttempt`; the attempt number
   * goes up by one, exactly as a move to DISPATCHED would. Returns the updated record.
   */
  beginResend(operationId: string, expectedAttempt: number, at: string): OperationRecord;
  /** Closes the attempt row opened by `beginResend`. */
  endResend(operationId: string, attempt: number, at: string, reason: string): void;
  /** Every attempt row for an operation, oldest first. */
  attempts(operationId: string): AttemptRecord[];
  /**
   * Startup recovery: DISPATCHED and RECONCILING become UNCERTAIN. Returns affected IDs.
   * `at` (ISO 8601) is the time recorded for the change; default: now.
   */
  recover(at?: string): string[];
  listByState(state: OperationState): OperationRecord[];
  /**
   * The newest operation on this server and tool with this argument hash that an identical call
   * with no operation ID belongs to, created at or after `since` (ISO 8601). Used to recognise a
   * protocol re-issue (EG-034). That is every operation whose outcome is not known for
   * sure: PLANNED, DISPATCHED, UNCERTAIN or RECONCILING; RECONCILED as unresolved; RECONCILED as
   * not executed (a read-only check said so, which can be wrong); and FAILED_SAFE after an
   * earlier send of it was ambiguous. It also matches a success whose reply never reached the
   * client: CONFIRMED or RECONCILED as confirmed, flagged as not delivered, while the flag still
   * counts at `now` (ISO 8601; default: the real time now).
   */
  findOpen(
    serverId: string,
    toolName: string,
    argumentHash: string,
    since: string,
    now?: string,
  ): OperationRecord | null;
  events(operationId: string): TransitionEvent[];
  /**
   * The newest time ever written to this ledger by any operation (ISO 8601), or null when
   * nothing has been written. Never moves backward, and survives a restart.
   */
  highWaterMark(): string | null;
  /**
   * Records that the reply for this operation did not reach the client. `resultJson` is the
   * result to hand back on the client's re-issue (JSON text); null keeps any result already
   * stored. `at` (ISO 8601, default now) is when the flag is set: it then counts until the key
   * lifetime end, but at least one hour after `at`. Setting it again restarts that hour. Not a
   * state change, so no event. Throws for an unknown operation.
   */
  markReplyUndelivered(operationId: string, resultJson: string | null, at?: string): void;
  /**
   * Clears the flag and drops the stored result: the client has its answer now. Call it only
   * after that answer was written to the client successfully.
   */
  markReplyDelivered(operationId: string): void;
  /** The result stored for an undelivered reply (JSON text), or null. */
  undeliveredResult(operationId: string): string | null;
  /**
   * The operations of this server's tool that are not settled yet, oldest first. A tool's
   * identity rule may change only while this is empty: a retry of any of these must be read the
   * way the call was first read. Unsettled means: sent and waiting (DISPATCHED, RECONCILING),
   * may have happened (UNCERTAIN, RECONCILED as unresolved, FAILED_SAFE after an ambiguous
   * send), RECONCILED as not executed and not sent again (whether a read-only check said so or a
   * person did), or a success whose reply never reached the client while that flag still counts
   * at `now` (ISO 8601; default the real time now). It is what an identical call can still be
   * matched to (see `findOpen`), except PLANNED: a PLANNED operation was never sent, and the
   * guard moves a live one to DISPATCHED before it waits for anything.
   */
  unsettledOperations(serverId: string, toolName: string, now?: string): OperationRecord[];
  /**
   * The tools of this server that have unsettled operations but no identity rule, with how many
   * each has. Empty for every ledger this build wrote: a rule is frozen before a tool's first
   * operation. Not empty only for a file that an earlier development build upgraded without
   * recording how its calls were read.
   */
  unsettledWithoutRule(serverId: string, now?: string): Array<{ toolName: string; count: number }>;
  /** The identity rule frozen for this server's tool, or null when none is frozen yet. */
  identityRule(serverId: string, toolName: string): FrozenIdentityRule | null;
  /**
   * Freezes a tool's identity rule if none is frozen yet, and returns the rule that is frozen
   * now: the given one, or the one stored earlier, which is never changed by this call.
   * `at` (ISO 8601, default now).
   */
  freezeIdentityRule(
    serverId: string,
    toolName: string,
    rule: IdentityRule,
    source: IdentityRuleSource,
    at?: string,
  ): FrozenIdentityRule;
  /**
   * Sets a tool's identity rule whatever was frozen before: the operator's own carrier setting,
   * or a listing replacing a provisional rule. The caller must first make sure the tool has no
   * unsettled operation (`unsettledOperations`). The same rule again keeps `frozenAt`. Returns
   * the rule stored before, or null.
   */
  setIdentityRule(
    serverId: string,
    toolName: string,
    rule: IdentityRule,
    source: IdentityRuleSource,
    at?: string,
  ): FrozenIdentityRule | null;
  /** True when this handle was opened read-only. */
  readonly readOnly: boolean;
  /** Listeners run after the write is committed. Returns an unsubscribe function. */
  onTransition(listener: TransitionListener): () => void;
  /** The durability settings of the live connection, read back from SQLite. */
  durabilitySettings(): DurabilitySettings;
  close(): void;
}

export interface DurabilitySettings {
  readonly journalMode: string;
  /** SQLite's numeric synchronous level: 2 is FULL. */
  readonly synchronous: number;
  readonly fullfsync: boolean;
  readonly checkpointFullfsync: boolean;
}

/** One row: the newest time written anywhere in the ledger, epoch milliseconds (null: none). */
const CREATE_LEDGER_CLOCK = `
CREATE TABLE IF NOT EXISTS ledger_clock (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  high_water_ms INTEGER
);
INSERT OR IGNORE INTO ledger_clock (id, high_water_ms) VALUES (1, NULL);
`;

/**
 * One row per server and tool: which argument, if any, holds the operation ID (`none` or
 * `arg:<name>`), where that came from, and when it was frozen.
 */
const CREATE_IDENTITY_RULES = `
CREATE TABLE IF NOT EXISTS identity_rules (
  server_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  rule      TEXT NOT NULL,
  source    TEXT NOT NULL,
  frozen_at TEXT NOT NULL,
  PRIMARY KEY (server_id, tool_name)
);
`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS operations (
  operation_id       TEXT PRIMARY KEY NOT NULL,
  server_id          TEXT NOT NULL,
  tool_name          TEXT NOT NULL,
  argument_hash      TEXT NOT NULL,
  state              TEXT NOT NULL,
  outcome            TEXT,
  attempt            INTEGER NOT NULL DEFAULT 0,
  classification     TEXT NOT NULL,
  check_deadline     TEXT,
  first_sent_at      TEXT,
  first_sent_attempt INTEGER,
  key_lifetime_end   TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  reply_undelivered  INTEGER NOT NULL DEFAULT 0,
  undelivered_result TEXT,
  undelivered_until_ms INTEGER,
  manual_resolution  TEXT
);
CREATE INDEX IF NOT EXISTS operations_by_state ON operations (state);

CREATE TABLE IF NOT EXISTS attempts (
  operation_id  TEXT NOT NULL REFERENCES operations (operation_id),
  attempt       INTEGER NOT NULL,
  dispatched_at TEXT NOT NULL,
  ended_at      TEXT,
  end_state     TEXT,
  end_reason    TEXT,
  PRIMARY KEY (operation_id, attempt)
);

CREATE TABLE IF NOT EXISTS receipts (
  operation_id TEXT PRIMARY KEY NOT NULL REFERENCES operations (operation_id),
  field        TEXT NOT NULL,
  value        TEXT NOT NULL,
  observed_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reconciliations (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_id TEXT NOT NULL REFERENCES operations (operation_id),
  started_at   TEXT NOT NULL,
  ended_at     TEXT,
  outcome      TEXT,
  reason       TEXT
);
CREATE INDEX IF NOT EXISTS reconciliations_by_operation ON reconciliations (operation_id);

CREATE TABLE IF NOT EXISTS transitions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_id TEXT NOT NULL REFERENCES operations (operation_id),
  from_state   TEXT,
  to_state     TEXT NOT NULL,
  outcome      TEXT,
  attempt      INTEGER NOT NULL,
  at           TEXT NOT NULL,
  reason       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS transitions_by_operation ON transitions (operation_id, id);
${CREATE_LEDGER_CLOCK}${CREATE_IDENTITY_RULES}`;

interface OperationRow {
  operation_id: string;
  server_id: string;
  tool_name: string;
  argument_hash: string;
  state: OperationState;
  outcome: ReconciledOutcome | null;
  attempt: number;
  classification: string;
  check_deadline: string | null;
  first_sent_at: string | null;
  first_sent_attempt: number | null;
  key_lifetime_end: string | null;
  created_at: string;
  updated_at: string;
  reply_undelivered: number;
  undelivered_until_ms: number | null;
  manual_resolution: string | null;
  receipt_field: string | null;
  receipt_value: string | null;
  receipt_observed_at: string | null;
}

interface AttemptRow {
  attempt: number;
  dispatched_at: string;
  ended_at: string | null;
  end_state: string | null;
  end_reason: string | null;
}

interface TransitionRow {
  operation_id: string;
  from_state: OperationState | null;
  to_state: OperationState;
  outcome: ReconciledOutcome | null;
  attempt: number;
  at: string;
  reason: string;
}

const SELECT_OPERATION = `
SELECT o.operation_id, o.server_id, o.tool_name, o.argument_hash, o.state, o.outcome, o.attempt,
  o.classification, o.check_deadline, o.first_sent_at, o.first_sent_attempt, o.key_lifetime_end,
  o.created_at, o.updated_at, o.reply_undelivered, o.undelivered_until_ms, o.manual_resolution, r.field AS receipt_field, r.value AS receipt_value, r.observed_at AS receipt_observed_at
FROM operations o LEFT JOIN receipts r ON r.operation_id = o.operation_id`;

function toRecord(row: OperationRow): OperationRecord {
  const receipt: Receipt | null =
    row.receipt_field !== null && row.receipt_value !== null && row.receipt_observed_at !== null
      ? { field: row.receipt_field, value: row.receipt_value, observedAt: row.receipt_observed_at }
      : null;
  return {
    operationId: row.operation_id,
    serverId: row.server_id,
    toolName: row.tool_name,
    argumentHash: row.argument_hash,
    state: row.state,
    outcome: row.outcome,
    attempt: row.attempt,
    classification: JSON.parse(row.classification) as Classification,
    receipt,
    checkDeadline: row.check_deadline,
    firstSentAt: row.first_sent_at,
    keyLifetimeEnd: row.key_lifetime_end,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    replyUndelivered: row.reply_undelivered === 1,
    replyUndeliveredUntil:
      row.reply_undelivered === 1 && row.undelivered_until_ms !== null
        ? new Date(row.undelivered_until_ms).toISOString()
        : null,
    manualResolution:
      row.manual_resolution === null
        ? null
        : (JSON.parse(row.manual_resolution) as ManualResolution),
  };
}

function toEvent(row: TransitionRow): TransitionEvent {
  return {
    operationId: row.operation_id,
    from: row.from_state,
    to: row.to_state,
    outcome: row.outcome,
    attempt: row.attempt,
    at: row.at,
    reason: row.reason,
  };
}

/**
 * The later of two instants. `updated_at` is a high-water mark: it never moves backward, so a
 * wall clock that stepped back can be noticed by comparing against it.
 */
function later(stored: string, at: string): string {
  return Date.parse(stored) > parseInstant(at, "transition time") ? stored : at;
}

function illegal(message: string, operationId: string): RetrySafeError {
  return new RetrySafeError("retrysafe.illegal_transition", message, operationId);
}

/**
 * The SQL condition for an unsettled operation `o` (see `Ledger.unsettledOperations`). One `?`
 * parameter: the time now in epoch milliseconds.
 */
function unsettledCondition(): string {
  return `(o.state IN ('DISPATCHED', 'UNCERTAIN', 'RECONCILING')
    OR (o.state = 'RECONCILED' AND o.outcome IN ('unresolved', 'not_executed'))
    OR (o.state = 'FAILED_SAFE' AND EXISTS (
          SELECT 1 FROM transitions t
          WHERE t.operation_id = o.operation_id AND t.to_state = 'UNCERTAIN'))
    OR (o.reply_undelivered = 1 AND o.undelivered_until_ms > ? AND (o.state = 'CONFIRMED' OR (o.state = 'RECONCILED' AND o.outcome = 'confirmed'))))`;
}

/**
 * Why a file written by a pre-release development build is refused. Plain words. The file is
 * not changed, so the person can still keep it.
 */
export function preReleaseRefusedMessage(path: string, found: number): string {
  // A development build that stopped without a clean close leaves unsaved changes in the
  // write-ahead log (-wal) and the shared-memory file (-shm) next to the ledger. They move with
  // it, or the new ledger's start drops those changes and the old file is left without them.
  const moves = [`mv ${shellWord(path)} ${shellWord(`${path}.old`)}`];
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(`${path}${suffix}`)) {
      moves.push(`mv ${shellWord(`${path}${suffix}`)} ${shellWord(`${path}.old${suffix}`)}`);
    }
  }
  const alongside =
    moves.length > 1
      ? " Move its -wal and -shm files along with it, or the old records can be lost."
      : "";
  return [
    `The ledger at ${path} was written by a pre-release development build of RetrySafe (format ${found}). This version cannot read it safely, and it has not been changed.`,
    `Move it aside or delete it, then start again with a new ledger.${alongside} For example: ${moves.join(" && ")}`,
    "RetrySafe then no longer protects the operations in the old file: a retry of one of them can run again.",
  ].join("\n");
}

function schemaMessage(path: string, found: number): string {
  if (found > LEDGER_SCHEMA_VERSION) {
    return `The ledger at ${path} was written by a newer RetrySafe (format ${found}); this version reads format ${LEDGER_SCHEMA_VERSION}. Use the newer RetrySafe.`;
  }
  if (found === 0) return `The file at ${path} is not a RetrySafe ledger.`;
  return preReleaseRefusedMessage(path, found);
}

/** The error for a ledger of a format this version does not read. */
function schemaError(path: string, found: number): LedgerSchemaError {
  const message = schemaMessage(path, found);
  return found > 0 && found < LEDGER_SCHEMA_VERSION
    ? new PreReleaseLedgerError(message, found, LEDGER_SCHEMA_VERSION)
    : new LedgerSchemaError(message, found, LEDGER_SCHEMA_VERSION);
}

/**
 * The format number of an existing ledger file, read through a read-only connection so that
 * nothing can be written to it (a writable connection would set the journal mode and may
 * checkpoint the write-ahead log into the main file when it closes). Null when the file is
 * missing, empty, or cannot be read this way; the normal open then reports what is wrong.
 */
function probeFormat(path: string): number | null {
  if (path === ":memory:" || path === "") return null;
  try {
    if (!existsSync(path) || statSync(path).size === 0) return null;
    const probe = new Database(path, { readonly: true, fileMustExist: true });
    try {
      probe.pragma("busy_timeout = 10000");
      return probe.pragma("user_version", { simple: true }) as number;
    } finally {
      probe.close();
    }
  } catch {
    return null;
  }
}

export function openLedger(path: string, options: OpenLedgerOptions = {}): Ledger {
  const readOnly = options.readOnly === true;
  if (!readOnly) {
    // Before anything that can write to the file (journal mode, sync settings, a schema), so a
    // refused file is left exactly as it is.
    const found = probeFormat(path);
    if (found !== null && found !== 0 && found !== LEDGER_SCHEMA_VERSION) {
      throw schemaError(path, found);
    }
  }
  const db = readOnly
    ? new Database(path, { readonly: true, fileMustExist: true })
    : new Database(path);
  // Wait for other processes' write locks instead of failing with SQLITE_BUSY.
  db.pragma("busy_timeout = 10000");
  if (readOnly) {
    try {
      const found = db.pragma("user_version", { simple: true }) as number;
      if (found !== LEDGER_SCHEMA_VERSION) throw schemaError(path, found);
    } catch (error) {
      db.close();
      throw error;
    }
  } else {
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = FULL");
    // macOS: fsync alone leaves data in the drive's cache. These make SQLite use F_FULLFSYNC.
    db.pragma("fullfsync = ON");
    db.pragma("checkpoint_fullfsync = ON");
    db.pragma("foreign_keys = ON");
  }

  const initSchema = db.transaction(() => {
    const version = db.pragma("user_version", { simple: true }) as number;
    if (version === LEDGER_SCHEMA_VERSION) return;
    // Only an empty file gets a schema. Any other format was refused before the first write
    // above; this stays as the last guard in case the file changed since.
    if (version !== 0) throw schemaError(path, version);
    db.exec(SCHEMA);
    db.pragma(`user_version = ${LEDGER_SCHEMA_VERSION}`);
  });
  if (!readOnly) {
    try {
      initSchema.immediate();
    } catch (error) {
      db.close();
      throw error;
    }
  }

  const selectOne = db.prepare(`${SELECT_OPERATION} WHERE o.operation_id = ?`);
  const selectByState = db.prepare(
    `${SELECT_OPERATION} WHERE o.state = ? ORDER BY o.created_at, o.operation_id`,
  );
  const selectOpen = db.prepare(
    `${SELECT_OPERATION}
     WHERE o.server_id = ? AND o.tool_name = ? AND o.argument_hash = ? AND o.created_at >= ?
       AND (o.state IN ('PLANNED', 'DISPATCHED', 'UNCERTAIN', 'RECONCILING')
            OR (o.state = 'RECONCILED' AND o.outcome IN ('unresolved', 'not_executed'))
            OR (o.state = 'FAILED_SAFE' AND EXISTS (
                  SELECT 1 FROM transitions t
                  WHERE t.operation_id = o.operation_id AND t.to_state = 'UNCERTAIN'))
            OR (o.reply_undelivered = 1 AND o.undelivered_until_ms > ?
                AND (o.state = 'CONFIRMED'
                  OR (o.state = 'RECONCILED' AND o.outcome = 'confirmed'))))
     ORDER BY o.created_at DESC, o.operation_id DESC LIMIT 1`,
  );
  const insertOperation = db.prepare(
    `INSERT INTO operations (operation_id, server_id, tool_name, argument_hash, state, outcome,
       attempt, classification, check_deadline, created_at, updated_at)
     VALUES (@operation_id, @server_id, @tool_name, @argument_hash, 'PLANNED', NULL, 0,
       @classification, @check_deadline, @at, @at)`,
  );
  const insertTransition = db.prepare(
    `INSERT INTO transitions (operation_id, from_state, to_state, outcome, attempt, at, reason)
     VALUES (@operation_id, @from_state, @to_state, @outcome, @attempt, @at, @reason)`,
  );
  const updateOperation = db.prepare(
    `UPDATE operations SET state = @to_state, outcome = @outcome, attempt = @attempt,
       updated_at = @updated_at WHERE operation_id = @operation_id AND state = @from_state`,
  );
  const updateCheckDeadline = db.prepare(
    "UPDATE operations SET check_deadline = ? WHERE operation_id = ?",
  );
  // Set-once: the WHERE clause refuses to overwrite an existing first send.
  const setFirstSend = db.prepare(
    `UPDATE operations SET first_sent_at = ?, first_sent_attempt = ?, key_lifetime_end = ?
     WHERE operation_id = ? AND first_sent_at IS NULL`,
  );
  const clearFirstSendStmt = db.prepare(
    `UPDATE operations SET first_sent_at = NULL, first_sent_attempt = NULL, key_lifetime_end = NULL
     WHERE operation_id = ? AND first_sent_attempt = ?`,
  );
  const bumpAttempt = db.prepare(
    `UPDATE operations SET attempt = attempt + 1, updated_at = ?
     WHERE operation_id = ? AND state = 'RECONCILING' AND attempt = ?`,
  );
  const insertAttempt = db.prepare(
    "INSERT INTO attempts (operation_id, attempt, dispatched_at) VALUES (?, ?, ?)",
  );
  const endOpenAttempts = db.prepare(
    `UPDATE attempts SET ended_at = @at, end_state = @to_state, end_reason = @reason
     WHERE operation_id = @operation_id AND ended_at IS NULL`,
  );
  const endOneAttempt = db.prepare(
    `UPDATE attempts SET ended_at = ?, end_state = 'RECONCILING', end_reason = ?
     WHERE operation_id = ? AND attempt = ? AND ended_at IS NULL`,
  );
  const selectAttempts = db.prepare(
    "SELECT * FROM attempts WHERE operation_id = ? ORDER BY attempt",
  );
  const upsertReceipt = db.prepare(
    `INSERT INTO receipts (operation_id, field, value, observed_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (operation_id) DO UPDATE SET field = excluded.field, value = excluded.value,
       observed_at = excluded.observed_at`,
  );
  const insertReconciliation = db.prepare(
    "INSERT INTO reconciliations (operation_id, started_at) VALUES (?, ?)",
  );
  const openReconciliation = db.prepare(
    `SELECT id FROM reconciliations WHERE operation_id = ? AND ended_at IS NULL
     ORDER BY id DESC LIMIT 1`,
  );
  const closeReconciliation = db.prepare(
    "UPDATE reconciliations SET ended_at = ?, outcome = ?, reason = ? WHERE id = ?",
  );
  const insertClosedReconciliation = db.prepare(
    `INSERT INTO reconciliations (operation_id, started_at, ended_at, outcome, reason)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const selectEvents = db.prepare("SELECT * FROM transitions WHERE operation_id = ? ORDER BY id");
  // Never moves backward: SQLite's two-argument MAX keeps the larger (NULL counts as none).
  const raiseHighWater = db.prepare(
    "UPDATE ledger_clock SET high_water_ms = MAX(COALESCE(high_water_ms, ?), ?) WHERE id = 1",
  );
  const selectHighWater = db.prepare("SELECT high_water_ms FROM ledger_clock WHERE id = 1");
  const setUndelivered = db.prepare(
    `UPDATE operations SET reply_undelivered = 1, undelivered_until_ms = ?,
       undelivered_result = COALESCE(?, undelivered_result) WHERE operation_id = ?`,
  );
  const setDelivered = db.prepare(
    `UPDATE operations SET reply_undelivered = 0, undelivered_result = NULL,
       undelivered_until_ms = NULL WHERE operation_id = ?`,
  );
  const setManualResolution = db.prepare(
    "UPDATE operations SET manual_resolution = ? WHERE operation_id = ?",
  );
  const clearManualResolution = db.prepare(
    "UPDATE operations SET manual_resolution = NULL WHERE operation_id = ?",
  );
  const selectKeyLifetimeEnd = db.prepare(
    "SELECT key_lifetime_end FROM operations WHERE operation_id = ?",
  );
  const selectUndeliveredResult = db.prepare(
    "SELECT undelivered_result FROM operations WHERE operation_id = ? AND reply_undelivered = 1",
  );

  const selectUnsettled = db.prepare(
    `${SELECT_OPERATION}
     WHERE o.server_id = ? AND o.tool_name = ? AND ${unsettledCondition()}
     ORDER BY o.created_at, o.operation_id`,
  );
  const selectUnsettledWithoutRule = db.prepare(
    `SELECT o.tool_name AS tool_name, COUNT(*) AS n FROM operations o
     WHERE o.server_id = ? AND ${unsettledCondition()}
       AND NOT EXISTS (SELECT 1 FROM identity_rules r
                       WHERE r.server_id = o.server_id AND r.tool_name = o.tool_name)
     GROUP BY o.tool_name ORDER BY o.tool_name`,
  );

  const selectIdentityRule = db.prepare(
    "SELECT server_id, tool_name, rule, source, frozen_at FROM identity_rules WHERE server_id = ? AND tool_name = ?",
  );
  const insertIdentityRule = db.prepare(
    `INSERT INTO identity_rules (server_id, tool_name, rule, source, frozen_at)
     VALUES (?, ?, ?, ?, ?) ON CONFLICT (server_id, tool_name) DO NOTHING`,
  );
  const upsertIdentityRule = db.prepare(
    `INSERT INTO identity_rules (server_id, tool_name, rule, source, frozen_at)
     VALUES (?, ?, ?, ?, ?) ON CONFLICT (server_id, tool_name) DO UPDATE SET
       frozen_at = CASE WHEN identity_rules.rule = excluded.rule
                        THEN identity_rules.frozen_at ELSE excluded.frozen_at END,
       rule = excluded.rule, source = excluded.source`,
  );

  function readIdentityRule(serverId: string, toolName: string): FrozenIdentityRule | null {
    const row = selectIdentityRule.get(serverId, toolName) as
      | { server_id: string; tool_name: string; rule: string; source: string; frozen_at: string }
      | undefined;
    if (row === undefined) return null;
    const source = IDENTITY_RULE_SOURCES.find((s) => s === row.source);
    if (source === undefined) {
      throw new Error(`ledger: unreadable identity rule source ${JSON.stringify(row.source)}`);
    }
    return {
      serverId: row.server_id,
      toolName: row.tool_name,
      rule: parseIdentityRule(row.rule),
      source,
      frozenAt: row.frozen_at,
    };
  }

  function checkIdentityRule(rule: IdentityRule, source: IdentityRuleSource): void {
    if (rule.kind === "arg" && rule.name === "") {
      throw new Error("ledger: an identity rule's argument needs a name");
    }
    if (!IDENTITY_RULE_SOURCES.includes(source)) {
      throw new Error(`ledger: unknown identity rule source ${String(source)}`);
    }
  }

  const freezeIdentityTx = db.transaction(
    (
      serverId: string,
      toolName: string,
      rule: IdentityRule,
      source: IdentityRuleSource,
      at: string,
    ): FrozenIdentityRule => {
      insertIdentityRule.run(serverId, toolName, identityRuleText(rule), source, at);
      const stored = readIdentityRule(serverId, toolName);
      if (stored === null) throw new Error("ledger: identity rule missing right after insert");
      return stored;
    },
  );

  const setIdentityTx = db.transaction(
    (
      serverId: string,
      toolName: string,
      rule: IdentityRule,
      source: IdentityRuleSource,
      at: string,
    ): FrozenIdentityRule | null => {
      const before = readIdentityRule(serverId, toolName);
      upsertIdentityRule.run(serverId, toolName, identityRuleText(rule), source, at);
      return before;
    },
  );

  /** Must run inside a write transaction, with a time already checked by parseInstant. */
  function noteWritten(at: string): void {
    const ms = Date.parse(at);
    raiseHighWater.run(ms, ms);
  }
  const selectRecoverable = db.prepare(
    `SELECT operation_id FROM operations WHERE state IN ('DISPATCHED', 'RECONCILING')
     ORDER BY created_at, operation_id`,
  );

  const listeners = new Set<TransitionListener>();

  function emit(events: readonly TransitionEvent[]): void {
    for (const event of events) {
      for (const listener of [...listeners]) {
        try {
          listener(event);
        } catch {
          // A faulty observer must never undo or mask a durable state change.
        }
      }
    }
  }

  function read(operationId: string): OperationRecord | null {
    const row = selectOne.get(operationId) as OperationRow | undefined;
    return row ? toRecord(row) : null;
  }

  /** Must run inside a write transaction. */
  function applyInTransaction(event: TransitionEvent, patch: ApplyPatch | undefined): void {
    parseInstant(event.at, "transition time");
    const row = selectOne.get(event.operationId) as OperationRow | undefined;
    if (!row) throw illegal(`Unknown operation ${event.operationId}`, event.operationId);
    if (event.from === null || row.state !== event.from) {
      throw illegal(
        `Stale transition: operation is ${row.state}, event expected ${event.from ?? "(none)"}`,
        event.operationId,
      );
    }
    const manual = patch?.manualResolution;
    if (
      !canTransition(
        row.state,
        row.outcome,
        event.to,
        event.outcome ?? undefined,
        manual !== undefined,
      )
    ) {
      throw illegal(`Illegal transition ${row.state} -> ${event.to}`, event.operationId);
    }
    if (manual !== undefined) {
      if (manual.resolution !== event.outcome) {
        throw illegal("The hand resolution must match the event's outcome", event.operationId);
      }
      if (manual.note.trim() === "" || manual.by.trim() === "") {
        throw illegal("A hand resolution needs a note and who made it", event.operationId);
      }
      parseInstant(manual.at, "resolution time");
      if (
        manual.ranBy !== undefined &&
        manual.ranBy !== "interactive" &&
        manual.ranBy !== "script"
      ) {
        throw illegal(
          'A hand resolution records how it was run as "interactive" or "script"',
          event.operationId,
        );
      }
      if (
        row.state === "RECONCILED" &&
        row.outcome === "not_executed" &&
        row.manual_resolution !== null
      ) {
        throw illegal(
          "This operation was already resolved by hand as not executed",
          event.operationId,
        );
      }
    }
    const expectedAttempt = event.to === "DISPATCHED" ? row.attempt + 1 : row.attempt;
    if (event.attempt !== expectedAttempt) {
      throw illegal(
        `Stale attempt number: operation is at attempt ${row.attempt}, event says ${event.attempt}`,
        event.operationId,
      );
    }

    const params = {
      operation_id: event.operationId,
      from_state: event.from,
      to_state: event.to,
      outcome: event.outcome,
      attempt: event.attempt,
      at: event.at,
      reason: event.reason,
    };
    if (
      updateOperation.run({ ...params, updated_at: later(row.updated_at, event.at) }).changes !== 1
    ) {
      throw illegal("Operation changed during transition", event.operationId);
    }
    insertTransition.run(params);
    noteWritten(event.at);

    if (event.to === "DISPATCHED") {
      insertAttempt.run(event.operationId, event.attempt, event.at);
      if (row.first_sent_at === null) {
        // The first send that could reach the provider starts now, recorded once.
        const end = patch?.firstSend?.keyLifetimeEnd ?? null;
        if (end !== null && parseInstant(end, "keyLifetimeEnd") < Date.parse(event.at)) {
          throw illegal("The key lifetime cannot end before the first send", event.operationId);
        }
        setFirstSend.run(event.at, event.attempt, end, event.operationId);
      } else if (patch?.firstSend !== undefined) {
        throw illegal(
          "The first send is already recorded; its key lifetime is never moved or extended",
          event.operationId,
        );
      }
    } else {
      if (patch?.firstSend !== undefined) {
        throw illegal("A first send can only be recorded on a dispatch", event.operationId);
      }
      // Ends the dispatch attempt, or a re-send left open by a process that died mid-check.
      endOpenAttempts.run(params);
    }
    if (patch?.clearFirstSend === true) {
      if (
        row.state !== "DISPATCHED" ||
        event.to !== "FAILED_SAFE" ||
        row.first_sent_attempt !== event.attempt ||
        clearFirstSendStmt.run(event.operationId, event.attempt).changes !== 1
      ) {
        throw illegal(
          "Only the attempt that recorded the first send can clear it, on a failure before sending",
          event.operationId,
        );
      }
    }

    if (event.to === "RECONCILING") {
      insertReconciliation.run(event.operationId, event.at);
    } else if (row.state === "RECONCILING") {
      const open = openReconciliation.get(event.operationId) as { id: number } | undefined;
      const outcome = event.outcome ?? "inconclusive";
      if (open) closeReconciliation.run(event.at, outcome, event.reason, open.id);
      else
        insertClosedReconciliation.run(
          event.operationId,
          event.at,
          event.at,
          outcome,
          event.reason,
        );
    } else if (row.state === "UNCERTAIN" && event.to === "RECONCILED") {
      // Gave up without a reconciliation pass (deadline passed).
      insertClosedReconciliation.run(
        event.operationId,
        event.at,
        event.at,
        event.outcome,
        event.reason,
      );
    }

    if (manual !== undefined) {
      setManualResolution.run(JSON.stringify(manual), event.operationId);
    } else if (row.state === "RECONCILED" && event.to === "DISPATCHED") {
      // The retry a hand "not executed" allowed is being sent: the trust is spent. The event
      // that recorded the note stays in the history.
      clearManualResolution.run(event.operationId);
    }

    if (patch?.receipt) {
      upsertReceipt.run(
        event.operationId,
        patch.receipt.field,
        patch.receipt.value,
        patch.receipt.observedAt,
      );
    }
  }

  const planTx = db.transaction(
    (input: PlanInput): { result: PlanResult; event: TransitionEvent | null } => {
      const existing = read(input.operationId);
      if (existing) {
        if (existing.argumentHash !== input.argumentHash) {
          throw new RetrySafeError(
            "idempotency_key_conflict",
            `Operation ${input.operationId} already exists with different arguments`,
            input.operationId,
          );
        }
        return { result: { record: existing, created: false }, event: null };
      }
      const at = input.at ?? new Date().toISOString();
      parseInstant(at, "plan time");
      const checkDeadline = checkOptionalInstant(input.checkDeadline ?? null, "checkDeadline");
      insertOperation.run({
        operation_id: input.operationId,
        server_id: input.serverId,
        tool_name: input.toolName,
        argument_hash: input.argumentHash,
        classification: JSON.stringify(input.classification),
        check_deadline: checkDeadline,
        at,
      });
      noteWritten(at);
      const event: TransitionEvent = {
        operationId: input.operationId,
        from: null,
        to: "PLANNED",
        outcome: null,
        attempt: 0,
        at,
        reason: "planned",
      };
      insertTransition.run({
        operation_id: event.operationId,
        from_state: null,
        to_state: event.to,
        outcome: null,
        attempt: 0,
        at,
        reason: event.reason,
      });
      const record = read(input.operationId);
      if (!record) throw new Error("ledger: row missing right after insert");
      return { result: { record, created: true }, event };
    },
  );

  const applyTx = db.transaction((event: TransitionEvent, patch: ApplyPatch | undefined) => {
    applyInTransaction(event, patch);
    const record = read(event.operationId);
    if (!record) throw new Error("ledger: row missing right after update");
    return record;
  });

  const checkDeadlineTx = db.transaction((operationId: string, deadline: string | null) => {
    if (updateCheckDeadline.run(deadline, operationId).changes !== 1) {
      throw illegal(`Unknown operation ${operationId}`, operationId);
    }
    const record = read(operationId);
    if (!record) throw new Error("ledger: row missing right after update");
    return record;
  });

  const beginResendTx = db.transaction(
    (operationId: string, expectedAttempt: number, at: string): OperationRecord => {
      const before = read(operationId);
      const updatedAt = before === null ? at : later(before.updatedAt, at);
      if (bumpAttempt.run(updatedAt, operationId, expectedAttempt).changes !== 1) {
        const current = read(operationId);
        throw illegal(
          current
            ? `Stale re-send: operation is ${current.state} at attempt ${current.attempt}, expected RECONCILING at attempt ${expectedAttempt}`
            : `Unknown operation ${operationId}`,
          operationId,
        );
      }
      insertAttempt.run(operationId, expectedAttempt + 1, at);
      noteWritten(at);
      const record = read(operationId);
      if (!record) throw new Error("ledger: row missing right after update");
      return record;
    },
  );

  const endResendTx = db.transaction(
    (operationId: string, attempt: number, at: string, reason: string) => {
      endOneAttempt.run(at, reason, operationId, attempt);
      noteWritten(at);
    },
  );

  const recoverTx = db.transaction((at: string): { ids: string[]; events: TransitionEvent[] } => {
    const rows = selectRecoverable.all() as { operation_id: string }[];
    const events: TransitionEvent[] = [];
    for (const { operation_id } of rows) {
      const record = read(operation_id);
      if (!record) continue;
      const event: TransitionEvent = {
        operationId: operation_id,
        from: record.state,
        to: "UNCERTAIN",
        outcome: null,
        attempt: record.attempt,
        at,
        reason: "process restart",
      };
      applyInTransaction(event, undefined);
      events.push(event);
    }
    return { ids: events.map((e) => e.operationId), events };
  });

  const markUndeliveredTx = db.transaction(
    (operationId: string, resultJson: string | null, atMs: number) => {
      const row = selectKeyLifetimeEnd.get(operationId) as
        | { key_lifetime_end: string | null }
        | undefined;
      if (row === undefined) throw illegal(`Unknown operation ${operationId}`, operationId);
      const kept =
        resultJson !== null && resultJson.length <= MAX_UNDELIVERED_RESULT_CHARS
          ? resultJson
          : null;
      const until = undeliveredFlagUntilMs(atMs, row.key_lifetime_end);
      if (setUndelivered.run(until, kept, operationId).changes !== 1) {
        throw illegal(`Unknown operation ${operationId}`, operationId);
      }
    },
  );

  function writable(): void {
    if (readOnly) throw new Error(`The ledger at ${path} was opened read-only`);
  }

  return {
    path,
    readOnly,
    plan(input) {
      writable();
      const { result, event } = planTx.immediate(input);
      if (event) emit([event]);
      return result;
    },
    get: read,
    apply(event, patch) {
      writable();
      const record = applyTx.immediate(event, patch);
      emit([event]);
      return record;
    },
    setCheckDeadline(operationId, checkDeadline) {
      writable();
      checkOptionalInstant(checkDeadline, "checkDeadline");
      return checkDeadlineTx.immediate(operationId, checkDeadline);
    },
    beginResend(operationId, expectedAttempt, at) {
      writable();
      parseInstant(at, "re-send time");
      return beginResendTx.immediate(operationId, expectedAttempt, at);
    },
    endResend(operationId, attempt, at, reason) {
      writable();
      parseInstant(at, "re-send end time");
      endResendTx.immediate(operationId, attempt, at, reason);
    },
    attempts(operationId) {
      return (selectAttempts.all(operationId) as AttemptRow[]).map((row) => ({
        attempt: row.attempt,
        dispatchedAt: row.dispatched_at,
        endedAt: row.ended_at,
        endState: row.end_state,
        endReason: row.end_reason,
      }));
    },
    recover(at) {
      writable();
      const when = at ?? new Date().toISOString();
      parseInstant(when, "recovery time");
      const { ids, events } = recoverTx.immediate(when);
      emit(events);
      return ids;
    },
    listByState(state) {
      return (selectByState.all(state) as OperationRow[]).map(toRecord);
    },
    findOpen(serverId, toolName, argHash, since, now) {
      const nowMs = now === undefined ? Date.now() : parseInstant(now, "find-open time");
      const row = selectOpen.get(serverId, toolName, argHash, since, nowMs) as
        | OperationRow
        | undefined;
      return row ? toRecord(row) : null;
    },
    events(operationId) {
      return (selectEvents.all(operationId) as TransitionRow[]).map(toEvent);
    },
    markReplyUndelivered(operationId, resultJson, at) {
      writable();
      const atMs = at === undefined ? Date.now() : parseInstant(at, "flag time");
      markUndeliveredTx.immediate(operationId, resultJson, atMs);
    },
    markReplyDelivered(operationId) {
      writable();
      setDelivered.run(operationId);
    },
    undeliveredResult(operationId) {
      const row = selectUndeliveredResult.get(operationId) as
        | { undelivered_result: string | null }
        | undefined;
      return row?.undelivered_result ?? null;
    },
    unsettledOperations(serverId, toolName, now) {
      const nowMs = parseInstant(now ?? new Date().toISOString(), "now");
      return (selectUnsettled.all(serverId, toolName, nowMs) as OperationRow[]).map(toRecord);
    },
    unsettledWithoutRule(serverId, now) {
      const nowMs = parseInstant(now ?? new Date().toISOString(), "now");
      return (
        selectUnsettledWithoutRule.all(serverId, nowMs) as { tool_name: string; n: number }[]
      ).map((row) => ({ toolName: row.tool_name, count: row.n }));
    },
    identityRule(serverId, toolName) {
      return readIdentityRule(serverId, toolName);
    },
    freezeIdentityRule(serverId, toolName, rule, source, at) {
      writable();
      checkIdentityRule(rule, source);
      const when = at ?? new Date().toISOString();
      parseInstant(when, "freeze time");
      return freezeIdentityTx.immediate(serverId, toolName, rule, source, when);
    },
    setIdentityRule(serverId, toolName, rule, source, at) {
      writable();
      checkIdentityRule(rule, source);
      const when = at ?? new Date().toISOString();
      parseInstant(when, "freeze time");
      return setIdentityTx.immediate(serverId, toolName, rule, source, when);
    },
    highWaterMark() {
      const row = selectHighWater.get() as { high_water_ms: number | null } | undefined;
      const ms = row?.high_water_ms ?? null;
      return ms === null ? null : new Date(ms).toISOString();
    },
    onTransition(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    durabilitySettings() {
      return {
        journalMode: String(db.pragma("journal_mode", { simple: true })),
        synchronous: Number(db.pragma("synchronous", { simple: true })),
        fullfsync: Number(db.pragma("fullfsync", { simple: true })) === 1,
        checkpointFullfsync: Number(db.pragma("checkpoint_fullfsync", { simple: true })) === 1,
      };
    },
    close() {
      listeners.clear();
      db.close();
    },
  };
}
