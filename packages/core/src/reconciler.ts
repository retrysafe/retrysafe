/**
 * Reconciliation: after an ambiguous mutation, ask the provider what
 * happened before anything is sent again.
 *
 * A strategy returns one of three things: the effect committed (confirmed), it did not
 * (not_executed), or "cannot tell" (inconclusive). `runReconciliation` tries strategies in
 * order and the first decisive answer wins.
 *
 * Two kinds of strategy, split at the type level:
 * - Read-only strategies (list scan, lookup by token, chain nonce) get a `ReadOnlyContext`. It
 *   has no way to send anything, so a lookup function cannot re-send even if it tries.
 * - The replay strategy gets a `ReplayContext` with `resend`. The guard supplies `resend`, and
 *   the guard alone decides whether a re-send is allowed: only while the provider's key
 *   lifetime, recorded at the first send, still has more than the safety margin left.
 *
 * Two separate times, never mixed:
 * - The key lifetime end (on the operation record) limits re-sending. Nothing here can set it.
 * - The checking deadline limits asking, and a replay is a way of asking. Before it, an
 *   inconclusive pass leaves the operation uncertain. A pass that starts after it never replays,
 *   even if the key lifetime has time left, runs the read-only checks one last time, and if they
 *   are still inconclusive the outcome is unresolved for good. So a checking deadline earlier
 *   than the key lifetime ends replay early. With no checking deadline the outcome is never
 *   unresolved.
 */
import { checkDurationMs, parseInstant } from "./time.js";
import type {
  DispatchOutcome,
  OperationRecord,
  ReadOnlyStrategyName,
  Receipt,
  ReconciliationResult,
  ReconciliationStrategyName,
} from "./types.js";

/** Source of the current time; injectable so deadlines are testable without real timers. */
export type Clock = () => Date;

/** What every strategy may see. Deliberately has no dispatch or resend function. */
export interface ReadOnlyContext {
  readonly record: OperationRecord;
  /** The original arguments of the operation. */
  readonly args: Readonly<Record<string, unknown>>;
  /** The clock the guard judges every time against. */
  readonly clock: Clock;
  /** When RetrySafe stops asking (ISO 8601), or null for never. */
  readonly checkDeadline: string | null;
}

/** Why the guard declined to re-send. Nothing was sent. */
export interface ResendRefused {
  readonly kind: "refused";
  readonly reason: string;
}

export type ResendOutcome = DispatchOutcome | ResendRefused;

export interface ReplayContext extends ReadOnlyContext {
  /**
   * Re-sends the identical request with the same key, recorded as a new attempt, only if the
   * guard's re-send rule allows it at this moment. Otherwise sends nothing and returns refused.
   */
  readonly resend: () => Promise<ResendOutcome>;
}

/** Property (not method) signatures, so a strategy typed for a wider context cannot slip in. */
export interface ReadOnlyStrategy {
  readonly name: ReadOnlyStrategyName;
  readonly reconcile: (ctx: ReadOnlyContext) => Promise<ReconciliationResult>;
}

export interface ReplayStrategy {
  readonly name: "replay_same_key";
  readonly reconcile: (ctx: ReplayContext) => Promise<ReconciliationResult>;
}

export type ReconciliationStrategy = ReadOnlyStrategy | ReplayStrategy;

/** What a list-scan or token-lookup function found at the provider. */
export type LookupResult =
  | { readonly kind: "match"; readonly receipt: Receipt | null; readonly result?: unknown }
  /**
   * The provider positively has no such object. Only return this when the provider's read
   * path is consistent with its write path for this window; otherwise return `unknown`.
   */
  | { readonly kind: "no_match" }
  | { readonly kind: "unknown"; readonly reason: string };

/** A read-only lookup. It receives no way to send: see `ReadOnlyContext`. */
export type LookupFn = (ctx: ReadOnlyContext) => Promise<LookupResult> | LookupResult;

function fromLookup(result: LookupResult): ReconciliationResult {
  switch (result.kind) {
    case "match":
      return { outcome: "confirmed", receipt: result.receipt, result: result.result };
    case "no_match":
      return { outcome: "not_executed" };
    case "unknown":
      return { outcome: "inconclusive", reason: result.reason };
  }
}

/**
 * Default clock allowance: a re-send is refused this long before the key lifetime ends. One hour,
 * so a clock that is wrong by up to an hour across a restart, in either direction (slow after
 * the restart, or fast at the first send and corrected before the restart), with nothing newer
 * in the ledger to reveal it, still cannot carry a re-send past the provider's key lifetime.
 * Accepted limit: a clock that is wrong by more than the one-hour margin, in either direction,
 * across a restart. Inside one process the monotonic clock catches both directions.
 */
export const DEFAULT_REPLAY_SAFETY_MARGIN_MS = 3_600_000;

export interface ReplayStrategyOptions {
  /**
   * An extra margin this strategy applies on top of the guard's own: it does not ask for a
   * re-send once now is at or after (key lifetime end minus this). It can only make replay
   * stricter. Must be a finite number, zero or more. Default 3600000 (1 hour).
   */
  readonly safetyMarginMs?: number;
}

/**
 * Re-sends the identical request with the same key. A success is the original effect, but only
 * while the provider still remembers the key, so the guard's `resend` refuses outside the key
 * lifetime recorded at the first send. This strategy also declines early when it can already
 * see that no lifetime was recorded, or that its own margin has been reached.
 */
export function replayStrategy(options: ReplayStrategyOptions = {}): ReplayStrategy {
  const marginMs =
    options.safetyMarginMs === undefined
      ? DEFAULT_REPLAY_SAFETY_MARGIN_MS
      : checkDurationMs(options.safetyMarginMs, "replayStrategy safetyMarginMs");
  return {
    name: "replay_same_key",
    async reconcile(ctx) {
      const end = ctx.record.keyLifetimeEnd;
      if (end === null) {
        return { outcome: "inconclusive", reason: "no key lifetime was recorded at first send" };
      }
      if (ctx.clock().getTime() >= parseInstant(end, "keyLifetimeEnd") - marginMs) {
        return { outcome: "inconclusive", reason: "replay outside key lifetime" };
      }
      const outcome = await ctx.resend();
      switch (outcome.kind) {
        case "success":
          return { outcome: "confirmed", receipt: outcome.receipt, result: outcome.result };
        case "refused":
          return { outcome: "inconclusive", reason: `replay refused: ${outcome.reason}` };
        case "key_mismatch":
        case "key_in_progress":
        case "ambiguous":
        case "not_sent":
        case "rejected":
          return { outcome: "inconclusive", reason: `replay: ${outcome.kind}: ${outcome.error}` };
      }
    },
  };
}

/** Looks through a list of the provider's recent objects, e.g. filtered by a created window. */
export function listScanStrategy(fn: LookupFn): ReadOnlyStrategy {
  return {
    name: "list_scan",
    async reconcile(ctx) {
      return fromLookup(await fn(ctx));
    },
  };
}

/** Looks up one object by a token the caller placed in the request, e.g. a client token. */
export function lookupByTokenStrategy(fn: LookupFn): ReadOnlyStrategy {
  return {
    name: "lookup_by_token",
    async reconcile(ctx) {
      return fromLookup(await fn(ctx));
    },
  };
}

/** Interface only for now: reading chain state arrives with the x402 example. Never decides. */
export const chainNonceStrategy: ReadOnlyStrategy = {
  name: "chain_nonce",
  async reconcile() {
    return { outcome: "inconclusive", reason: "chain_nonce reconciliation is not implemented" };
  },
};

export type ReconciliationRun =
  | {
      readonly outcome: "confirmed";
      readonly strategy: ReconciliationStrategyName;
      readonly receipt: Receipt | null;
      readonly result: unknown;
    }
  | { readonly outcome: "not_executed"; readonly strategy: ReconciliationStrategyName }
  /** Nothing decided and the checking deadline had not passed: stay blocked, ask again later. */
  | { readonly outcome: "inconclusive"; readonly reasons: readonly string[] }
  /** Nothing decided in a pass that started after the checking deadline: permanently unknown. */
  | { readonly outcome: "unresolved"; readonly reasons: readonly string[] };

/**
 * True when `deadline` is at or before now. No deadline never passes. A deadline that is not a
 * valid ISO 8601 time with a time zone throws: it is never quietly treated as "no deadline".
 */
export function deadlinePassed(deadline: string | null, clock: Clock): boolean {
  if (deadline === null) return false;
  return clock().getTime() >= parseInstant(deadline, "checkDeadline");
}

/** What the guard hands to a reconciliation run. */
export interface ReconciliationInput {
  readonly record: OperationRecord;
  readonly args: Readonly<Record<string, unknown>>;
  readonly clock: Clock;
  /** Only ever reaches the replay strategy. */
  readonly resend: () => Promise<ResendOutcome>;
}

/**
 * Tries each strategy in order. A strategy that throws counts as inconclusive: an error while
 * asking is never evidence about the effect. Read-only strategies receive a context object that
 * has no `resend` (or any other way to send) at run time as well as in the types.
 */
export async function runReconciliation(
  strategies: readonly ReconciliationStrategy[],
  input: ReconciliationInput,
  checkDeadline: string | null,
): Promise<ReconciliationRun> {
  const { record, args, clock, resend } = input;
  // Judged once, at the start: a pass that began before the deadline cannot end unresolved.
  const afterDeadline = deadlinePassed(checkDeadline, clock);
  const readOnly: ReadOnlyContext = Object.freeze({ record, args, clock, checkDeadline });
  const replay: ReplayContext = Object.freeze({ record, args, clock, checkDeadline, resend });
  const reasons: string[] = [];
  for (const strategy of strategies) {
    let result: ReconciliationResult;
    try {
      if (strategy.name === "replay_same_key") {
        if (afterDeadline) {
          reasons.push("replay_same_key: the checking deadline has passed");
          continue;
        }
        result = await strategy.reconcile(replay);
      } else {
        result = await strategy.reconcile(readOnly);
      }
    } catch (error) {
      reasons.push(
        `${strategy.name}: threw ${error instanceof Error ? error.message : "an error"}`,
      );
      continue;
    }
    if (result.outcome === "confirmed") {
      return {
        outcome: "confirmed",
        strategy: strategy.name,
        receipt: result.receipt,
        result: result.result,
      };
    }
    if (result.outcome === "not_executed") {
      return { outcome: "not_executed", strategy: strategy.name };
    }
    reasons.push(`${strategy.name}: ${result.reason}`);
  }
  if (strategies.length === 0) reasons.push("no reconciliation strategy available");
  return afterDeadline ? { outcome: "unresolved", reasons } : { outcome: "inconclusive", reasons };
}
