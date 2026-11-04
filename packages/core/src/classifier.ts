/**
 * Effect classification and retry policy.
 *
 * Precedence, highest first:
 *   1. explicit override, from the person running RetrySafe in their own config
 *   2. an Effect Profile with trust VERIFIED, DOCUMENTED or COMMUNITY. Community profiles can
 *      only make behaviour stricter; the person running RetrySafe can still override in their
 *      own config. On its own a COMMUNITY profile is never read-only, never unlocks reuse_key
 *      or reconcile_first, and its policy is always fail_closed.
 *   3. tool annotations, only from a trusted server, and only to mark a tool read-only
 *   4. default: mutating, irreversible, fail closed
 *
 * `idempotentHint` never unlocks a retry on its own (EG-033), and a profile always beats
 * annotations (EG-032).
 */
import type {
  Classification,
  EffectClass,
  KeyCarrier,
  ReconciliationStrategyName,
  RetryPolicy,
  ToolAnnotations,
  TrustLevel,
} from "./types.js";

/** The slice of an Effect Profile the classifier needs. The full schema is in the profiles package. */
export interface ProfileFacts {
  readonly trustLevel: TrustLevel;
  readonly effectClass: EffectClass;
  readonly idempotency: {
    readonly supported: boolean;
    readonly carrier: KeyCarrier;
    /** True when RetrySafe can place the key itself. */
    readonly carrierControlled: boolean;
  };
  readonly reconciliationStrategies: readonly ReconciliationStrategyName[];
}

export interface ClassifyInput {
  readonly toolName: string;
  /** Untrusted unless `serverTrusted` is true. */
  readonly annotations?: ToolAnnotations | undefined;
  readonly serverTrusted: boolean;
  readonly profile?: ProfileFacts | undefined;
  readonly override?: Partial<Classification> | undefined;
}

interface PolicyFacts {
  readonly keyControlled: boolean;
  readonly canReconcile: boolean;
}

const NO_FACTS: PolicyFacts = { keyControlled: false, canReconcile: false };

function derivePolicy(mutating: boolean, facts: PolicyFacts): RetryPolicy {
  if (!mutating) return "bounded_retry";
  if (facts.keyControlled) return "reuse_key";
  if (facts.canReconcile) return "reconcile_first";
  return "fail_closed";
}

function usableProfile(profile: ProfileFacts | undefined): profile is ProfileFacts {
  return profile !== undefined && profile.trustLevel !== "UNKNOWN";
}

export function classify(input: ClassifyInput): Classification {
  let base: Classification;
  let facts: PolicyFacts = NO_FACTS;

  const { profile, annotations, override } = input;
  if (usableProfile(profile)) {
    const community = profile.trustLevel === "COMMUNITY";
    // A community claim of "read" is not believed: treat the tool as the worst case.
    const effectClass: EffectClass =
      community && profile.effectClass === "read" ? "irreversible" : profile.effectClass;
    const mutating = effectClass !== "read";
    const idem = profile.idempotency;
    // Community profiles can only make behaviour stricter; the person running RetrySafe can
    // still override in their own config (see the override step below).
    facts = community
      ? NO_FACTS
      : {
          keyControlled: idem.supported && idem.carrierControlled && idem.carrier !== "none",
          canReconcile: profile.reconciliationStrategies.length > 0,
        };
    base = {
      mutating,
      effectClass,
      policy: derivePolicy(mutating, facts),
      carrier: !community && idem.supported ? idem.carrier : "none",
      source: "profile",
      trustLevel: profile.trustLevel,
    };
  } else if (
    input.serverTrusted &&
    annotations?.readOnlyHint === true &&
    annotations.destructiveHint !== true
  ) {
    base = {
      mutating: false,
      effectClass: "read",
      policy: "bounded_retry",
      carrier: "none",
      source: "trusted_annotation",
      trustLevel: "UNKNOWN",
    };
  } else {
    base = {
      mutating: true,
      effectClass: "irreversible",
      policy: "fail_closed",
      carrier: "none",
      source: "default",
      trustLevel: "UNKNOWN",
    };
  }

  if (override === undefined) return base;

  const effectClass = override.effectClass ?? base.effectClass;
  const carrier = override.carrier ?? base.carrier;
  const mutating =
    override.mutating ?? (override.effectClass ? effectClass !== "read" : base.mutating);
  const shape = override.mutating ?? override.effectClass ?? override.carrier;
  const policy =
    override.policy ??
    (shape === undefined
      ? base.policy
      : derivePolicy(mutating, {
          keyControlled: facts.keyControlled && carrier !== "none",
          canReconcile: facts.canReconcile,
        }));
  return {
    mutating,
    effectClass,
    policy,
    carrier,
    source: "override",
    trustLevel: override.trustLevel ?? base.trustLevel,
  };
}
