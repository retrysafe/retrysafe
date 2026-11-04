import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EXAMPLE_DUPLICATES } from "./fixtures/synthetic/example-duplicates.ts";

/**
 * Reports in the format `retrysafe test` writes (docs/report.schema.json, format version 1).
 * The store's ingest takes exactly this and nothing else.
 */

type Json = Record<string, unknown>;

export interface TestScenario {
  id: string;
  name: string;
  result: "PASS" | "FAIL" | "NOT_APPLICABLE";
  summary: string;
  detail: string | null;
  duplicate: boolean;
  effects: { observed: number | null; expectedMin: number; expectedMax: number };
  requests: Json[];
  notes: string[];
}

export interface TestTool {
  name: string;
  effectClassification: string;
  keyCarrier: { kind: "tool_argument" | "none"; name: string | null };
  claimedAnnotations: Json | null;
  observation: { ok: boolean; detail: string; writesPerAction?: number };
  verdict: "SAFE" | "DUPLICATES" | "UNTESTABLE";
  verdictReason: string;
  scenarios: TestScenario[];
}

export interface TestReport {
  schemaVersion: number;
  generatedAt: string;
  mode: "direct" | "through-runtime";
  server: { name: string; version: string; protocolVersion: string; command: string };
  verdict: "SAFE" | "DUPLICATES" | "UNTESTABLE";
  verdictReason: string;
  summary: {
    toolsTested: number;
    toolsSkipped: number;
    toolCalls: number;
    scenarios: { PASS: number; FAIL: number; NOT_APPLICABLE: number };
    duplicates: number;
  };
  tools: TestTool[];
  skippedTools: { name: string; reason: string }[];
  problems: string[];
  [extra: string]: unknown;
}

export function scenario(
  id: string,
  result: TestScenario["result"],
  overrides: Partial<TestScenario> = {},
): TestScenario {
  const duplicate = overrides.duplicate ?? false;
  return {
    id,
    name: `Scenario ${id}`,
    result,
    summary:
      result === "PASS"
        ? "The server acted once and the repeat did not act again."
        : result === "FAIL"
          ? "The server acted but its reply was lost. The client repeated the request and the action happened 2 times."
          : "The tool declares no compensating action.",
    detail: duplicate ? "2 effects" : null,
    duplicate,
    effects: {
      observed: result === "NOT_APPLICABLE" ? null : duplicate ? 2 : 1,
      expectedMin: 1,
      expectedMax: 1,
    },
    requests: [
      {
        n: 1,
        requestId: 2,
        method: "tools/call",
        tool: "send-email",
        key: `rs-send-email-${id.toLowerCase()}-1`,
        keyIn: ["argument"],
        outcome: "lost: response-dropped",
      },
      {
        n: 2,
        requestId: 3,
        method: "tools/call",
        tool: "send-email",
        key: `rs-send-email-${id.toLowerCase()}-1`,
        keyIn: ["argument"],
        outcome: "reply: ok",
      },
    ],
    notes: ["first call: lost (response-dropped)", "provider effects after the first call: 1"],
    ...overrides,
  };
}

function tally(tools: TestTool[]): TestReport["summary"]["scenarios"] & { duplicates: number } {
  const counts = { PASS: 0, FAIL: 0, NOT_APPLICABLE: 0, duplicates: 0 };
  for (const tool of tools) {
    for (const s of tool.scenarios) {
      counts[s.result] += 1;
      if (s.duplicate) counts.duplicates += 1;
    }
  }
  return counts;
}

export function reportWith(
  name: string,
  verdict: TestReport["verdict"],
  tools: TestTool[],
  overrides: Partial<TestReport> = {},
): TestReport {
  const counts = tally(tools);
  return {
    schemaVersion: 1,
    generatedAt: "2026-10-12T10:00:00.000Z",
    mode: "direct",
    server: { name, version: "1.4.0", protocolVersion: "2025-11-25", command: "example-server" },
    verdict,
    verdictReason:
      verdict === "SAFE"
        ? "Every tested action happened once after a lost response."
        : verdict === "DUPLICATES"
          ? "At least one action happened more than once after a lost response: send-email."
          : "Nothing was tested.",
    summary: {
      toolsTested: tools.length,
      toolsSkipped: 0,
      toolCalls: 12,
      scenarios: { PASS: counts.PASS, FAIL: counts.FAIL, NOT_APPLICABLE: counts.NOT_APPLICABLE },
      duplicates: counts.duplicates,
    },
    tools,
    skippedTools: [],
    problems: [],
    ...overrides,
  };
}

export function toolWith(
  verdict: TestTool["verdict"],
  scenarios: TestScenario[],
  overrides: Partial<TestTool> = {},
): TestTool {
  return {
    name: "send-email",
    effectClassification: "MUTATING / IRREVERSIBLE",
    keyCarrier: { kind: "tool_argument", name: "idempotencyKey" },
    claimedAnnotations: { readOnlyHint: false, idempotentHint: false },
    observation: { ok: true, detail: "One plain call showed up on the fake provider." },
    verdict,
    verdictReason:
      verdict === "SAFE"
        ? "No scenario produced a second effect after a lost response."
        : "More than one effect appeared in scenario B.",
    scenarios,
    ...overrides,
  };
}

/** A SAFE report for "Example Mail MCP". */
export function validReport(overrides: Partial<TestReport> = {}): TestReport {
  return reportWith(
    "Example Mail MCP",
    "SAFE",
    [
      toolWith("SAFE", [
        scenario("A", "PASS"),
        scenario("B", "PASS"),
        scenario("C", "PASS"),
        scenario("H", "NOT_APPLICABLE"),
      ]),
    ],
    overrides,
  );
}

/** A DUPLICATES report for "Dupe MCP". */
export function duplicatesReport(): TestReport {
  return reportWith("Dupe MCP", "DUPLICATES", [
    toolWith("DUPLICATES", [scenario("B", "FAIL", { duplicate: true })], {
      keyCarrier: { kind: "none", name: null },
    }),
  ]);
}

/** An UNTESTABLE report for "Read Only MCP". */
export function untestableReport(): TestReport {
  return reportWith("Read Only MCP", "UNTESTABLE", [], {
    problems: ["The server has no tools that change anything."],
    verdictReason: "The server has no tools that change anything.",
  });
}

const SYNTHETIC_DIR = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "synthetic");

/**
 * Reports from `retrysafe test` runs against this repo's own fake and stand-in servers, plus one
 * made by hand from the report schema. None comes from a real server. Most are .json files in
 * fixtures/synthetic; the DUPLICATES one is a TypeScript module (see its first lines).
 */
export function syntheticReports(): { file: string; report: TestReport }[] {
  const fromFiles = readdirSync(SYNTHETIC_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((file) => ({
      file,
      report: JSON.parse(readFileSync(join(SYNTHETIC_DIR, file), "utf8")) as TestReport,
    }));
  return [...fromFiles, { file: "example-duplicates.ts", report: EXAMPLE_DUPLICATES }].sort(
    (a, b) => (a.file < b.file ? -1 : 1),
  );
}

export function readReportFile(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}
