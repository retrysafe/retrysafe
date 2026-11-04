import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Classification,
  createGuard,
  type DispatchOutcome,
  defaultLedgerPath,
  NOTE_PLACEHOLDER,
  openLedger,
} from "@retrysafe/core";
import { describe, expect, it } from "vitest";
import { opsList, opsResolve } from "../src/index.js";

const T0 = Date.parse("2026-10-12T12:00:00.000Z");
const failClosed: Classification = {
  mutating: true,
  effectClass: "reversible",
  policy: "fail_closed",
  carrier: "none",
  source: "default",
  trustLevel: "UNKNOWN",
};
const lost: DispatchOutcome = { kind: "ambiguous", error: "lost" };

interface Setup {
  readonly path: string;
  readonly sends: () => number;
  readonly uncertainId: string;
  readonly confirmedId: string;
}

/** A ledger with one UNCERTAIN charge and one CONFIRMED charge. */
async function setup(path = join(mkdtempSync(join(tmpdir(), "retrysafe-resolve-")), "ledger.db")) {
  const ledger = openLedger(path);
  const guard = createGuard({ ledger, serverId: "srv", clock: () => new Date(T0) });
  let sends = 0;
  const run = (args: Record<string, unknown>, outcome: DispatchOutcome) =>
    guard.execute({
      toolName: "create_charge",
      args,
      classification: failClosed,
      dispatch: async () => {
        sends += 1;
        return outcome;
      },
    });
  const uncertain = await run({ amount: 1 }, lost);
  const confirmed = await run({ amount: 2 }, { kind: "success", result: {}, receipt: null });
  ledger.close();
  const made: Setup = {
    path,
    sends: () => sends,
    uncertainId: uncertain.operationId,
    confirmedId: confirmed.operationId,
  };
  return made;
}

const resolve = (
  path: string,
  operationId: string,
  resolution: "confirmed" | "not_executed",
  note: string | null = "checked the dashboard",
) =>
  opsResolve(
    { operationId, resolution, note: note ?? undefined, ledger: path, serverId: undefined },
    "/",
    new Date(T0 + 60_000),
    {},
    "alice",
  );

describe("retrysafe ops resolve", () => {
  it("C01 records what a person found with their note, their user name and the time, and says nothing was sent", async () => {
    const made = await setup();
    const sendsBefore = made.sends();
    const result = resolve(made.path, made.uncertainId, "confirmed");
    expect(result.exitCode).toBe(0);
    expect(result.out).toContain("happened (confirmed by hand)");
    expect(result.out).toContain("Note: checked the dashboard");
    expect(result.out).toContain("Resolved by alice at 2026-10-12T12:01:00.000Z");
    expect(result.out).toContain("Nothing was sent");
    expect(made.sends()).toBe(sendsBefore);
    const ledger = openLedger(made.path, { readOnly: true });
    try {
      expect(ledger.get(made.uncertainId)?.manualResolution).toEqual({
        resolution: "confirmed",
        note: "checked the dashboard",
        by: "alice",
        at: "2026-10-12T12:01:00.000Z",
        ranBy: "script",
      });
    } finally {
      ledger.close();
    }
  });

  it("C02 not executed says a retry sends it once", async () => {
    const made = await setup();
    const result = resolve(made.path, made.uncertainId, "not_executed");
    expect(result.exitCode).toBe(0);
    expect(result.out).toContain("did not happen (resolved by hand)");
    expect(result.out).toContain("sends it once");
  });

  it("C03 refuses a missing or blank note, and changes nothing", async () => {
    const made = await setup();
    for (const note of [null, "", "   "]) {
      const result = resolve(made.path, made.uncertainId, "confirmed", note);
      expect(result.exitCode).toBe(1);
      expect(result.err).toContain("A note is required");
      expect(result.err).toContain("Nothing was changed");
    }
    const ledger = openLedger(made.path, { readOnly: true });
    try {
      expect(ledger.get(made.uncertainId)?.state).toBe("UNCERTAIN");
    } finally {
      ledger.close();
    }
  });

  it("C03b refuses the placeholder note from the printed command, old and new, and changes nothing", async () => {
    const made = await setup();
    const sendsBefore = made.sends();
    for (const note of [
      NOTE_PLACEHOLDER,
      "<describe what you checked with the provider>",
      "describe what you checked with the provider",
      "  <Describe What You Checked With The Provider>  ",
      "what you checked",
      "What you checked",
      "<fill this in>",
    ]) {
      const result = resolve(made.path, made.uncertainId, "confirmed", note);
      expect(result.exitCode).toBe(1);
      expect(result.err).toContain("still the placeholder");
      expect(result.err).toContain("Nothing was changed");
    }
    expect(made.sends()).toBe(sendsBefore);
    const ledger = openLedger(made.path, { readOnly: true });
    try {
      expect(ledger.get(made.uncertainId)?.state).toBe("UNCERTAIN");
      expect(ledger.get(made.uncertainId)?.manualResolution ?? null).toBeNull();
    } finally {
      ledger.close();
    }
    // A real note that mentions the words is fine.
    const real = resolve(
      made.path,
      made.uncertainId,
      "confirmed",
      "what you checked: the Stripe dashboard shows refund re_1",
    );
    expect(real.exitCode).toBe(0);
  });

  it("C03c refuses stand-in notes and notes under 12 characters, and changes nothing", async () => {
    const made = await setup();
    const sendsBefore = made.sends();
    for (const note of ["todo", "TBD.", "n/a", "none", "x", "test"]) {
      const result = resolve(made.path, made.uncertainId, "confirmed", note);
      expect(result.exitCode, note).toBe(1);
      expect(result.err).toContain("still the placeholder");
      expect(result.err).toContain("Nothing was changed");
    }
    for (const note of ["ok", "checked", "no refund", "!!done!!"]) {
      const result = resolve(made.path, made.uncertainId, "confirmed", note);
      expect(result.exitCode, note).toBe(1);
      expect(result.err).toContain("too short");
      expect(result.err).toContain("Nothing was changed");
    }
    expect(made.sends()).toBe(sendsBefore);
    const ledger = openLedger(made.path, { readOnly: true });
    try {
      expect(ledger.get(made.uncertainId)?.state).toBe("UNCERTAIN");
      expect(ledger.get(made.uncertainId)?.manualResolution ?? null).toBeNull();
    } finally {
      ledger.close();
    }
  });

  it("C04 refuses an unknown operation ID", async () => {
    const made = await setup();
    const result = resolve(made.path, "01NOSUCHOPERATION", "confirmed");
    expect(result.exitCode).toBe(1);
    expect(result.err).toContain("There is no operation 01NOSUCHOPERATION");
    expect(result.err).toContain("retrysafe ops list");
  });

  it("C05 refuses an outcome that is already known, and a second resolve", async () => {
    const made = await setup();
    const known = resolve(made.path, made.confirmedId, "not_executed");
    expect(known.exitCode).toBe(1);
    expect(known.err).toContain("already happened");
    expect(known.err).toContain("Nothing was changed");

    expect(resolve(made.path, made.uncertainId, "confirmed").exitCode).toBe(0);
    const again = resolve(made.path, made.uncertainId, "not_executed");
    expect(again.exitCode).toBe(1);
    expect(again.err).toContain("already resolved by hand as happened, by alice");
  });

  it("C06 refuses when there is no ledger, and finds a server's own record by --server-id", async () => {
    const missing = resolve(join(tmpdir(), "retrysafe-no-such", "ledger.db"), "x", "confirmed");
    expect(missing.exitCode).toBe(1);
    expect(missing.err).toContain("No ledger found");

    const state = mkdtempSync(join(tmpdir(), "retrysafe-state-"));
    const env = { XDG_STATE_HOME: state };
    const path = defaultLedgerPath("stripe-test", { env });
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(state, "retrysafe"), { recursive: true });
    const made = await setup(path);
    const result = opsResolve(
      {
        operationId: made.uncertainId,
        resolution: "confirmed",
        note: "checked the dashboard ok",
        ledger: undefined,
        serverId: "stripe-test",
      },
      "/",
      new Date(T0),
      env,
      "bob",
    );
    expect(result.exitCode).toBe(0);
  });

  it("C07 ops list shows a hand resolution in plain words", async () => {
    const made = await setup();
    resolve(made.path, made.uncertainId, "not_executed");
    const shown = opsList(
      { ledger: made.path, serverId: undefined, state: undefined },
      "/",
      new Date(T0),
      {},
    );
    expect(shown.out).toContain(
      "did not happen (resolved by hand); a retry with the same operation ID sends it once",
    );
    expect(shown.out).toContain("RECONCILED(not_executed, by hand)");
  });
});
