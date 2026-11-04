/**
 * The names a repeat key goes by. One list for the whole harness: the stand-in provider records a
 * key from any of these headers or body fields, and the repeat check reads that record. Header
 * names are lower case. Add a name here, never in a second list elsewhere.
 *
 * Only names a service documents (or the plain Idempotency-Key family) are listed. A request or
 * trace id that a client sends only to follow a call through logs is not a repeat key and is not
 * listed.
 */

/** Headers that carry a repeat key, lower case. */
export const IDEMPOTENCY_KEY_HEADERS: readonly string[] = [
  "idempotency-key",
  "x-idempotency-key",
  "idempotency-token",
  "x-idempotency-token",
  // PayPal
  "paypal-request-id",
  // Klarna
  "klarna-idempotency-key",
  // Wise
  "x-idempotence-uuid",
  // Checkout.com
  "cko-idempotency-key",
  // Amazon Pay
  "x-amz-pay-idempotency-key",
  // Twilio
  "i-twilio-idempotency-token",
];

/** A body (or form) field that carries a repeat key: idempotency_key, idempotencyKey, Idempotency-Key. */
export const IDEMPOTENCY_KEY_FIELD = /^idempotency[_-]?(key|token)$/i;

/** Other body fields a service documents as its repeat key, lower case. */
export const IDEMPOTENCY_KEY_FIELDS_EXTRA: readonly string[] = [
  // Wise: a transfer's own repeat key
  "customertransactionid",
  "x-idempotence-uuid",
];

/** The tool argument an MCP tool takes its key in, as the harness guesses it from a schema. */
export const TOOL_KEY_ARGUMENT = /^idempotency[_-]?key$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isKeyField(name: string): boolean {
  return (
    IDEMPOTENCY_KEY_FIELD.test(name) || IDEMPOTENCY_KEY_FIELDS_EXTRA.includes(name.toLowerCase())
  );
}

function fromValue(value: unknown): string | null {
  if (typeof value === "string" && value !== "") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

/**
 * The repeat key a request carries: the first of the known headers (lower-cased names; a
 * profile's own header goes first through `extraHeaders`), then a top-level field of its JSON
 * body or form body. `null` when it carries none.
 */
export function findRepeatKey(
  headers: Readonly<Record<string, string>>,
  json: unknown,
  form: URLSearchParams | undefined,
  extraHeaders: readonly string[] = [],
): string | null {
  for (const name of [...extraHeaders, ...IDEMPOTENCY_KEY_HEADERS]) {
    const value = headers[name];
    if (value !== undefined && value !== "") return value;
  }
  if (isRecord(json)) {
    for (const [name, value] of Object.entries(json)) {
      if (!isKeyField(name)) continue;
      const found = fromValue(value);
      if (found !== null) return found;
    }
  }
  if (form !== undefined) {
    for (const [name, value] of form.entries()) {
      if (isKeyField(name) && value !== "") return value;
    }
  }
  return null;
}
