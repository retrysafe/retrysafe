/**
 * What each Resend answer means for an email send (profile resend/emails.send).
 *
 *   200 with a JSON object that has an `id`  success; the receipt is the response's `id`. The
 *                                        `Idempotent-Replayed: true` header (seen in the sandbox
 *                                        run) is recorded, like Stripe's.
 *   200 that is not JSON, or has no `id`  ambiguous: it does not show the email was sent
 *   409 invalid_idempotent_request       the key was used with a different request
 *   409 concurrent_idempotent_requests   the same key is still being processed
 *   400, 401, 403, 404, 422, 429         rejected: Resend did not send it
 *   anything else                        ambiguous
 *
 * Resend's error message text is never used: only its error name, in our own words.
 */
import type { DispatchOutcome } from "@retrysafe/core";
import {
  defaultOutcomeForStatus,
  describeProviderCodes,
  isRecord,
  type ProviderResponse,
  readSuccessBody,
} from "@retrysafe/sdk";

const REJECTED_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 404, 422, 429]);

export function errorName(json: unknown): string | undefined {
  return isRecord(json) && typeof json.name === "string" ? json.name : undefined;
}

/**
 * Our own words for Resend's error: its error name, never its message text. Resend's message is
 * free text and could echo a secret, so it is never passed to the agent or the ledger.
 */
export function errorCodes(json: unknown): string {
  return describeProviderCodes([["error name", errorName(json)]]);
}

export function mapResendResponse(response: ProviderResponse): DispatchOutcome {
  const { status, json } = response;
  if (status >= 200 && status < 300) {
    // Resend always answers a send with `{ "id": ... }`. Anything else is not proof.
    const checked = readSuccessBody(response, "Resend");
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
  if (status === 409) {
    const name = errorName(json);
    if (name === "invalid_idempotent_request") {
      return {
        kind: "key_mismatch",
        error: `Resend says this operation ID was already used for a different email (${errorCodes(json)}).`,
      };
    }
    if (name === "concurrent_idempotent_requests") {
      return {
        kind: "key_in_progress",
        error: `Resend says another request with this operation ID is still being processed (${errorCodes(json)}).`,
      };
    }
    return {
      kind: "ambiguous",
      error: "Resend answered 409 with an error this server does not recognise.",
    };
  }
  if (REJECTED_STATUSES.has(status)) {
    return {
      kind: "rejected",
      error: `Resend did not send the email (status ${status}, ${errorCodes(json)}).`,
      result: null,
    };
  }
  return defaultOutcomeForStatus(response);
}
