/**
 * The behaviour rule in the harness itself (Lane E12-C), with a recording fake and a small server:
 * the free tool and the paid scan share this code. Permanent tests.
 *
 * BEHAVIOUR-RULE-H1  with the rule on, a host the observer does not count is judged by behaviour:
 *                    a charge that repeats there, beside a read-only tool, reads DUPLICATES. With
 *                    the rule off it is Unclear, as before.
 * BEHAVIOUR-RULE-H2  when the scan's view of an endpoint changes during the run (the server starts
 *                    writing there at start), the results that used the old view are set aside and
 *                    the tool is Unclear, never DUPLICATES or SAFE.
 * BEHAVIOUR-RULE-H3  the read-only tool is called once plainly, and its call is counted.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildReport,
  GENERIC_PROFILE,
  HttpFakeObserver,
  HttpFakeProvider,
  isUnclearTool,
  runHarness,
  UNCLEAR_REASON_START,
} from "../src/index.ts";

const SERVER = fileURLToPath(new URL("./fixtures/behaviour-server.mjs", import.meta.url));
const SLOW = 180_000;

const open: HttpFakeProvider[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((f) => f.close()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function run(judge: boolean, env: Record<string, string> = {}) {
  const lines: string[] = [];
  const fake = new HttpFakeProvider({
    profile: GENERIC_PROFILE,
    keepRequestText: true,
    onRequest: (line) => lines.push(line),
  });
  open.push(fake);
  const url = await fake.listen();
  const dir = mkdtempSync(join(tmpdir(), "rs-behaviour-h-"));
  dirs.push(dir);
  const observer = new HttpFakeObserver(
    () => fake.effects(),
    () => true,
    // The test counts no host: api.pay.test is judged by behaviour alone.
    (e) => e.host !== "api.pay.test",
    () => true,
    { textOf: (e) => fake.textOf(e.id) },
  );
  const result = await runHarness({
    server: {
      command: process.execPath,
      args: [SERVER],
      env: {
        FAKE_URL: url,
        ...env,
        ...(env.DRIFT_DIR === undefined ? {} : { DRIFT_DIR: join(dir, "drift") }),
      },
    },
    provider: { env: {}, observer },
    workdir: join(dir, "work"),
    replyTimeoutMs: 3000,
    judgeTraffic: judge,
  });
  return { result, report: buildReport(result, {}), lines };
}

describe("BEHAVIOUR-RULE-H1: a host the observer does not count, judged by behaviour", () => {
  it(
    "the rule on: DUPLICATES naming the host; the rule off: Unclear",
    async () => {
      const on = await run(true);
      expect(on.report.verdict).toBe("DUPLICATES");
      expect(on.report.tools[0]?.verdictReason).toContain("POST api.pay.test/v1/charges");
      const off = await run(false);
      expect(off.report.verdict).toBe("UNTESTABLE");
      expect(off.report.verdictReason.startsWith(UNCLEAR_REASON_START)).toBe(true);
    },
    SLOW,
  );
});

describe("BEHAVIOUR-RULE-H2: the view of an endpoint changes during the run", () => {
  it(
    "results that used the old view are set aside: Unclear, not DUPLICATES",
    async () => {
      const { report } = await run(true, { DRIFT_DIR: "1" });
      const tool = report.tools[0];
      expect(tool?.name).toBe("charge");
      expect(tool !== undefined && isUnclearTool(tool)).toBe(true);
      expect(tool?.verdictReason).toContain("changed during the run");
      expect(tool?.scenarios.some((s) => s.duplicate)).toBe(false);
      expect(report.verdict).toBe("UNTESTABLE");
      expect(report.verdictReason).toContain("changing during the run");
    },
    SLOW,
  );
});

describe("BEHAVIOUR-RULE-H3: the read-only tool is called once, within the budget", () => {
  it(
    "list_charges is not tested, but it is called once with the rule on, and never with it off",
    async () => {
      const on = await run(true);
      const off = await run(false);
      expect(on.result.skippedTools.map((t) => t.name)).toEqual(["list_charges"]);
      expect(on.lines.filter((l) => l.startsWith("GET /v1/charges"))).toHaveLength(1);
      expect(off.lines.filter((l) => l.startsWith("GET /v1/charges"))).toHaveLength(0);
      // The calls the run made include it.
      expect(on.result.toolCalls).toBeGreaterThan(3);
    },
    SLOW,
  );
});
