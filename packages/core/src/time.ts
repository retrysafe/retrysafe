/**
 * Strict input checks for times and durations. Every date RetrySafe accepts must name its time
 * zone, and every margin or lifetime must be a real, non-negative number. A bad value throws a
 * clear error; nothing ever falls back silently, because a silent fallback here can switch off
 * the check that stops a duplicate.
 */

/**
 * ISO 8601 date and time with seconds optional and a mandatory zone: Z or ±hh:mm. The groups are
 * year, month, day, hour, minute, second, fraction, and the zone.
 */
const ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-](\d{2}):(\d{2}))$/;

function notADate(what: string, value: string): TypeError {
  return new TypeError(`${what} is not a real date and time: ${JSON.stringify(value)}`);
}

/**
 * Parses an ISO 8601 instant to epoch milliseconds. Throws a TypeError for anything without an
 * explicit time zone (such a value would be read as local time) or that is not a real date.
 * "Real" is checked field by field: the written year, month, day, hour, minute and second must
 * come back unchanged from the calendar, so February 30 or the hour 24 are refused instead of
 * being rolled over into the next month or day. Leap seconds are refused too.
 */
export function parseInstant(value: unknown, what: string): number {
  const match = typeof value === "string" ? ISO_INSTANT.exec(value) : null;
  if (typeof value !== "string" || match === null) {
    throw new TypeError(
      `${what} must be an ISO 8601 date and time with a time zone (Z or +hh:mm or -hh:mm), got ${JSON.stringify(value)}`,
    );
  }
  const [year, month, day, hour, minute, second] = [1, 2, 3, 4, 5, 6].map((i) =>
    Number(match[i] ?? "0"),
  ) as [number, number, number, number, number, number];
  const zoneHours = Number(match[9] ?? "0");
  const zoneMinutes = Number(match[10] ?? "0");
  if (zoneHours > 23 || zoneMinutes > 59) throw notADate(what, value);
  // Round trip the written fields through the calendar, in UTC so no local rules apply.
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  calendar.setUTCHours(hour, minute, second, 0);
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day ||
    calendar.getUTCHours() !== hour ||
    calendar.getUTCMinutes() !== minute ||
    calendar.getUTCSeconds() !== second
  ) {
    throw notADate(what, value);
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw notADate(what, value);
  return ms;
}

/** Same check for an optional value: null and undefined pass through unchanged. */
export function checkOptionalInstant<T extends string | null | undefined>(
  value: T,
  what: string,
): T {
  if (value !== null && value !== undefined) parseInstant(value, what);
  return value;
}

/** A margin or lifetime in milliseconds: a finite number, zero or more. Throws a RangeError. */
export function checkDurationMs(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(
      `${what} must be a finite number of milliseconds, zero or more, got ${String(value)}`,
    );
  }
  return value;
}

/** The longest key lifetime RetrySafe accepts: 100 years of 365.25 days. */
export const MAX_KEY_TTL_MS = 100 * 365.25 * 86_400_000;

/**
 * A provider key lifetime in milliseconds: a duration (see `checkDurationMs`) of at most
 * `MAX_KEY_TTL_MS`. Anything longer is a configuration mistake (no provider keeps a key that
 * long, and the end date could not even be written down), so it is refused with a plain message
 * before anything is planned or sent, instead of failing later as an unreadable date error.
 */
export function checkKeyTtlMs(value: unknown, what = "keyTtlMs"): number {
  const ms = checkDurationMs(value, what);
  if (ms > MAX_KEY_TTL_MS) {
    throw new RangeError(
      `${what} is ${ms} milliseconds, more than 100 years. No provider keeps an idempotency key that long; check the idempotency ttl in the Effect Profile.`,
    );
  }
  return ms;
}
