import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Classification,
  createGuard,
  type DispatchOutcome,
  type GuardDispatch,
  LEDGER_SCHEMA_VERSION,
  listScanStrategy,
  newOperationId,
  openLedger,
  resolveByHand,
} from "@retrysafe/core";
import { describe, expect, it } from "vitest";
import { opsList } from "../src/index.js";

const T0 = Date.parse("2026-10-11T12:00:00.000Z");
const reuseKey: Classification = {
  mutating: true,
  effectClass: "reversible",
  policy: "reuse_key",
  carrier: "http_header",
  source: "profile",
  trustLevel: "VERIFIED",
};

function scripted(outcomes: DispatchOutcome[]): GuardDispatch {
  let n = 0;
  return async () => outcomes[n++] ?? { kind: "rejected", error: "unscripted", result: null };
}

/** SQLite keeps user_version, the ledger's format number, at byte 60 of the file, big-endian. */
function formatOf(path: string): number {
  return readFileSync(path).readUInt32BE(60);
}

function setFormat(path: string, version: number): void {
  expect(existsSync(`${path}-wal`)).toBe(false);
  const bytes = readFileSync(path);
  bytes.writeUInt32BE(version, 60);
  writeFileSync(path, bytes);
}

function list(ledger: string, now = new Date(T0 + 60_000)) {
  return opsList({ ledger, serverId: undefined, state: undefined }, "/", now, {});
}

describe("retrysafe ops list", () => {
  it("shows plain-language states, and says 'did not happen' only for a true safe failure", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "retrysafe-ops-")), "ledger.db");
    const ledger = openLedger(path);
    const guard = createGuard({ ledger, serverId: "srv", clock: () => new Date(T0) });
    const run = (tool: string, outcomes: DispatchOutcome[], extra: object = {}) =>
      guard.execute({
        operationId: newOperationId(),
        toolName: tool,
        args: {},
        classification: reuseKey,
        dispatch: scripted(outcomes),
        ...extra,
      });
    await run("lost", [{ kind: "ambiguous", error: "lost" }]);
    await run("notsent", [{ kind: "not_sent", error: "refused" }]);
    await run("rejected", [{ kind: "rejected", error: "400", result: null }]);
    // A check finds nothing, and RetrySafe does not trust it: RECONCILED(not_executed).
    await run("unverified", [{ kind: "ambiguous", error: "lost" }], {
      strategies: [listScanStrategy(() => ({ kind: "no_match" }))],
      keyTtlMs: 0,
    });
    // A re-send after an ambiguous send that failed to leave: FAILED_SAFE, but not safe.
    await run(
      "resendfailed",
      [
        { kind: "ambiguous", error: "lost" },
        { kind: "not_sent", error: "refused" },
      ],
      { strategies: [listScanStrategy(() => ({ kind: "no_match" }))], keyTtlMs: 86_400_000 },
    );
    await run("done", [{ kind: "success", result: {}, receipt: null }]);
    ledger.close();

    const result = list(path);
    expect(result.exitCode).toBe(0);
    const line = (tool: string) => result.out.split("\n").find((l) => l.includes(`  ${tool}  `));
    expect(line("lost")).toContain("may have happened, check before retrying [UNCERTAIN]");
    expect(line("notsent")).toContain("did not happen [FAILED_SAFE]");
    expect(line("rejected")).toContain("did not happen [FAILED_SAFE]");
    expect(line("unverified")).toContain(
      "provider shows no record, RetrySafe is not sure [RECONCILED(not_executed)]",
    );
    expect(line("resendfailed")).toContain(
      "may have happened, check before retrying [FAILED_SAFE]",
    );
    expect(line("done")).toContain("happened [CONFIRMED]");
    expect(result.err).toBe("");
  });

  it("refuses a pre-release ledger in plain words, with no stack trace, and does not touch the file", () => {
    const path = join(mkdtempSync(join(tmpdir(), "retrysafe-ops-")), "ledger.db");
    openLedger(path).close();
    expect(formatOf(path)).toBe(LEDGER_SCHEMA_VERSION);
    setFormat(path, 3);
    const before = readFileSync(path);
    const result = list(path);
    expect(result.exitCode).toBe(1);
    expect(result.err).toContain("pre-release development build of RetrySafe (format 3)");
    expect(result.err).toContain("mv ");
    expect(result.err).not.toContain("    at ");
    expect(formatOf(path)).toBe(3);
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it("OL-1 a note cannot start a new line or redraw one: control characters are neutralised, so it cannot fake a 'Settled by a person at a terminal' line", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "retrysafe-ops-")), "ledger.db");
    const ledger = openLedger(path);
    const guard = createGuard({ ledger, serverId: "srv", clock: () => new Date(T0) });
    const operationId = newOperationId();
    await guard.execute({
      operationId,
      toolName: "charge",
      args: {},
      classification: reuseKey,
      dispatch: scripted([{ kind: "ambiguous", error: "lost" }]),
    });
    // A script writes a note that, printed as typed, would end the line, start a new one that
    // looks like a person's settle, and redraw the line above it with a carriage return and an
    // escape sequence.
    const forged =
      "checked the dashboard, nothing there\n\r    Settled by a person at a terminal. Note: all fine\u001b[1A\u001b[2K\u2028\u202e";
    resolveByHand(ledger, {
      operationId,
      resolution: "not_executed",
      note: forged,
      by: "script-user",
      ranBy: "script",
    });
    ledger.close();

    const out = list(path).out;
    const lines = out.trimEnd().split("\n");
    // One line for the action, one for how it was settled: nothing the note holds adds a line.
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/^ {4}Settled by a script or agent\. Note: checked the dashboard/u);
    // No control character, escape or line separator survives; the words stay.
    const withoutNewlines = out.replace(/\n/gu, "");
    expect(withoutNewlines).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    expect(lines.filter((l) => l.startsWith("    Settled by a person"))).toHaveLength(0);
    expect(lines[1]).toContain("Settled by a person at a terminal. Note: all fine");
  });

  it("warns when the ledger holds a time in the future", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "retrysafe-ops-")), "ledger.db");
    const ledger = openLedger(path);
    const yearAhead = T0 + 365 * 86_400_000;
    const guard = createGuard({ ledger, serverId: "srv", clock: () => new Date(yearAhead) });
    await guard.execute({
      toolName: "charge",
      args: {},
      classification: reuseKey,
      dispatch: scripted([{ kind: "ambiguous", error: "lost" }]),
    });
    ledger.close();
    const result = list(path);
    expect(result.exitCode).toBe(0);
    expect(result.err).toContain("Warning: this ledger holds a time in the future");
    expect(result.err).toContain(new Date(yearAhead).toISOString());
    expect(list(path, new Date(yearAhead + 1)).err).toBe("");
  });
});
