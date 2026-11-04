const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const DURATION = /^([1-9][0-9]*)(ms|s|m|h|d)$/;

/**
 * Milliseconds for a duration string such as "60s" or "24h".
 * Returns null for null, undefined, the literal "ttl" (the caller resolves it against the key
 * lifetime) and anything malformed. null always means "no usable number": callers must treat it
 * as "no deadline known", which fails closed.
 */
export function parseDuration(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const match = DURATION.exec(value);
  if (match === null) return null;
  const amount = Number(match[1]);
  const unit = match[2] as keyof typeof UNIT_MS;
  const ms = amount * UNIT_MS[unit];
  return Number.isSafeInteger(ms) ? ms : null;
}

export function isDuration(value: unknown): value is string {
  return typeof value === "string" && parseDuration(value) !== null;
}
