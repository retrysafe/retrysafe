/**
 * The one reader of a caller's operation ID. Both runtimes, the hardened server kit and the
 * hardened servers all call `readOperationId`; nothing else parses an operation ID out of a call.
 *
 * An operation ID can be given in up to three places:
 * - a tool argument, when the call has one that carries the ID (`argument`);
 * - RetrySafe's own `_meta` key, `com.retrysafe/operation`, as its `id`;
 * - `_meta.idempotencyKey` (SEP-3182's name).
 *
 * The rules, in this order:
 * - (a) A value that is not text, in any place, is refused: a number, true or false, a list or an
 *   object. An empty string or null counts as no value.
 * - (b) Two or more different IDs across the places are refused.
 * - (c) An ID that breaks the format (1 to 255 visible characters, no spaces) is refused.
 * - (d) Otherwise the one ID given, or none.
 *
 * Refusing instead of choosing is the point: picking one of two IDs, or reading a number as some
 * text, could send the action again under an ID it was never sent under, which can do it twice.
 * The words for every refusal are core's own (`operationIdRefusalText`).
 */
/** The `_meta` key RetrySafe uses for operation identity. */
export const OPERATION_META_KEY = "com.retrysafe/operation";

/** Longest operation ID accepted (Stripe takes 255 characters, Resend 256). */
export const MAX_OPERATION_ID_LENGTH = 255;

/** Visible ASCII only: no spaces, no control characters. */
const OPERATION_ID_PATTERN = /^[\x21-\x7e]+$/;

/** Why an operation ID was refused. */
export type OperationIdRefusalReason = "not_text" | "different_ids" | "bad_format";

export interface OperationIdRefusal {
  readonly kind: "refused";
  readonly reason: OperationIdRefusalReason;
  /**
   * Every value given as an operation ID, in place order (argument, RetrySafe's `_meta` key,
   * `idempotencyKey`), each distinct value once, exactly as given. None of them is "the" ID.
   */
  readonly givenIds: readonly unknown[];
}

export type OperationIdReading =
  | { readonly kind: "id"; readonly operationId: string }
  | { readonly kind: "none" }
  | OperationIdRefusal;

export interface OperationIdSources {
  /** The tool argument that carries the ID, when the call has one. */
  readonly argument?: { readonly name: string; readonly value: unknown };
  /** The call's `_meta`, or an empty object. */
  readonly meta: Readonly<Record<string, unknown>>;
}

/** True for a value that counts as "no ID here": absent, null or empty text. */
export function isAbsentOperationId(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

/** True for text that fits the format: 1 to 255 visible characters, no spaces. */
export function isWellFormedOperationId(value: string): boolean {
  return (
    value.length > 0 && value.length <= MAX_OPERATION_ID_LENGTH && OPERATION_ID_PATTERN.test(value)
  );
}

/**
 * The value in RetrySafe's own `_meta` key. Normally an object with an `id`. Anything else that
 * is not empty (text, a number, a list) is taken as given in that place, so it is either used as
 * the ID or refused: never silently ignored.
 */
function ownMetaValue(meta: Readonly<Record<string, unknown>>): unknown {
  const own = meta[OPERATION_META_KEY];
  if (typeof own === "object" && own !== null && !Array.isArray(own)) {
    return (own as Record<string, unknown>).id;
  }
  return own;
}

/** The caller's operation ID, none, or why the call must be refused before anything is sent. */
export function readOperationId(sources: OperationIdSources): OperationIdReading {
  const values: unknown[] = [];
  if (sources.argument !== undefined) values.push(sources.argument.value);
  values.push(ownMetaValue(sources.meta));
  values.push(sources.meta.idempotencyKey);
  const given: unknown[] = [];
  for (const value of values) {
    if (!isAbsentOperationId(value) && !given.includes(value)) given.push(value);
  }
  if (given.some((value) => typeof value !== "string")) {
    return { kind: "refused", reason: "not_text", givenIds: given };
  }
  if (given.length > 1) return { kind: "refused", reason: "different_ids", givenIds: given };
  const only = given[0];
  if (typeof only !== "string") return { kind: "none" };
  if (!isWellFormedOperationId(only)) {
    return { kind: "refused", reason: "bad_format", givenIds: given };
  }
  return { kind: "id", operationId: only };
}
