import type { KeyCarrier, ProfileFacts, ReconciliationStrategyName } from "@retrysafe/core";
import type { Profile } from "./types.js";

export interface ProfileFactsOptions {
  /**
   * True when the caller is a RetrySafe-hardened server, which can place the key itself in a
   * header or request parameter.
   */
  readonly hardenedServer?: boolean;
  /**
   * True when the person running the runtime declared how the MCP server receives the key
   * (`--profile tool=file.yaml:carrier=...`), so the runtime sets it on every send itself. The
   * profile describes the provider; this says how the MCP server in front of it is reached. It
   * unlocks http_header and request_param profiles; signed_nonce and none stay uncontrolled.
   */
  readonly declaredKeyCarrier?: boolean;
}

const CORE_STRATEGIES: ReadonlySet<string> = new Set<ReconciliationStrategyName>([
  "replay_same_key",
  "list_scan",
  "lookup_by_token",
  "chain_nonce",
]);

/**
 * Can RetrySafe place the key itself? tool_argument: yes. http_header and request_param: only on a
 * hardened server. signed_nonce (the client signed it already) and none: never.
 */
export function isCarrierControlled(
  carrier: KeyCarrier,
  hardenedServer: boolean,
  declaredKeyCarrier = false,
): boolean {
  switch (carrier) {
    case "tool_argument":
      return true;
    case "http_header":
    case "request_param":
      return hardenedServer || declaredKeyCarrier;
    case "signed_nonce":
    case "none":
      return false;
  }
}

/**
 * Maps a profile onto the slice core's classifier reads. Strategies core cannot run
 * (metadata_search) are left out, so a profile never promises more than the runtime can do.
 */
export function toProfileFacts(profile: Profile, options: ProfileFactsOptions = {}): ProfileFacts {
  const hardened = options.hardenedServer === true;
  const named = [
    ...(profile.reconciliation.primary === null ? [] : [profile.reconciliation.primary.strategy]),
    ...profile.reconciliation.secondary.map((s) => s.strategy),
  ];
  const strategies: ReconciliationStrategyName[] = [];
  for (const name of named) {
    if (CORE_STRATEGIES.has(name) && !strategies.includes(name as ReconciliationStrategyName)) {
      strategies.push(name as ReconciliationStrategyName);
    }
  }
  return {
    trustLevel: profile.trust_level,
    effectClass: profile.effect.class,
    idempotency: {
      supported: profile.idempotency.supported,
      carrier: profile.idempotency.carrier,
      carrierControlled: isCarrierControlled(
        profile.idempotency.carrier,
        hardened,
        options.declaredKeyCarrier === true,
      ),
    },
    reconciliationStrategies: strategies,
  };
}
