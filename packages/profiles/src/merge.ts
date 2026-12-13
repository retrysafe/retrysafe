/**
 * Stricter-only profiles. A profile that does not come from RetrySafe (a community one, or a
 * team's own) may make handling stricter, never looser. Two functions:
 *
 * - `capToCommunity`: a profile with nothing to compare against is treated as COMMUNITY at best,
 *   which is how the classifier already reads community profiles (always fail closed, no key
 *   reuse, carrier ignored).
 * - `mergeStricter`: a profile that has a base (the built-in or local profile for the same
 *   operation) is laid over it field by field. A value from the overlay is used only when it is
 *   provably at least as strict as the base's. Anything else keeps the base's value and is listed
 *   in `kept`, so the person is told. When unsure, the base wins.
 */
import type { TrustLevel } from "@retrysafe/core";
import { parseDuration } from "./duration.js";
import { semanticErrors } from "./rules.js";
import type { Profile, ReconciliationStrategy } from "./types.js";

/** Weakest first. */
const TRUST_ORDER: readonly TrustLevel[] = ["UNKNOWN", "COMMUNITY", "DOCUMENTED", "VERIFIED"];
/** Least serious effect first. A stricter profile may say an effect is more serious, never less. */
const EFFECT_ORDER: readonly string[] = ["read", "additive", "reversible", "irreversible"];

const rank = (order: readonly string[], value: string): number => order.indexOf(value);

export interface MergeResult {
  readonly profile: Profile;
  /** Paths where the overlay asked for something looser, or unprovable, and the base was kept. */
  readonly kept: readonly string[];
}

/** The profile with its trust level lowered to COMMUNITY if it claimed more. Nothing else changes. */
export function capToCommunity(profile: Profile): Profile {
  return rank(TRUST_ORDER, profile.trust_level) > rank(TRUST_ORDER, "COMMUNITY")
    ? { ...profile, trust_level: "COMMUNITY" }
    : profile;
}

function sameSteps(a: ReconciliationStrategy, b: ReconciliationStrategy): boolean {
  return a.strategy === b.strategy;
}

/** `overlay` laid over `base`, stricter values only. Both must describe the same operation. */
export function mergeStricter(base: Profile, overlay: Profile): MergeResult {
  if (base.provider !== overlay.provider || base.operation !== overlay.operation) {
    throw new Error(
      `Cannot merge ${overlay.provider}/${overlay.operation} over ${base.provider}/${base.operation}: they are different operations.`,
    );
  }
  const kept: string[] = [];
  // Records a field where the overlay differs and was not stricter.
  const refuse = (path: string, differs: boolean): void => {
    if (differs) kept.push(path);
  };

  // Trust: the base keeps the trust its evidence earned; tightening a field does not change that.
  // An overlay that calls itself UNKNOWN lowers it, which is stricter. It can never raise it.
  const trust: TrustLevel = overlay.trust_level === "UNKNOWN" ? "UNKNOWN" : base.trust_level;

  // Effect: the more serious one.
  const effectClass =
    rank(EFFECT_ORDER, overlay.effect.class) > rank(EFFECT_ORDER, base.effect.class)
      ? overlay.effect.class
      : base.effect.class;
  refuse("$.effect.class", overlay.effect.class !== effectClass);

  // Idempotency: "not supported" is stricter than supported, and a shorter key lifetime is
  // stricter than a longer one. Everything else about the key stays the base's.
  let idempotency = base.idempotency;
  if (base.idempotency.supported && !overlay.idempotency.supported) {
    idempotency = overlay.idempotency;
  } else {
    const baseTtl = parseDuration(base.idempotency.ttl);
    const overlayTtl = parseDuration(overlay.idempotency.ttl);
    if (baseTtl !== null && overlayTtl !== null && overlayTtl < baseTtl) {
      idempotency = { ...base.idempotency, ttl: overlay.idempotency.ttl };
    }
    refuse(
      "$.idempotency",
      overlay.idempotency.supported !== idempotency.supported ||
        overlay.idempotency.carrier !== idempotency.carrier ||
        overlay.idempotency.field !== idempotency.field ||
        overlay.idempotency.ttl !== idempotency.ttl,
    );
  }

  // Reconciliation: fewer ways to check is stricter. The overlay may drop the primary check or any
  // secondary one, and may shorten the primary's deadline. It may not add or swap one.
  let primary = base.reconciliation.primary;
  if (base.reconciliation.primary !== null) {
    if (overlay.reconciliation.primary === null) primary = null;
    else if (sameSteps(base.reconciliation.primary, overlay.reconciliation.primary)) {
      const a = parseDuration(base.reconciliation.primary.deadline);
      const b = parseDuration(overlay.reconciliation.primary.deadline);
      if (a !== null && b !== null && b < a) {
        primary = {
          ...base.reconciliation.primary,
          deadline: overlay.reconciliation.primary.deadline,
        };
      }
    }
  }
  // Without a key to replay, a replay check makes no sense (and the rules refuse it).
  if (!idempotency.supported && primary?.strategy === "replay_same_key") primary = null;
  refuse(
    "$.reconciliation.primary",
    JSON.stringify(overlay.reconciliation.primary) !== JSON.stringify(primary),
  );
  const secondary = base.reconciliation.secondary.filter((s) =>
    overlay.reconciliation.secondary.some((o) => sameSteps(s, o)),
  );
  refuse(
    "$.reconciliation.secondary",
    overlay.reconciliation.secondary.some(
      (o) => !base.reconciliation.secondary.some((s) => sameSteps(s, o)),
    ),
  );
  const lookupByKey =
    base.reconciliation.lookup_by_key_api && overlay.reconciliation.lookup_by_key_api;
  refuse(
    "$.reconciliation.lookup_by_key_api",
    overlay.reconciliation.lookup_by_key_api && !lookupByKey,
  );

  // Retry: forbid, fail closed and do not reuse the key are the stricter settings.
  const beforeDispatch =
    base.retry.before_dispatch === "forbidden" || overlay.retry.before_dispatch === "forbidden"
      ? "forbidden"
      : "allowed";
  const afterAmbiguous =
    base.retry.after_ambiguous_dispatch === "fail_closed" ||
    overlay.retry.after_ambiguous_dispatch === "fail_closed"
      ? "fail_closed"
      : "reconcile_first";
  const reuseKey = base.retry.reuse_operation_key && overlay.retry.reuse_operation_key;
  refuse("$.retry.before_dispatch", overlay.retry.before_dispatch !== beforeDispatch);
  refuse(
    "$.retry.after_ambiguous_dispatch",
    overlay.retry.after_ambiguous_dispatch !== afterAmbiguous,
  );
  refuse("$.retry.reuse_operation_key", overlay.retry.reuse_operation_key !== reuseKey);

  const profile: Profile = {
    ...base,
    trust_level: trust,
    effect: { class: effectClass },
    idempotency,
    reconciliation: {
      ...base.reconciliation,
      primary,
      secondary,
      lookup_by_key_api: lookupByKey,
    },
    retry: {
      before_dispatch: beforeDispatch,
      after_ambiguous_dispatch: afterAmbiguous,
      reuse_operation_key: reuseKey,
    },
  };
  // A safety net: the merge must itself be a profile the rules accept. If it is not, keep the base.
  if (semanticErrors(profile).length > 0) return { profile: base, kept: ["$"] };
  return { profile, kept };
}
