/**
 * What each Stripe answer means for a POST (profiles stripe/refunds.create and
 * stripe/payment_intents.create).
 *
 *   2xx with a JSON object that has an `id`  success; the receipt is the response's `id`. The
 *                                        `Idempotent-Replayed: true` header is recorded.
 *   2xx that is not JSON, or has no `id`   ambiguous: it does not show the action happened
 *   400 with error type idempotency_error  the key was used with different parameters
 *
 * Stripe's error message text is never used: only its error type and code, in our own words.
 *   409                                  the same key is still being processed
 *   401, 429, other 4xx                  rejected: Stripe does not cache these, nothing happened
 *   500                                  ambiguous: Stripe replays a cached 500 as a 500
 *   other 5xx, anything unexpected       ambiguous
 */
import type { DispatchOutcome } from "@retrysafe/core";
import {
  defaultOutcomeForStatus,
  describeProviderCodes,
  isRecord,
  type ProviderResponse,
  readSuccessBody,
} from "@retrysafe/sdk";

export function stripeErrorType(json: unknown): string | undefined {
  if (!isRecord(json) || !isRecord(json.error)) return undefined;
  return typeof json.error.type === "string" ? json.error.type : undefined;
}

/**
 * Our own words for Stripe's error: its error type and code, never its message text. Stripe's
 * message is free text and could echo a secret, so it is never passed to the agent or the ledger.
 */
export function stripeErrorCodes(json: unknown): string {
  const error = isRecord(json) && isRecord(json.error) ? json.error : {};
  return describeProviderCodes([
    ["error type", error.type],
    ["code", error.code],
  ]);
}

export function mapStripeResponse(response: ProviderResponse): DispatchOutcome {
  const { status, json } = response;
  if (status >= 200 && status < 300) {
    // Stripe always answers a create with the new object and its id. Anything else is not proof.
    const checked = readSuccessBody(response, "Stripe");
    if (!checked.ok) return checked.outcome;
    return {
      kind: "success",
      result: {
        object: checked.body,
        idempotent_replayed: response.headers["idempotent-replayed"]?.toLowerCase() === "true",
      },
      receipt: { field: "id", value: checked.receipt, observedAt: new Date().toISOString() },
    };
  }
  if (status === 400 && stripeErrorType(json) === "idempotency_error") {
    return {
      kind: "key_mismatch",
      error: `Stripe says this operation ID was already used for a request with different details (${stripeErrorCodes(json)}).`,
    };
  }
  if (status === 409) {
    return {
      kind: "key_in_progress",
      error: `Stripe says another request with this operation ID is still being processed (${stripeErrorCodes(json)}).`,
    };
  }
  if (status === 500) {
    return {
      kind: "ambiguous",
      error:
        "Stripe answered 500. Stripe replays a stored 500 as a 500, so this does not say whether the action happened.",
    };
  }
  if (status >= 400 && status < 500) {
    return {
      kind: "rejected",
      error: `Stripe did not do it (status ${status}, ${stripeErrorCodes(json)}).`,
      result: null,
    };
  }
  return defaultOutcomeForStatus(response);
}
