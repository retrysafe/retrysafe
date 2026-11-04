import { describe, expect, it } from "vitest";
import { resendDecision } from "../src/resend.js";
import { checkDurationMs, parseInstant } from "../src/time.js";

const T0 = Date.parse("2026-10-11T12:00:00.000Z");
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const MARGIN = 300_000;

const record = (keyLifetimeEnd: string | null, firstSentAt: string | null = iso(T0)) => ({
  firstSentAt,
  keyLifetimeEnd,
  updatedAt: iso(T0),
});

describe("resendDecision", () => {
  it("allows a re-send strictly before the key lifetime end minus the margin", () => {
    const r = record(iso(T0 + 24 * HOUR));
    expect(resendDecision({ record: r, nowMs: T0 + HOUR, marginMs: MARGIN }).allowed).toBe(true);
    expect(
      resendDecision({ record: r, nowMs: T0 + 24 * HOUR - MARGIN - 1, marginMs: MARGIN }).allowed,
    ).toBe(true);
    expect(
      resendDecision({ record: r, nowMs: T0 + 24 * HOUR - MARGIN, marginMs: MARGIN }).allowed,
    ).toBe(false);
  });

  it("never allows a re-send without a key lifetime recorded at the first send", () => {
    for (const r of [record(null), record(iso(T0 + 24 * HOUR), null)]) {
      expect(resendDecision({ record: r, nowMs: T0 + 1, marginMs: 0 })).toEqual({
        allowed: false,
        reason: "no provider key lifetime was recorded at the first send",
      });
    }
  });

  it("refuses when the clock reads earlier than the first send or the last write", () => {
    const r = { ...record(iso(T0 + 24 * HOUR)), updatedAt: iso(T0 + 2 * HOUR) };
    const before = resendDecision({ record: r, nowMs: T0 - 1, marginMs: MARGIN });
    expect(before).toMatchObject({ allowed: false });
    expect(before.allowed ? "" : before.reason).toContain("earlier than the first send");
    const between = resendDecision({ record: r, nowMs: T0 + HOUR, marginMs: MARGIN });
    expect(between.allowed ? "" : between.reason).toContain("earlier than the last ledger write");
  });

  it("uses the larger of wall-clock and monotonic elapsed time", () => {
    const r = record(iso(T0 + 24 * HOUR));
    // The wall clock says 23 hours; the monotonic clock knows 25 hours really passed.
    expect(
      resendDecision({
        record: r,
        nowMs: T0 + 23 * HOUR,
        marginMs: MARGIN,
        monotonicElapsedMs: 25 * HOUR,
      }).allowed,
    ).toBe(false);
    // A paused monotonic clock (laptop asleep) never shortens the wall-clock measurement.
    expect(
      resendDecision({
        record: r,
        nowMs: T0 + 25 * HOUR,
        marginMs: MARGIN,
        monotonicElapsedMs: HOUR,
      }).allowed,
    ).toBe(false);
    expect(
      resendDecision({
        record: r,
        nowMs: T0 + HOUR,
        marginMs: MARGIN,
        monotonicElapsedMs: Number.NaN,
      }).allowed,
    ).toBe(false);
  });

  it("rejects a bad margin and an unreadable clock", () => {
    const r = record(iso(T0 + 24 * HOUR));
    expect(() => resendDecision({ record: r, nowMs: T0, marginMs: Number.NaN })).toThrow(
      RangeError,
    );
    expect(() => resendDecision({ record: r, nowMs: T0, marginMs: -1 })).toThrow(RangeError);
    expect(resendDecision({ record: r, nowMs: Number.NaN, marginMs: 0 }).allowed).toBe(false);
  });

  it("throws on a stored time with no time zone instead of guessing", () => {
    expect(() =>
      resendDecision({ record: record("2026-10-12T12:00:00"), nowMs: T0, marginMs: 0 }),
    ).toThrow(TypeError);
  });
});

describe("parseInstant and checkDurationMs", () => {
  it("accepts ISO 8601 times that name their zone", () => {
    expect(parseInstant("2026-10-11T12:00:00.000Z", "t")).toBe(T0);
    expect(parseInstant("2026-10-11T14:00:00+02:00", "t")).toBe(T0);
    expect(parseInstant("2026-10-11T07:00-05:00", "t")).toBe(T0);
  });

  it.each([
    "2026-10-11T12:00:00",
    "2026-10-11",
    "2026-10-11 12:00:00Z",
    "2026-10-11T12:00:00+0200",
    "2026-10-11T12:00:00z",
    "Sun, 11 Oct 2026 12:00:00 GMT",
    "2026-13-40T99:00:00Z",
  ])("rejects %s", (value) => {
    expect(() => parseInstant(value, "t")).toThrow(TypeError);
  });

  it("rejects durations that are not finite or are below zero", () => {
    expect(checkDurationMs(0, "d")).toBe(0);
    for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY, "5" as unknown as number]) {
      expect(() => checkDurationMs(bad, "d")).toThrow(RangeError);
    }
  });
});
