/**
 * Pieces the stdio and HTTP proxies share: how a tool call is classified, how the guard request
 * is built, and how a failure inside RetrySafe is reported. Nothing here knows about a transport.
 */
import {
  type Classification,
  checkKeyTtlMs,
  classify,
  conflictRefusalText,
  type DispatchContext,
  type GuardDispatch,
  type GuardRequest,
  type IdentityRule,
  type IdentityRuleSource,
  INTERNAL_ERROR_TEXT,
  identityRuleText,
  inProgressText,
  isAbsentOperationId,
  isTrustedNotExecuted,
  type Ledger,
  type LedgerRef,
  ledgerFlag,
  type OperationIdReading,
  type OperationIdRefusal,
  type OperationRecord,
  operationIdRefusalData,
  operationIdRefusalText,
  opsListCommand,
  type ReconciliationStrategy,
  RetrySafeError,
  readOperationId,
  replayStrategy,
  resolveCommand,
  sameIdentityRule,
  shellWord,
  type ToolAnnotations,
} from "@retrysafe/core";
import { type Profile, parseDuration, toProfileFacts } from "@retrysafe/profiles";
import { idKey, isRecord, type JsonRpcId, type OutputSchemaKnowledge, rpcError } from "./wire.js";

export function toAnnotations(value: unknown): ToolAnnotations | undefined {
  if (!isRecord(value)) return undefined;
  const { readOnlyHint, destructiveHint, idempotentHint, openWorldHint } = value;
  const annotations: ToolAnnotations = {
    ...(typeof readOnlyHint === "boolean" ? { readOnlyHint } : {}),
    ...(typeof destructiveHint === "boolean" ? { destructiveHint } : {}),
    ...(typeof idempotentHint === "boolean" ? { idempotentHint } : {}),
    ...(typeof openWorldHint === "boolean" ? { openWorldHint } : {}),
  };
  return Object.keys(annotations).length === 0 ? undefined : annotations;
}

/** True for a value that counts as "no value" in a carrier argument: absent, null or empty text. */
function isEmptyArgument(value: unknown): boolean {
  return isAbsentOperationId(value);
}

/** `args` without the named argument (a copy), or `args` itself when there is no such name. */
function withoutArgument(
  args: Record<string, unknown>,
  name: string | null,
): Record<string, unknown> {
  if (name === null || !(name in args)) return args;
  const { [name]: _removed, ...rest } = args;
  return rest;
}

/**
 * The operation ID of a call, read by core's one reader (`readOperationId`). With an argument
 * carrier the argument is one of the places an ID can be given; without one only `_meta` is.
 * A refusal (an ID that is not text, two different IDs, or a badly formed ID) is answered with
 * `idRefusalReply` before anything is sent.
 */
export function callOperationId(
  carrierArgument: string | null,
  args: Record<string, unknown>,
  meta: Record<string, unknown>,
): OperationIdReading {
  return readOperationId({
    ...(carrierArgument === null
      ? {}
      : { argument: { name: carrierArgument, value: args[carrierArgument] } }),
    meta,
  });
}

/**
 * Where the ledger lives when no path is given: one file per server id in the per-user state
 * folder (`$XDG_STATE_HOME/retrysafe` or `~/.retrysafe`), whatever folder the runtime was
 * started from. See core's `defaultLedgerPath`.
 */
export { defaultLedgerPath } from "@retrysafe/core";

/**
 * How an MCP server receives the idempotency key, declared by the person running the runtime.
 * A profile describes a provider, not the MCP server in front of it, so this is never guessed.
 * - `meta`: the server reads `_meta.idempotencyKey`, which the runtime already sets on every send.
 * - `arg`: the server takes the key as a tool argument called `name`. If the client's call
 *   already has a non-empty value there, that value is the operation ID and is passed through
 *   unchanged. If it is absent or empty, the runtime sets it to its own operation ID on every
 *   send. A client value that differs from an operation ID in `_meta` is refused. The argument
 *   is the operation ID, not part of what the action is: it is left out (and an empty or null
 *   value counts as absent) when the arguments are hashed, so the same ID in `_meta` or in the
 *   argument is the same operation.
 * - `none`: ignore anything the server declares about its key argument for this tool, and set
 *   no carrier. No argument is read as the operation ID.
 *
 * Every carrier the operator sets also fixes the tool's identity rule (see `IdentityRuleStore`):
 * `arg:<name>` as that argument, `meta` and `none` as no argument. It replaces whatever was
 * frozen before, even across a restart, and a change is reported through `warn`. But a change
 * waits while the tool has an unsettled operation: until then the old rule stays, the tool runs
 * as if it had no carrier setting (nothing of it is sent again on its own), and a warning names
 * the operations and the commands that settle them. It takes effect as soon as they are all
 * settled: at the next call or tools/list of the tool, or the next start.
 *
 * Only `meta` and `arg` allow RetrySafe to send a call again after a lost reply. A carrier that a
 * server declares about itself in tools/list (see `CARRIER_META_KEY`) is never one of these: it
 * is used only to read the agent's operation ID from that argument.
 */
export type McpKeyCarrier =
  | { readonly kind: "meta" }
  | { readonly kind: "arg"; readonly name: string }
  | { readonly kind: "none" };

/** Clocks the guard judges the key lifetime and every re-send against. For tests. */
export interface GuardClockOptions {
  /** Default: the real clock. */
  readonly clock?: () => Date;
  /** Monotonic milliseconds. Default: `performance.now`. */
  readonly monotonic?: () => number;
}

export function guardClockOptions(options: GuardClockOptions): GuardClockOptions {
  return {
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.monotonic === undefined ? {} : { monotonic: options.monotonic }),
  };
}

export interface ToolPolicyOptions {
  /** Effect Profiles by name. */
  readonly profiles?: Readonly<Record<string, Profile>>;
  /** Tool name to the name of a profile in `profiles`. */
  readonly toolProfileMap?: Readonly<Record<string, string>>;
  /**
   * Tool name to how the MCP server receives the key. Without an entry the runtime never
   * replays that tool: a lost reply stays uncertain, whatever the server declares about itself.
   * A tool listed here with `meta` or `arg` must also be in `toolProfileMap`, and its profile
   * must support a key (not `none`, not `signed_nonce`). `{ kind: "none" }` needs no profile: it
   * only makes the runtime ignore the server's own declaration for that tool.
   * Replay needs more: a trusted profile that makes the policy reuse_key, and a key lifetime
   * (`idempotency.ttl`) the profile documents.
   */
  readonly keyCarriers?: Readonly<Record<string, McpKeyCarrier>>;
  /** Believe the server's own tool annotations (e.g. readOnlyHint). Default false. */
  readonly trustServerAnnotations?: boolean;
  /**
   * Where plain notes about the key carriers go: the warning for a meta carrier, the refusal of an
   * argument carrier the tool's input does not list, the one line saying the runtime now reads
   * operation IDs from arguments that tools declared themselves, a later declaration that is
   * ignored because the tool's rule is frozen, an operator setting that changes a frozen rule or
   * has to wait for unsettled operations, and a declaration that waits for the unsettled calls
   * made before the first listing. Default: nowhere.
   */
  readonly warn?: (message: string) => void;
}

/** A frozen identity rule as the policy sees it. */
export interface StoredIdentityRule {
  readonly rule: IdentityRule;
  readonly source: IdentityRuleSource;
}

/**
 * Where each tool's identity rule is frozen: which argument, if any, holds the operation ID. The
 * rule decides how every call of the tool is read and hashed, so it must not change while calls
 * recorded under it may still be retried. The runtime keeps it in the ledger
 * (`ledgerIdentityRules`), so a restart reads calls exactly as before. One store serves every
 * client of a runtime: over HTTP all sessions share one rule per tool.
 *
 * The one rule about changing it: a tool's rule changes only while `unsettled(tool)` is empty.
 */
export interface IdentityRuleStore {
  get(tool: string): StoredIdentityRule | null;
  /** Freezes the rule if none is frozen yet; returns the rule frozen now. */
  freeze(tool: string, rule: IdentityRule, source: IdentityRuleSource): StoredIdentityRule;
  /** Sets the rule whatever was frozen; returns the one before. Check `unsettled` first. */
  set(tool: string, rule: IdentityRule, source: IdentityRuleSource): StoredIdentityRule | null;
  /** The tool's unsettled operations, oldest first (see `Ledger.unsettledOperations`). */
  unsettled(tool: string): readonly OperationRecord[];
  /** The record the printed commands point at; undefined for a store with no ledger. */
  readonly ref?: LedgerRef;
}

/** Identity rules kept in the ledger, for one server id. */
export function ledgerIdentityRules(ledger: Ledger, serverId: string): IdentityRuleStore {
  const view = (
    stored: { rule: IdentityRule; source: IdentityRuleSource } | null,
  ): StoredIdentityRule | null =>
    stored === null ? null : { rule: stored.rule, source: stored.source };
  return {
    get: (tool) => view(ledger.identityRule(serverId, tool)),
    freeze: (tool, rule, source) => {
      const stored = ledger.freezeIdentityRule(serverId, tool, rule, source);
      return { rule: stored.rule, source: stored.source };
    },
    set: (tool, rule, source) => view(ledger.setIdentityRule(serverId, tool, rule, source)),
    unsettled: (tool) => ledger.unsettledOperations(serverId, tool),
    ref: { serverId, ledgerPath: ledger.path },
  };
}

/**
 * Refuses to start on a ledger with unsettled operations whose tool has no identity rule. This
 * build freezes a tool's rule before its first operation, so that happens only in a file that an
 * earlier development build upgraded without recording how those calls were read. Reading a
 * retry of one of them now could read it differently and send it again. Throws an Error whose
 * message says what to do; nothing is changed.
 */
export function checkRulesKnown(ledger: Ledger, serverId: string): void {
  const orphans = ledger.unsettledWithoutRule(serverId);
  if (orphans.length === 0) return;
  const total = orphans.reduce((sum, o) => sum + o.count, 0);
  const ref: LedgerRef = { serverId, ledgerPath: ledger.path };
  const tools = orphans.map((o) => `${printableName(o.toolName)} (${o.count})`).join(", ");
  const ops = total === 1 ? "1 unsettled operation" : `${total} unsettled operations`;
  throw new Error(
    [
      `The ledger at ${ledger.path} was upgraded by an earlier development build of RetrySafe, which did not record how it read ${ops} of this server (tools: ${tools}).`,
      "This build does not start on it: it could read a retry of one of them differently and send it again. Nothing was changed.",
      "There are two ways forward:",
      `  1. Settle them: list them with ${opsListCommand(ref)}, check each one with the provider, and record what you found with retrysafe ops resolve <operation-id> --confirmed (or --not-executed) --note "<what you checked>" ${ledgerFlag(ref)}. Then start again. If ops resolve says there is nothing to resolve for one (it was already resolved by hand as not happened, or its reply never reached the agent), settle it with the build that upgraded the file, or take way 2.`,
      `  2. Move the file aside, for example mv ${shellWord(ledger.path)} ${shellWord(`${ledger.path}.old`)}, and start with a new ledger. RetrySafe then no longer protects those operations: a retry of one of them can run again.`,
    ].join("\n"),
  );
}

/** Identity rules kept in memory only: for a policy that has no ledger (tests). */
export function memoryIdentityRules(): IdentityRuleStore {
  const rules = new Map<string, StoredIdentityRule>();
  return {
    unsettled: () => [],
    get: (tool) => rules.get(tool) ?? null,
    freeze: (tool, rule, source) => {
      const stored = rules.get(tool) ?? { rule, source };
      rules.set(tool, stored);
      return stored;
    },
    set: (tool, rule, source) => {
      const before = rules.get(tool) ?? null;
      rules.set(tool, { rule, source });
      return before;
    },
  };
}

/** The identity rule an operator's carrier setting stands for. */
function operatorRule(carrier: McpKeyCarrier): IdentityRule {
  return carrier.kind === "arg" ? { kind: "arg", name: carrier.name } : { kind: "none" };
}

/** Longest tool name printed in a line, in characters. */
const PRINTED_NAME_MAX = 64;

/**
 * A name a server gave (a tool or argument name), made safe to print in one line of the
 * operator's terminal: control and invisible formatting characters are removed, so a name cannot
 * start a new line or fake a RetrySafe line, and it is cut to 64 characters.
 */
export function printableName(name: string): string {
  const plain = Array.from(name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ""));
  return plain.length > PRINTED_NAME_MAX
    ? `${plain.slice(0, PRINTED_NAME_MAX).join("")}...`
    : plain.join("");
}

/** Plain words for how a rule reads a call. */
function ruleWords(rule: IdentityRule): string {
  return rule.kind === "none"
    ? "no argument is read as the operation ID"
    : `the argument "${printableName(rule.name)}" is read as the operation ID`;
}

/**
 * Where an argument carrier stands against the tool's own input format, from tools/list:
 * - `pending`: no tools/list has shown this tool yet. The key is set as the argument, so a send
 *   made now carries it if the name is right, but nothing is ever sent again for this call.
 * - `verified`: the tool's input lists the argument. Replay is allowed.
 * - `refused`: the tool's input does not list it (a typo, or the wrong server). The tool is
 *   treated as having no carrier: the argument is not set and nothing is sent again. This
 *   never changes back while the runtime runs.
 */
type ArgCarrierStatus = "pending" | "verified" | "refused";

/** The property names a tool's input format lists, or null when it lists none. */
function inputPropertyNames(tool: Record<string, unknown>): string[] | null {
  const schema = tool.inputSchema;
  if (!isRecord(schema) || !isRecord(schema.properties)) return null;
  return Object.keys(schema.properties);
}

/** The start-up warning for a meta carrier. */
export function metaCarrierWarning(tool: string): string {
  return `retrysafe: warning: tool ${printableName(tool)} uses carrier=meta. That suits only a server that reads _meta.idempotencyKey and uses it as the provider's idempotency key. Most MCP servers do not. If this one does not, recovering a lost reply by sending it again can do the action twice. If you are not sure, leave the carrier out (or set carrier=none): a lost reply then stays uncertain and nothing is sent again, even if the server declares an argument of its own.`;
}

/** The refusal of an argument carrier the tool's input does not list. */
export function argCarrierRefusal(tool: string, name: string, listed: readonly string[]): string {
  const takes = listed.length === 0 ? "no arguments" : listed.map(printableName).join(", ");
  const t = printableName(tool);
  const n = printableName(name);
  return `retrysafe: tool ${t}: carrier=arg:${n} refused. The tool's input does not list an argument called "${n}" (it takes: ${takes}). Check the spelling in --profile. Until it is fixed, RetrySafe does not set that argument for ${t} and never sends it again after a lost reply: a lost reply stays uncertain.`;
}

/**
 * The `_meta` key under which a hardened server declares, in tools/list, the argument that
 * carries its operation ID. The value is `arg:<name>`. The server side sets it (see
 * `CARRIER_META_KEY` in @retrysafe/sdk); a test keeps the two in step.
 */
export const CARRIER_META_KEY = "com.retrysafe/carrier";

/** An argument name a declaration may carry: plain characters only, since it is echoed in a line. */
const DECLARED_ARGUMENT_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * The argument name a tool declares for its operation ID in its tools/list `_meta`, or undefined
 * when it declares none or something this runtime does not understand (anything but `arg:<name>`).
 */
export function declaredCarrierArgument(tool: Record<string, unknown>): string | undefined {
  const meta = tool._meta;
  if (!isRecord(meta)) return undefined;
  const value = meta[CARRIER_META_KEY];
  if (typeof value !== "string" || !value.startsWith("arg:")) return undefined;
  const name = value.slice("arg:".length);
  return DECLARED_ARGUMENT_NAME.test(name) ? name : undefined;
}

/**
 * The one line printed when the runtime starts using carriers that tools declared themselves.
 * `used` lists each tool with the argument it declared.
 */
export function declaredCarrierNotice(used: readonly { tool: string; name: string }[]): string {
  const list = used
    .map(({ tool, name }) => `${printableName(tool)} (arg:${printableName(name)})`)
    .join(", ");
  return `retrysafe: reading the agent's operation ID from the argument that the server declares for ${used.length === 1 ? "this tool" : "these tools"}: ${list}. This only reads the ID, and RetrySafe keeps reading it this way from now on, even if a later listing says otherwise. It never lets RetrySafe send a call again: that needs your own --profile <tool>=<file>:carrier=... setting, which also replaces the declaration. To ignore the declaration, use :carrier=none.`;
}

/** The notice for a tool that declared an argument its own input does not list. */
export function declaredCarrierRefusal(tool: string, name: string): string {
  const t = printableName(tool);
  return `retrysafe: tool ${t} declares the operation ID argument "${printableName(name)}" but its input does not list it, so the declaration is ignored for ${t}.`;
}

/**
 * The warning for a declaration that differs from the rule already frozen for the tool. `source`
 * is where the frozen rule came from: a rule an earlier carrier setting of the operator's made is
 * described as that, since the server may never have declared anything.
 */
export function declarationIgnoredWarning(
  tool: string,
  declared: IdentityRule,
  frozen: IdentityRule,
  source: IdentityRuleSource = "listing",
): string {
  const t = printableName(tool);
  const change = `To change it, set --profile ${t}=<file>:carrier=arg:<name> or :carrier=none.`;
  if (source === "operator") {
    const says =
      declared.kind === "none"
        ? "declares no operation ID argument"
        : `declares the operation ID argument "${printableName(declared.name)}"`;
    return `retrysafe: warning: tool ${t}: no carrier is set for this tool now, but an earlier carrier setting of yours fixed how RetrySafe reads its calls (${ruleWords(frozen)}), and RetrySafe keeps that. The server's tool listing ${says}; RetrySafe ignores it, so a retry is always compared with earlier calls the same way. ${change}`;
  }
  const now =
    declared.kind === "none"
      ? "no longer declares an operation ID argument"
      : `now declares the operation ID argument "${printableName(declared.name)}"`;
  return `retrysafe: warning: tool ${t}: the server's tool listing ${now}. RetrySafe ignores that change. It fixed how it reads this tool's calls the first time it needed to (${ruleWords(frozen)}) and keeps it, so a retry is always compared with earlier calls the same way. ${change}`;
}

/** The warning for an operator setting that changes a tool's frozen rule, applied now. */
export function operatorRuleChangeWarning(
  tool: string,
  before: IdentityRule,
  after: IdentityRule,
): string {
  const t = printableName(tool);
  return `retrysafe: warning: tool ${t}: your carrier setting changes how RetrySafe reads this tool's calls. Before: ${ruleWords(before)}. Now: ${ruleWords(after)}. No earlier call of this tool is unsettled, so no blocked retry can be read differently. A retry, with the same operation ID, of a call that already finished may be refused as having different details; nothing is sent then.`;
}

/** The most unsettled operations named one by one in a warning; the rest are counted. */
const NAMED_OPERATIONS_MAX = 3;

/** How one unsettled operation gets settled, with the exact command where there is one. */
function settleStep(record: OperationRecord, ref: LedgerRef | undefined): string {
  const id = shellWord(record.operationId);
  if (record.state === "DISPATCHED" || record.state === "RECONCILING") {
    return `${id} is still running; wait for it to finish`;
  }
  if (isTrustedNotExecuted(record)) {
    return `${id} was resolved by hand as not happened; it is settled when the agent sends that retry, with the same details, which runs it once`;
  }
  const confirmedLike =
    record.state === "CONFIRMED" ||
    (record.state === "RECONCILED" && record.outcome === "confirmed");
  if (confirmedLike && record.replyUndelivered) {
    const until = record.replyUndeliveredUntil ?? "its flag ends";
    return `${id} happened, but its reply never reached the agent; it is settled when the agent asks again with the same details, or by itself at ${until}`;
  }
  if (ref === undefined) {
    return `${id} may have happened; check with the provider, then record what you found with retrysafe ops resolve ${id} --confirmed (or --not-executed) --note "<what you checked>"`;
  }
  return `${id} may have happened; check with the provider, then run ${resolveCommand(record.operationId, "confirmed", ref)} or ${resolveCommand(record.operationId, "not_executed", ref)}, replacing the note with what you found`;
}

/** One line: how many are unsettled, how to see them, and how to settle the first few. */
function settleInstructions(
  unsettled: readonly OperationRecord[],
  ref: LedgerRef | undefined,
): string {
  const named = unsettled.slice(0, NAMED_OPERATIONS_MAX).map((r) => settleStep(r, ref));
  const more = unsettled.length - named.length;
  return `See them with ${opsListCommand(ref)}. To settle them: ${named.join("; ")}${more > 0 ? `; and ${more} more, listed by that command` : ""}.`;
}

function unsettledWords(n: number): string {
  return n === 1 ? "1 earlier call of this tool is" : `${n} earlier calls of this tool are`;
}

/**
 * The warning for an operator setting that would change a tool's frozen rule while the tool has
 * unsettled operations: it is not applied yet.
 */
export function operatorChangeHeldWarning(
  tool: string,
  current: IdentityRule,
  wanted: IdentityRule,
  unsettled: readonly OperationRecord[],
  ref?: LedgerRef,
): string {
  const t = printableName(tool);
  return `retrysafe: warning: tool ${t}: your carrier setting is not applied yet. It would change how RetrySafe reads this tool's calls (now: ${ruleWords(current)}; your setting: ${ruleWords(wanted)}), but ${unsettledWords(unsettled.length)} unsettled, and a retry of one of them must be read the way that call was read, or it could run twice. Until they are settled RetrySafe keeps reading ${t} as before and runs it as if it had no carrier setting: nothing of it is sent again on its own. Your setting takes effect as soon as they are all settled, at the next call or tool listing. ${settleInstructions(unsettled, ref)}`;
}

/** The notice for an operator setting that waited for unsettled operations and is applied now. */
export function operatorChangeAppliedNotice(
  tool: string,
  before: IdentityRule,
  after: IdentityRule,
): string {
  const t = printableName(tool);
  return `retrysafe: tool ${t}: every earlier call of this tool is settled now, so your carrier setting is applied. Before: ${ruleWords(before)}. Now: ${ruleWords(after)}.`;
}

/**
 * The warning for a declaration on the first listing of a tool that was called before any
 * listing, while some of those calls are unsettled: "no argument" stays until they are.
 */
export function provisionalHeldWarning(
  tool: string,
  declared: IdentityRule,
  unsettled: readonly OperationRecord[],
  ref?: LedgerRef,
): string {
  const t = printableName(tool);
  const says =
    declared.kind === "arg"
      ? `declares the operation ID argument "${printableName(declared.name)}"`
      : "declares no operation ID argument";
  return `retrysafe: warning: tool ${t}: the server's tool listing ${says}, but this tool was called before RetrySafe read a listing, and ${unsettledWords(unsettled.length)} unsettled. RetrySafe keeps reading ${t} as it read those calls (${ruleWords({ kind: "none" })}) until they are settled, so a blocked retry stays blocked. It follows the listing as soon as they are all settled, at the next call or tool listing. ${settleInstructions(unsettled, ref)}`;
}

/** Everything the proxy decided about one mutating tool call, before the guard sees it. */
export interface ToolCallPlan {
  readonly classification: Classification;
  readonly args: Record<string, unknown>;
  /**
   * The arguments the guard hashes to decide whether a repeat of an operation ID is the same
   * action. When the tool's frozen identity rule names an argument, this is `args` without it:
   * that argument is the operation ID, not part of what the action is. An empty or null value
   * there counts as absent, so it is removed too. Otherwise it is `args` as the agent sent them.
   * There is exactly one reading per call, so different calls are never merged.
   */
  readonly identityArgs: Record<string, unknown>;
  /** The identity rule this call was read under (frozen for the tool). */
  readonly identityRule: IdentityRule;
  readonly clientMeta: Record<string, unknown>;
  readonly operationId: string | undefined;
  readonly keyTtlMs: number | null;
  readonly receiptField: string | null;
  /**
   * Reconciliation strategies for this call. The replay strategy only when every condition holds
   * (see `ToolPolicy`); empty otherwise, so a lost reply ends uncertain.
   */
  readonly strategies: readonly ReconciliationStrategy[];
  /** The tool argument that carries the idempotency key on every send, or null. */
  readonly keyArgument: string | null;
  /**
   * Set when the call must be refused before anything is sent: an operation ID that is not text,
   * two different operation IDs, or a badly formed one. Answer it with `idRefusalReply` and do
   * not call the guard.
   */
  readonly refusal: OperationIdRefusal | null;
}

/** Tool profiles, the frozen identity rules, and the annotations learned from tools/list. */
export class ToolPolicy {
  readonly #profiles = new Map<string, Profile>();
  readonly #carriers = new Map<string, McpKeyCarrier>();
  readonly #annotations = new Map<string, ToolAnnotations>();
  /** Tools whose latest tools/list entry declares an `outputSchema`. */
  readonly #outputSchemas = new Set<string>();
  /** Tools this runtime has seen in a tools/list, with or without an `outputSchema`. */
  readonly #listed = new Set<string>();
  readonly #argStatus = new Map<string, ArgCarrierStatus>();
  /**
   * The identity rule each tool the operator set a carrier for (meta, arg or none) stands for.
   * It replaces anything frozen before and anything the server declares, once the tool has no
   * unsettled operation.
   */
  readonly #operatorRules = new Map<string, IdentityRule>();
  /**
   * Tools whose operator setting waits because the tool has unsettled operations. Each keeps its
   * old rule and runs as if it had no carrier, so nothing of it is sent again on its own. Checked
   * again at every call of the tool and every tools/list.
   */
  readonly #held = new Set<string>();
  /** Tools whose first-listing declaration waits for unsettled calls, so it is printed once. */
  readonly #provisionalWarned = new Set<string>();
  /**
   * The latest declaration seen for each tool whose rule is still provisional, so it can be
   * adopted at the next call once the tool is settled, without waiting for another listing.
   */
  readonly #waitingDeclarations = new Map<string, IdentityRule>();
  /** Guarded calls of each tool still running in this process, reply delivery included. */
  readonly #running = new Map<string, number>();
  /**
   * Where each tool's identity rule is frozen. A server's declaration about itself is untrusted,
   * like its annotations: it is used only to READ the agent's operation ID from that argument and
   * to leave it out of the identity hash, only for a tool the operator gave no carrier, and never
   * to send anything again. And only the first time the tool's rule is needed: the rule is frozen
   * at the first tools/list that shows the tool. A mutating call planned before any listing sets
   * "no argument" provisionally: the first listing replaces it with the declaration, unless the
   * tool has unsettled operations then, in which case the declaration waits until they are all
   * settled (checked at every call of the tool and every listing). A later
   * declaration that differs from a rule frozen by a listing is ignored, with a warning.
   */
  #store: IdentityRuleStore = memoryIdentityRules();
  /** The rules read from or frozen in the store. One process owns the ledger, so this is safe. */
  readonly #frozen = new Map<string, StoredIdentityRule>();
  /** Tools whose declaration was refused, so the note is printed once. */
  readonly #declaredRefused = new Set<string>();
  /** Differing declarations already warned about, so each is printed once. */
  readonly #ignoredWarned = new Set<string>();
  readonly #trust: boolean;
  readonly #warn: (message: string) => void;

  /** Throws on a bad configuration, before anything else is touched. */
  constructor(options: ToolPolicyOptions) {
    this.#trust = options.trustServerAnnotations === true;
    this.#warn = options.warn ?? (() => {});
    for (const [tool, name] of Object.entries(options.toolProfileMap ?? {})) {
      const profile = options.profiles?.[name];
      if (profile === undefined) throw new Error(`Tool ${tool} refers to unknown profile ${name}`);
      const ttl = parseDuration(profile.idempotency.ttl);
      // A key lifetime nobody could mean is a configuration mistake: say so now, not mid-call.
      if (ttl !== null) checkKeyTtlMs(ttl, `The idempotency ttl in profile ${name}`);
      this.#profiles.set(tool, profile);
    }
    for (const [tool, carrier] of Object.entries(options.keyCarriers ?? {})) {
      if (carrier.kind === "none") {
        this.#operatorRules.set(tool, operatorRule(carrier));
        continue;
      }
      const profile = this.#profiles.get(tool);
      if (profile === undefined) {
        throw new Error(`Tool ${tool} has a key carrier but no profile. Give it a profile too.`);
      }
      if (carrier.kind === "arg" && carrier.name.trim() === "") {
        throw new Error(`Tool ${tool}: the key argument needs a name.`);
      }
      const { supported, carrier: provider } = profile.idempotency;
      if (!supported || provider === "none" || provider === "signed_nonce") {
        throw new Error(
          `Tool ${tool}: its profile has no idempotency key the runtime can set (carrier ${provider}${supported ? "" : ", not supported"}), so a key carrier does not apply. Remove it.`,
        );
      }
      this.#carriers.set(tool, carrier);
      this.#operatorRules.set(tool, operatorRule(carrier));
      if (carrier.kind === "arg") this.#argStatus.set(tool, "pending");
    }
    for (const [tool, carrier] of this.#carriers) {
      if (carrier.kind === "meta") this.#warn(metaCarrierWarning(tool));
    }
    this.#applyOperatorRules(false);
  }

  /**
   * Keep the identity rules in `store` (the runtime passes the ledger's, see
   * `ledgerIdentityRules`) from now on. Call it once, right after the ledger is open and before
   * any message is handled. The operator's carrier settings are written to it; one that changes
   * a rule stored by an earlier run is reported through `warn`.
   */
  useIdentityRules(store: IdentityRuleStore): void {
    this.#store = store;
    this.#frozen.clear();
    this.#applyOperatorRules(true);
  }

  /**
   * Writes each operator setting to the store. One that would change a stored rule while the
   * tool has unsettled operations is held instead (see `#held`), with a warning.
   */
  #applyOperatorRules(report: boolean): void {
    this.#held.clear();
    for (const [tool, rule] of this.#operatorRules) {
      const before = this.#store.get(tool);
      const changes = before !== null && !sameIdentityRule(before.rule, rule);
      if (changes) {
        const unsettled = this.#store.unsettled(tool);
        if (unsettled.length > 0) {
          this.#held.add(tool);
          this.#frozen.set(tool, before);
          if (report) {
            this.#warn(
              operatorChangeHeldWarning(tool, before.rule, rule, unsettled, this.#store.ref),
            );
          }
          continue;
        }
      }
      this.#store.set(tool, rule, "operator");
      this.#frozen.set(tool, { rule, source: "operator" });
      if (report && changes) this.#warn(operatorRuleChangeWarning(tool, before.rule, rule));
    }
  }

  /**
   * True when the tool's rule may change now: no guarded call of it is running in this process
   * and none of its operations is unsettled.
   */
  #settledNow(tool: string): boolean {
    return (this.#running.get(tool) ?? 0) === 0 && this.#store.unsettled(tool).length === 0;
  }

  /** Applies a held operator setting if its tool is settled now. */
  #releaseHeld(tool: string): void {
    const rule = this.#operatorRules.get(tool);
    if (rule === undefined || !this.#held.has(tool) || !this.#settledNow(tool)) return;
    const before = this.#store.set(tool, rule, "operator");
    this.#frozen.set(tool, { rule, source: "operator" });
    this.#held.delete(tool);
    if (before !== null && !sameIdentityRule(before.rule, rule)) {
      this.#warn(operatorChangeAppliedNotice(tool, before.rule, rule));
    }
  }

  /** Adopts the waiting declaration of a provisional rule if its tool is settled now. */
  #adoptWaiting(tool: string): void {
    const declared = this.#waitingDeclarations.get(tool);
    if (declared === undefined) return;
    if (this.#frozenStored(tool)?.source !== "first_call") {
      this.#waitingDeclarations.delete(tool);
      return;
    }
    if (!this.#settledNow(tool)) return;
    this.#replace(tool, declared, "listing");
    this.#waitingDeclarations.delete(tool);
    if (declared.kind === "arg") this.#warn(declaredCarrierNotice([{ tool, name: declared.name }]));
  }

  /**
   * Marks a guarded call of `tool` as running. Call the returned function once the call is over,
   * its reply delivery included; calling it again does nothing. While any call of a tool runs,
   * its rule does not change.
   */
  beginCall(tool: string): () => void {
    this.#running.set(tool, (this.#running.get(tool) ?? 0) + 1);
    let over = false;
    return () => {
      if (over) return;
      over = true;
      const left = (this.#running.get(tool) ?? 1) - 1;
      if (left <= 0) this.#running.delete(tool);
      else this.#running.set(tool, left);
    };
  }

  /** The rule frozen for a tool and where it came from, or null when none is yet. */
  #frozenStored(tool: string): StoredIdentityRule | null {
    const cached = this.#frozen.get(tool);
    if (cached !== undefined) return cached;
    const stored = this.#store.get(tool);
    if (stored === null) return null;
    this.#frozen.set(tool, stored);
    return stored;
  }

  /** The rule frozen for a tool, or null when none is yet. */
  #frozenRule(tool: string): IdentityRule | null {
    return this.#frozenStored(tool)?.rule ?? null;
  }

  /** Freezes a tool's rule unless one is frozen already; returns the rule frozen now. */
  #freeze(tool: string, rule: IdentityRule, source: IdentityRuleSource): IdentityRule {
    const frozen = this.#store.freeze(tool, rule, source);
    this.#frozen.set(tool, frozen);
    return frozen.rule;
  }

  /** Replaces a tool's rule. Only when the tool has no unsettled operation. */
  #replace(tool: string, rule: IdentityRule, source: IdentityRuleSource): void {
    this.#store.set(tool, rule, source);
    this.#frozen.set(tool, { rule, source });
  }

  /** The identity rule frozen for a tool, or undefined when none is yet. For tests and notes. */
  identityRule(tool: string): IdentityRule | undefined {
    return this.#frozenRule(tool) ?? undefined;
  }

  /** True while the operator's setting for this tool waits for unsettled operations. */
  operatorSettingHeld(tool: string): boolean {
    return this.#held.has(tool);
  }

  /** Where an argument carrier stands, or undefined for a tool without one. For tests. */
  argCarrierStatus(tool: string): ArgCarrierStatus | undefined {
    return this.#argStatus.get(tool);
  }

  /**
   * The carrier a call may use now: a refused argument carrier counts as none, and so does a
   * setting held for unsettled operations.
   */
  #activeCarrier(tool: string): McpKeyCarrier | undefined {
    if (this.#held.has(tool)) return undefined;
    const carrier = this.#carriers.get(tool);
    if (carrier?.kind === "arg" && this.#argStatus.get(tool) === "refused") return undefined;
    return carrier;
  }

  /**
   * What RetrySafe knows about the tool's `outputSchema`: `declares` or `none` from the tool's
   * latest tools/list entry, or `unknown` when it has not seen the tool listed (memory only: an
   * HTTP runtime that restarted while the client kept its session and its schemas has seen no
   * listing since). RetrySafe sends structured content of its own only for `none`.
   */
  outputSchemaKnowledge(tool: string): OutputSchemaKnowledge {
    if (this.#outputSchemas.has(tool)) return "declares";
    return this.#listed.has(tool) ? "none" : "unknown";
  }

  /** Checks an argument carrier against the tool's input format from tools/list. */
  #checkArgCarrier(tool: Record<string, unknown> & { name: string }): void {
    const carrier = this.#carriers.get(tool.name);
    if (carrier?.kind !== "arg" || this.#argStatus.get(tool.name) === "refused") return;
    const listed = inputPropertyNames(tool);
    if (listed?.includes(carrier.name) === true) {
      this.#argStatus.set(tool.name, "verified");
      return;
    }
    this.#argStatus.set(tool.name, "refused");
    this.#warn(argCarrierRefusal(tool.name, carrier.name, listed ?? []));
  }

  /**
   * Remember the annotations from a tools/list result, and freeze each new tool's rule. First,
   * every held operator setting whose tool is settled now is applied.
   */
  cacheTools(result: unknown): void {
    if (!isRecord(result) || !Array.isArray(result.tools)) return;
    for (const tool of [...this.#held]) this.#releaseHeld(tool);
    const adopted: { tool: string; name: string }[] = [];
    for (const tool of result.tools) {
      if (!isRecord(tool) || typeof tool.name !== "string") continue;
      this.#checkArgCarrier({ ...tool, name: tool.name });
      this.#checkDeclaredCarrier({ ...tool, name: tool.name }, adopted);
      const annotations = toAnnotations(tool.annotations);
      if (annotations === undefined) this.#annotations.delete(tool.name);
      else this.#annotations.set(tool.name, annotations);
      this.#listed.add(tool.name);
      if (isRecord(tool.outputSchema)) this.#outputSchemas.add(tool.name);
      else this.#outputSchemas.delete(tool.name);
    }
    if (adopted.length > 0) this.#warn(declaredCarrierNotice(adopted));
  }

  /**
   * The rule a tool's own tools/list entry declares: `arg:<name>` when it declares an argument its
   * input lists, `none` otherwise. Freezes it if the tool has no rule yet. A provisional rule (a
   * call came before any listing) is replaced by it when the tool has no unsettled operation;
   * otherwise it waits, with one warning. A tool whose rule a listing or the operator froze keeps
   * it, and a declaration that differs is reported once. The operator's own carrier setting
   * always wins, so a tool that has one is skipped. `adopted` collects the tools that start
   * reading a declared argument now, so the caller can print one line for all of them.
   */
  #checkDeclaredCarrier(
    tool: Record<string, unknown> & { name: string },
    adopted: { tool: string; name: string }[],
  ): void {
    if (this.#operatorRules.has(tool.name)) return;
    const name = declaredCarrierArgument(tool);
    let declared: IdentityRule = { kind: "none" };
    if (name !== undefined) {
      if (inputPropertyNames(tool)?.includes(name) === true) {
        declared = { kind: "arg", name };
      } else if (!this.#declaredRefused.has(tool.name)) {
        this.#declaredRefused.add(tool.name);
        this.#warn(declaredCarrierRefusal(tool.name, name));
      }
    }
    const frozen = this.#frozenStored(tool.name);
    if (frozen === null) {
      const now = this.#freeze(tool.name, declared, "listing");
      if (now.kind === "arg" && sameIdentityRule(now, declared)) {
        adopted.push({ tool: tool.name, name: now.name });
      }
      return;
    }
    if (frozen.source === "first_call") {
      // Provisional: set by a call before any listing. The listing decides, unless calls read
      // under the provisional rule are unsettled: a retry of one must be read the same way.
      if (sameIdentityRule(frozen.rule, declared)) {
        this.#waitingDeclarations.delete(tool.name);
        this.#replace(tool.name, declared, "listing");
        return;
      }
      if (!this.#settledNow(tool.name)) {
        this.#waitingDeclarations.set(tool.name, declared);
        const unsettled = this.#store.unsettled(tool.name);
        if (unsettled.length > 0 && !this.#provisionalWarned.has(tool.name)) {
          this.#provisionalWarned.add(tool.name);
          this.#warn(provisionalHeldWarning(tool.name, declared, unsettled, this.#store.ref));
        }
        return;
      }
      this.#waitingDeclarations.delete(tool.name);
      this.#replace(tool.name, declared, "listing");
      if (declared.kind === "arg") adopted.push({ tool: tool.name, name: declared.name });
      return;
    }
    if (sameIdentityRule(frozen.rule, declared)) return;
    const seen = `${tool.name}\u0000${identityRuleText(declared)}`;
    if (this.#ignoredWarned.has(seen)) return;
    this.#ignoredWarned.add(seen);
    this.#warn(declarationIgnoredWarning(tool.name, declared, frozen.rule, frozen.source));
  }

  /** The plan for a mutating call, or undefined when the tool does not change anything. */
  plan(params: Record<string, unknown>, tool: string): ToolCallPlan | undefined {
    // A change that waited for this tool's unsettled operations applies as soon as they are
    // settled. Nothing between here and the guard's first ledger write waits, so no other call
    // can be recorded under the old rule after this check.
    this.#releaseHeld(tool);
    this.#adoptWaiting(tool);
    const profile = this.#profiles.get(tool);
    const explicit = this.#activeCarrier(tool);
    // Only the operator's own carrier counts as declared for the classifier, and so for a re-send.
    // An argument carrier counts only once the tool's input format has shown the argument. Until
    // then the key is still set (so a later replay is safe if the name is right), but the call
    // is classified as if no carrier was declared, so it is never sent again.
    const verified = explicit !== undefined && this.#argStatus.get(tool) !== "pending";
    const classification = classify({
      toolName: tool,
      annotations: this.#annotations.get(tool),
      serverTrusted: this.#trust,
      ...(profile === undefined
        ? {}
        : {
            profile: toProfileFacts(profile, {
              declaredKeyCarrier: verified,
            }),
          }),
    });
    if (!classification.mutating) return undefined;
    // How this tool's calls are read: frozen the first time it is needed. A call planned before
    // any listing showed the tool sets "no argument" provisionally. A rule changes only while the
    // tool has no unsettled operation, so it never changes under a call that may be retried.
    const rule = this.#frozenRule(tool) ?? this.#freeze(tool, { kind: "none" }, "first_call");
    const clientMeta = isRecord(params._meta) ? params._meta : {};
    const keyTtlMs = profile === undefined ? null : parseDuration(profile.idempotency.ttl);
    // Replay re-sends the same request with the same key, so it is offered only when all of these
    // hold: the person declared how the server receives the key (so the runtime really sets it),
    // the classifier agrees the key is one RetrySafe controls (policy reuse_key, which a
    // community profile never gets), and the profile documents how long the provider keeps a key.
    // Anything else (including a carrier nobody declared) leaves a lost reply uncertain.
    // An argument carrier must also have been checked against the tool's input format.
    const replay = verified && classification.policy === "reuse_key" && keyTtlMs !== null;
    const args = isRecord(params.arguments) ? params.arguments : {};
    // The argument RetrySafe fills in when the agent gave no ID: the operator's carrier only.
    const keyArgument = explicit?.kind === "arg" ? explicit.name : null;
    // The argument RetrySafe reads the agent's ID from: the frozen rule's, and nothing else.
    const readArgument = rule.kind === "arg" ? rule.name : null;
    const reading = callOperationId(readArgument, args, clientMeta);
    return {
      classification,
      args,
      identityArgs: withoutArgument(args, readArgument),
      identityRule: rule,
      clientMeta,
      operationId: reading.kind === "id" ? reading.operationId : undefined,
      keyTtlMs,
      receiptField: profile?.reconciliation.receipt_field ?? null,
      strategies: replay ? [replayStrategy()] : [],
      keyArgument,
      refusal: reading.kind === "refused" ? reading : null,
    };
  }
}

export function guardRequestFrom(
  plan: ToolCallPlan,
  tool: string,
  dispatch: GuardDispatch,
  replySignal?: AbortSignal,
): GuardRequest {
  return {
    ...(plan.operationId === undefined ? {} : { operationId: plan.operationId }),
    toolName: tool,
    args: plan.identityArgs,
    classification: plan.classification,
    dispatch,
    ...(plan.keyTtlMs === null ? {} : { keyTtlMs: plan.keyTtlMs }),
    ...(plan.strategies.length === 0 ? {} : { strategies: plan.strategies }),
    ...(replySignal === undefined ? {} : { replySignal }),
  };
}

/**
 * The `params` of the tools/call the runtime forwards for one send: the client's own params, with
 * RetrySafe's `_meta` on top (this always carries `idempotencyKey`), and, when the person declared
 * an argument carrier, the key set as that argument. A value the client already put in that
 * argument is the operation ID and is passed through unchanged (the plan took it as the ID, so
 * the key is that same value); only an absent or empty argument is filled in. The client's
 * arguments are not changed in the ledger: the argument hash is taken before this.
 */
export function forwardedParams(
  params: Record<string, unknown>,
  plan: ToolCallPlan,
  ctx: DispatchContext,
): Record<string, unknown> {
  const forwarded: Record<string, unknown> = {
    ...params,
    _meta: { ...plan.clientMeta, ...ctx.meta },
  };
  if (plan.keyArgument !== null && isEmptyArgument(plan.args[plan.keyArgument])) {
    forwarded.arguments = { ...plan.args, [plan.keyArgument]: ctx.idempotencyKey };
  }
  return forwarded;
}

/** The request a `notifications/cancelled` message names, if it is one. */
export function cancelledRequestId(message: unknown): JsonRpcId | undefined {
  if (!isRecord(message) || message.method !== "notifications/cancelled") return undefined;
  if ("id" in message) return undefined;
  const params = message.params;
  if (!isRecord(params)) return undefined;
  const id = params.requestId;
  return typeof id === "string" || typeof id === "number" ? id : undefined;
}

/** A call the stdio runtime is tracking, from its start until its reply is no longer in play. */
export interface TrackedCall {
  /** Aborted once this call's reply will not reach the client. */
  readonly signal: AbortSignal;
  /** The client went away while the call was running. */
  abort(): void;
  /** The guard has answered: the call no longer counts as running. */
  end(): void;
  /**
   * The guard answered confirmed and the reply is about to be written: remember it, so a cancel
   * for this request id that arrives after the reply (the client then ignores the reply) still
   * marks it not delivered.
   */
  finish(operationId: string, result: unknown): void;
}

/**
 * What the stdio runtime remembers about the guarded calls of its one client, so it can tell
 * the guard when a reply never reached the client (EG-034):
 * - while a call runs, a cancel for its request id, or the client going away, aborts the call's
 *   reply signal; the guard then records a confirmed result as not delivered;
 * - after a confirmed reply was sent, a cancel for that request id (the client ignores the
 *   reply) or a failed write marks it not delivered after the fact, and aborts the signal, so
 *   the runtime does not report that reply as delivered.
 *
 * One tracker serves exactly one client connection. Over stdio a process has one client, so a
 * request id names one call without doubt. Never share a tracker between clients: over HTTP
 * every client picks its own request ids, so the HTTP runtime does not use this class (see
 * http.ts). Bounded: only the most recent finished calls are kept.
 */
export class ReplyTracker {
  readonly #running = new Map<string, Set<AbortController>>();
  readonly #finished = new Map<
    string,
    { operationId: string; result: unknown; controller: AbortController }
  >();
  readonly #markUndelivered: (operationId: string, result: unknown) => void;
  static readonly MAX_FINISHED = 1_000;

  constructor(markUndelivered: (operationId: string, result: unknown) => void) {
    this.#markUndelivered = markUndelivered;
  }

  /** Call when a guarded call starts. */
  start(id: JsonRpcId): TrackedCall {
    const key = idKey(id);
    // A new request with this id: a cancel for the id now means this one, not an older one.
    this.#finished.delete(key);
    const controller = new AbortController();
    let set = this.#running.get(key);
    if (set === undefined) {
      set = new Set();
      this.#running.set(key, set);
    }
    set.add(controller);
    return {
      signal: controller.signal,
      abort: () => controller.abort(),
      end: () => {
        const current = this.#running.get(key);
        current?.delete(controller);
        if (current?.size === 0) this.#running.delete(key);
      },
      finish: (operationId, result) => {
        this.#finished.delete(key);
        this.#finished.set(key, { operationId, result, controller });
        if (this.#finished.size > ReplyTracker.MAX_FINISHED) {
          const oldest = this.#finished.keys().next();
          if (!oldest.done) this.#finished.delete(oldest.value);
        }
      },
    };
  }

  /** A cancel for this request id arrived. */
  cancelled(id: JsonRpcId): void {
    const key = idKey(id);
    for (const controller of this.#running.get(key) ?? []) controller.abort();
    const done = this.#finished.get(key);
    if (done !== undefined) {
      this.#finished.delete(key);
      done.controller.abort();
      this.#markUndelivered(done.operationId, done.result);
    }
  }

  /** The client is gone: no running call can deliver its reply. */
  clientGone(): void {
    for (const set of this.#running.values()) for (const controller of set) controller.abort();
  }

  /** Writing a confirmed reply failed. */
  lost(operationId: string, result: unknown): void {
    this.#markUndelivered(operationId, result);
  }
}

/**
 * For a refused idempotency_key_conflict: when the operation with this ID belongs to the same
 * tool and was recorded before RetrySafe last changed how it reads that tool's calls, the ops
 * list command to name in the refusal; null otherwise.
 */
export type ReadBeforeRuleChange = (operationId: string) => string | null;

/** `ReadBeforeRuleChange` for one tool of one server, from the ledger. */
export function readBeforeRuleChange(
  ledger: Ledger,
  serverId: string,
  tool: string,
): ReadBeforeRuleChange {
  return (operationId) => {
    const record = ledger.get(operationId);
    const rule = ledger.identityRule(serverId, tool);
    if (record === null || rule === null || record.toolName !== tool) return null;
    if (record.serverId !== serverId) return null;
    if (!(Date.parse(record.createdAt) < Date.parse(rule.frozenAt))) return null;
    return opsListCommand({ serverId, ledgerPath: ledger.path });
  };
}

/**
 * The refusal of an operation ID recorded before RetrySafe changed how it reads the tool's calls.
 * The change was made only once every call of the tool was settled, so the earlier call is not
 * waiting for a retry; but this call cannot be compared with it, so the "same details" advice of
 * the usual text would not work. Nothing was sent.
 */
export function conflictAfterRuleChangeText(operationId: string, opsList: string): string {
  return `RetrySafe refused this call and sent nothing. Operation ID ${operationId} was recorded before RetrySafe changed how it reads this tool's calls, so this call cannot be compared with it. RetrySafe makes that change only after every earlier call of the tool is settled, so that call needs no retry: it either happened or was finished as not happening. A person can see what happened with:\n  ${opsList}\nDo not send it again with the same operation ID. Use a new operation ID only if that list shows it did not happen and you still want it done, or for a separate action that you want done as well.`;
}

/**
 * The plain words for a refused idempotency_key_conflict. The guard's own text says only that an
 * operation "already exists with different arguments", which reads as "pick another ID". That
 * advice can cause a duplicate: if the first call did happen, a new ID makes a second one. So
 * the text says what happened, that nothing was sent, and that the way to do the same action is
 * to keep the earlier ID and the earlier details. A new ID is only for a separate action.
 */
export function conflictText(error: RetrySafeError): string {
  return conflictRefusalText(error.message, error.operationId);
}

/**
 * The reply to a call whose operation ID was refused before anything was sent: core's words and
 * core's structured shape, the same as the hardened servers give. The command it prints lists
 * the earlier operations of this runtime's record.
 */
export function idRefusalReply(
  id: JsonRpcId,
  refusal: OperationIdRefusal,
  ref?: LedgerRef,
): unknown {
  return rpcError(
    id,
    -32602,
    operationIdRefusalText(refusal.reason, opsListCommand(ref)),
    operationIdRefusalData(refusal),
  );
}

/** The reply when the guard threw instead of answering. */
export function errorReply(
  id: JsonRpcId,
  error: unknown,
  readBefore?: ReadBeforeRuleChange,
): unknown {
  if (error instanceof RetrySafeError) {
    if (error.code === "idempotency_key_conflict") {
      const opsList =
        error.operationId === undefined || error.operationId === null || readBefore === undefined
          ? null
          : readBefore(error.operationId);
      return rpcError(
        id,
        -32602,
        opsList === null
          ? conflictText(error)
          : conflictAfterRuleChangeText(error.operationId ?? "", opsList),
        {
          code: error.code,
          operation_id: error.operationId,
        },
      );
    }
    if (error.code === "idempotency_key_in_progress") {
      return rpcError(id, -32000, inProgressText(error.operationId), {
        code: error.code,
        operation_id: error.operationId,
      });
    }
  }
  // Something failed inside RetrySafe. It may have failed after the call went out, so do not
  // claim the action did not happen.
  return rpcError(id, -32603, INTERNAL_ERROR_TEXT, {
    code: "retrysafe.internal",
    detail: error instanceof Error ? error.message : String(error),
  });
}
