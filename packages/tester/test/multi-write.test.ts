import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildReport,
  type HarnessResult,
  renderMarkdown,
  renderTextSummary,
  runHarness,
  stateFileProviderAdapter,
} from "../src/index.ts";

const SLOW = 120_000;
const SERVER = fileURLToPath(new URL("./fixtures/multi-write-server.mjs", import.meta.url));

/** Run the harness against the multi-write stand-in server. */
async function run(settings: Record<string, string>): Promise<HarnessResult> {
  const dir = mkdtempSync(join(tmpdir(), "retrysafe-multi-"));
  try {
    const provider = await stateFileProviderAdapter.bind(join(dir, "provider"));
    return await runHarness({
      server: { command: process.execPath, args: [SERVER], env: settings },
      provider,
      workdir: join(dir, "work"),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function results(result: HarnessResult): Record<string, string> {
  return Object.fromEntries((result.tools[0]?.scenarios ?? []).map((s) => [s.id, s.result]));
}

describe("a server whose one action makes several provider writes", () => {
  it.each([
    ["one write per action", "1"],
    ["two writes per action", "2"],
    ["three writes per action", "3"],
  ])(
    "that honours its key is SAFE with %s",
    async (_label, writes) => {
      const result = await run({ EFFECTS_PER_CALL: writes });
      const report = buildReport(result);
      expect(report.verdict).toBe("SAFE");
      expect(results(result)).toMatchObject({
        A: "PASS",
        B: "PASS",
        C: "PASS",
        D: "PASS",
        E: "PASS",
        F: "PASS",
        G: "PASS",
        I: "PASS",
      });
      expect(result.tools[0]?.observation.ok).toBe(true);
      // Effects are counted in actions: one for a lost reply, two for two distinct actions.
      const scenario = (id: string) => result.tools[0]?.scenarios.find((s) => s.id === id);
      expect(scenario("B")?.effects).toEqual({ observed: 1, expectedMin: 1, expectedMax: 1 });
      expect(scenario("E")?.effects).toEqual({ observed: 2, expectedMin: 2, expectedMax: 2 });
      expect(scenario("B")?.summary).toContain("the action happened once");
    },
    SLOW,
  );

  it(
    "that does not honour its key is still DUPLICATES, and the report counts actions",
    async () => {
      const result = await run({ EFFECTS_PER_CALL: "2", HONOUR_KEY: "0" });
      const report = buildReport(result);
      expect(report.verdict).toBe("DUPLICATES");
      const b = result.tools[0]?.scenarios.find((s) => s.id === "B");
      // Two actions of two writes each: the report says 2 times, not 4.
      expect(b?.duplicate).toBe(true);
      expect(b?.effects).toEqual({ observed: 2, expectedMin: 1, expectedMax: 1 });
      expect(b?.summary).toContain("the action happened 2 times");
      expect(b?.detail).toBe("it ran 2 times");
      expect(renderTextSummary(report)).toContain("(it ran 2 times)");
      expect(renderMarkdown(report)).toContain("happened 2 times");
      expect(renderMarkdown(report)).not.toContain("4 times");
    },
    SLOW,
  );

  it(
    "says how many writes make an action in the calibration note",
    async () => {
      const result = await run({ EFFECTS_PER_CALL: "2" });
      expect(result.tools[0]?.observation.detail).toContain("2 separate writes");
      expect(result.tools[0]?.observation.detail).toContain("as one action");
    },
    SLOW,
  );

  it(
    "is UNTESTABLE, with a plain reason, when one call does not always make the same number of writes",
    async () => {
      const result = await run({ EFFECTS_PER_CALL: "3", UNSTABLE: "1" });
      const report = buildReport(result);
      expect(report.verdict).toBe("UNTESTABLE");
      const tool = result.tools[0];
      expect(tool?.observation.ok).toBe(false);
      expect(tool?.observation.detail).toContain("3 writes");
      expect(tool?.observation.detail).toContain("2 the second time");
      expect(tool?.scenarios.every((s) => s.result === "NOT_APPLICABLE")).toBe(true);
    },
    SLOW,
  );
});
