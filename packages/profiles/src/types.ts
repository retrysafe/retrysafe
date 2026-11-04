/** TypeScript shape of an Effect Profile v0.2. Mirrors the JSON Schema file. */
import type {
  EffectClass,
  KeyCarrier,
  ReconciliationStrategyName,
  TrustLevel,
} from "@retrysafe/core";

/** Integer plus unit (ms, s, m, h, d), for example "60s" or "24h". */
export type Duration = string;

/** The literal `ttl` means the reconciliation deadline is the key lifetime. */
export type Deadline = Duration | "ttl" | null;

/**
 * Core's reconciliation strategies, plus `metadata_search` (Stripe Search by metadata).
 * Core cannot run `metadata_search` yet, so toProfileFacts leaves it out.
 */
export type ProfileStrategyName = ReconciliationStrategyName | "metadata_search";

export type RetryBeforeDispatch = "allowed" | "forbidden";
export type RetryAfterAmbiguous = "reconcile_first" | "fail_closed";
export type EvidenceSource = "provider_documentation" | "sandbox_run" | "community_submission";

/** A documented provider error. `status` is null for non-HTTP errors; `code` null if none given. */
export interface ProviderError {
  readonly status: number | null;
  readonly code: string | null;
}

export interface ReplayMarker {
  readonly header: string;
  readonly value: string;
}

export interface ReconciliationStrategy {
  readonly strategy: ProfileStrategyName;
  readonly endpoint?: string | null;
  readonly match_on?: readonly string[] | null;
  readonly lag_budget?: Duration | null;
  readonly note?: string | null;
}

export interface PrimaryReconciliationStrategy extends ReconciliationStrategy {
  /** Separate from `idempotency.ttl`: the key lifetime and the checking deadline are two facts. */
  readonly deadline: Deadline;
}

export interface Profile {
  readonly schema_version: "0.2";
  readonly provider: string;
  readonly operation: string;
  readonly trust_level: TrustLevel;
  readonly effect: { readonly class: EffectClass };
  readonly idempotency: {
    readonly supported: boolean;
    readonly carrier: KeyCarrier;
    readonly field: string | null;
    /** How long the provider remembers a key. null when undocumented. */
    readonly ttl: Duration | null;
    readonly scope: readonly string[];
    readonly mismatch_error: ProviderError | null;
    readonly concurrent_error: ProviderError | null;
    readonly replay_marker: ReplayMarker | null;
  };
  readonly reconciliation: {
    readonly primary: PrimaryReconciliationStrategy | null;
    readonly secondary: readonly ReconciliationStrategy[];
    readonly lookup_by_key_api: boolean;
    readonly receipt_field: string | null;
  };
  readonly retry: {
    readonly before_dispatch: RetryBeforeDispatch;
    readonly after_ambiguous_dispatch: RetryAfterAmbiguous;
    readonly reuse_operation_key: boolean;
  };
  readonly compensation: {
    readonly supported: boolean;
    readonly operation: string | null;
    readonly note: string | null;
  };
  readonly evidence: {
    readonly source: EvidenceSource;
    readonly doc_urls: readonly string[];
    /** ISO date, YYYY-MM-DD. */
    readonly last_verified: string;
    readonly fault_tested: boolean;
    readonly fault_test_run: string | null;
  };
  readonly notes?: readonly string[];
}

/** One validation problem. `path` is a JSON path such as `$.idempotency.ttl`. */
export interface ValidationError {
  readonly path: string;
  readonly message: string;
}
