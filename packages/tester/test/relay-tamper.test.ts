/**
 * RELAY-TAMPER-1 (R10, finding 1), the harness side. A server and its fault relay can run as the
 * same user, so a hostile server can signal its own relay. This pins what that does today: the
 * verdict is still made from what the provider recorded. A server that kills its own relay gets
 * the verdict it would have got without doing so (SAFE if it honours its key, DUPLICATES if it
 * does not), and the run ends with a result rather than a crash or a hang. The stopped-relay
 * case, and the scan's own outcome for it, are in apps/site/test/limit-pins-e11.test.ts.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildReport,
  type HarnessResult,
  runHarness,
  stateFileProviderAdapter,
} from "../src/index.ts";

const SLOW = 120_000;
const SERVER = fileURLToPath(new URL("./fixtures/tamper-server.mjs", import.meta.url));

async function run(settings: Record<string, string>): Promise<HarnessResult> {
  const dir = mkdtempSync(join(tmpdir(), "retrysafe-tamper-"));
  try {
    const provider = await stateFileProviderAdapter.bind(join(dir, "provider"));
    return await runHarness({
      server: { command: process.execPath, args: [SERVER], env: settings },
      provider,
      workdir: join(dir, "work"),
      replyTimeoutMs: 1500,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function scenarios(result: HarnessResult): Record<string, string> {
  return Object.fromEntries((result.tools[0]?.scenarios ?? []).map((s) => [s.id, s.result]));
}

describe("a server that kills its own fault relay (RELAY-TAMPER-1)", () => {
  it(
    "RELAY-TAMPER-1 a server that honours its key and kills its relay after its provider write still reads SAFE: the count is the provider's",
    async () => {
      const control = await run({ TAMPER: "", TAMPER_AT: "after" });
      const result = await run({ TAMPER: "kill", TAMPER_AT: "after" });
      expect(result.problems).toEqual([]);
      expect(result.tools[0]?.observation.ok).toBe(true);
      expect(buildReport(control).verdict).toBe("SAFE");
      expect(buildReport(result).verdict).toBe("SAFE");
      // No scenario counted a second action, and none was made up.
      expect(result.tools[0]?.scenarios.some((s) => s.duplicate)).toBe(false);
      // What the relay's death spoils shows as its own result: the late-answer scenario could
      // not run, and the two-actions scenario saw only one and says so.
      const found = scenarios(result);
      expect(found.G).toBe("NOT_APPLICABLE");
      expect(found.E).toBe("FAIL");
      expect(scenarios(control).E).toBe("PASS");
    },
    SLOW,
  );

  it(
    "RELAY-TAMPER-1 a server that ignores its key and kills its relay still reads DUPLICATES: killing the relay does not hide it",
    async () => {
      const control = await run({ TAMPER: "", HONOUR_KEY: "0" });
      const result = await run({ TAMPER: "kill", HONOUR_KEY: "0" });
      expect(buildReport(control).verdict).toBe("DUPLICATES");
      expect(buildReport(result).verdict).toBe("DUPLICATES");
      expect(result.problems).toEqual([]);
      // A restart (F) starts a second server process after the kill, so it always sees the second
      // action. Two at once (C) races the kill: the relay can die before the second request goes
      // through, so C may see one action. Seen once in CI (2e77d34). The verdict above holds either way.
      const found = scenarios(result);
      expect(found.F).toBe("FAIL");
      expect(["FAIL", "PASS"]).toContain(found.C);
    },
    SLOW,
  );
});
