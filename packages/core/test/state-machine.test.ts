import { describe, expect, it } from "vitest";
import { ALL_STATES, canTransition, transition } from "../src/state-machine.js";
import type { OperationState, ReconciledOutcome } from "../src/types.js";
import { RetrySafeError } from "../src/types.js";

const OUTCOMES: readonly ReconciledOutcome[] = ["confirmed", "not_executed", "unresolved"];

/** Every legal transition, written out by hand from the state machine's documented transitions plus the documented additions. */
const LEGAL = new Set([
  "PLANNED->DISPATCHED",
  "PLANNED->FAILED_SAFE",
  "DISPATCHED->CONFIRMED",
  "DISPATCHED->FAILED_SAFE",
  "DISPATCHED->UNCERTAIN",
  "CONFIRMED->COMPENSATED",
  "FAILED_SAFE->DISPATCHED",
  "UNCERTAIN->RECONCILING",
  "UNCERTAIN->RECONCILED(unresolved)",
  "RECONCILING->RECONCILED(confirmed)",
  "RECONCILING->RECONCILED(not_executed)",
  "RECONCILING->RECONCILED(unresolved)",
  "RECONCILING->UNCERTAIN",
  "RECONCILED(not_executed)->DISPATCHED",
  "RECONCILED(confirmed)->COMPENSATED",
]);

/**
 * Every legal move for a person resolving by hand, written out by hand. These exist only with
 * `manual` set, and only to confirmed or not executed.
 */
const LEGAL_MANUAL = new Set([
  "UNCERTAIN->RECONCILED(confirmed)",
  "UNCERTAIN->RECONCILED(not_executed)",
  "FAILED_SAFE->RECONCILED(confirmed)",
  "FAILED_SAFE->RECONCILED(not_executed)",
  "RECONCILED(unresolved)->RECONCILED(confirmed)",
  "RECONCILED(unresolved)->RECONCILED(not_executed)",
  "RECONCILED(not_executed)->RECONCILED(confirmed)",
  "RECONCILED(not_executed)->RECONCILED(not_executed)",
]);

function label(s: OperationState, o: ReconciledOutcome | null | undefined): string {
  return s === "RECONCILED" && o ? `${s}(${o})` : s;
}

/** Every (from, fromOutcome) pair the ledger can actually hold. */
type From = [OperationState, ReconciledOutcome | null];
const FROMS: From[] = ALL_STATES.flatMap((s): From[] =>
  s === "RECONCILED" ? OUTCOMES.map((o): From => [s, o]) : [[s, null]],
);

describe("state machine", () => {
  it("allows exactly the documented transitions (exhaustive)", () => {
    const allowed: string[] = [];
    for (const [from, fromOutcome] of FROMS) {
      for (const to of ALL_STATES) {
        for (const outcome of [undefined, ...OUTCOMES]) {
          if (canTransition(from, fromOutcome, to, outcome)) {
            allowed.push(`${label(from, fromOutcome)}->${label(to, outcome)}`);
          }
        }
      }
    }
    expect(new Set(allowed)).toEqual(LEGAL);
    expect(allowed).toHaveLength(LEGAL.size);
  });

  it("allows exactly the documented moves for a person resolving by hand (exhaustive)", () => {
    const allowed: string[] = [];
    for (const [from, fromOutcome] of FROMS) {
      for (const to of ALL_STATES) {
        for (const outcome of [undefined, ...OUTCOMES]) {
          if (canTransition(from, fromOutcome, to, outcome, true)) {
            allowed.push(`${label(from, fromOutcome)}->${label(to, outcome)}`);
          }
        }
      }
    }
    expect(new Set(allowed)).toEqual(LEGAL_MANUAL);
    expect(allowed).toHaveLength(LEGAL_MANUAL.size);
  });

  it("keeps the hand-only moves out of the automatic table", () => {
    for (const move of LEGAL_MANUAL) expect(LEGAL.has(move)).toBe(false);
    expect(canTransition("FAILED_SAFE", null, "RECONCILED", "confirmed")).toBe(false);
    expect(canTransition("RECONCILED", "unresolved", "RECONCILED", "confirmed")).toBe(false);
    expect(canTransition("UNCERTAIN", null, "RECONCILED", "confirmed")).toBe(false);
  });

  it("records a hand resolution as an event and does not change the attempt", () => {
    const e = transition({
      operationId: "op1",
      from: "UNCERTAIN",
      fromOutcome: null,
      to: "RECONCILED",
      outcome: "not_executed",
      attempt: 2,
      reason: "resolved by hand",
      at: "2026-10-12T00:00:00.000Z",
      manual: true,
    });
    expect(e).toMatchObject({
      from: "UNCERTAIN",
      to: "RECONCILED",
      outcome: "not_executed",
      attempt: 2,
    });
    expect(() =>
      transition({
        operationId: "op1",
        from: "UNCERTAIN",
        fromOutcome: null,
        to: "RECONCILED",
        outcome: "not_executed",
        attempt: 2,
        reason: "no manual flag",
      }),
    ).toThrow(RetrySafeError);
  });

  it("throws retrysafe.illegal_transition on an illegal move", () => {
    const attempt = () =>
      transition({
        operationId: "op1",
        from: "UNCERTAIN",
        fromOutcome: null,
        to: "DISPATCHED",
        attempt: 1,
        reason: "blind retry",
      });
    expect(attempt).toThrow(RetrySafeError);
    expect(attempt).toThrow(/UNCERTAIN -> DISPATCHED/);
  });

  it("never lets UNCERTAIN or RECONCILED(unresolved) re-dispatch", () => {
    expect(canTransition("UNCERTAIN", null, "DISPATCHED")).toBe(false);
    expect(canTransition("RECONCILED", "unresolved", "DISPATCHED")).toBe(false);
    expect(canTransition("RECONCILED", "confirmed", "DISPATCHED")).toBe(false);
  });

  it("emits an event and increments attempt on dispatch only", () => {
    const e = transition({
      operationId: "op1",
      from: "PLANNED",
      fromOutcome: null,
      to: "DISPATCHED",
      attempt: 0,
      reason: "dispatch",
      at: "2026-10-11T00:00:00.000Z",
    });
    expect(e).toEqual({
      operationId: "op1",
      from: "PLANNED",
      to: "DISPATCHED",
      outcome: null,
      attempt: 1,
      at: "2026-10-11T00:00:00.000Z",
      reason: "dispatch",
    });
    const r = transition({
      operationId: "op1",
      from: "RECONCILING",
      fromOutcome: null,
      to: "RECONCILED",
      outcome: "confirmed",
      attempt: 1,
      reason: "replay returned original id",
    });
    expect(r.attempt).toBe(1);
    expect(r.outcome).toBe("confirmed");
  });
});
