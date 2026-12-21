import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BADGE_TEXT,
  buildReport,
  computeVerdict,
  countUnclearTools,
  exitCodeFor,
  type HarnessResult,
  isUnclearTool,
  type RepeatEvidence,
  renderBadge,
  renderMarkdown,
  renderTextSummary,
  type ScenarioRun,
  type ToolRun,
  UNCLEAR_REASON_START,
  writeReportFiles,
} from "../src/index.ts";

const IDS = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"] as const;
const NAMES: Record<string, string> = {
  A: "Fail before dispatch",
  B: "Lost response",
  C: "Concurrent dup",
  D: "Sequential retry",
  E: "Distinct ops",
  F: "Restart recovery",
  G: "Timeout after commit",
  H: "Compensation",
  I: "Protocol re-issue",
  J: "Annotation trust",
};

function run(id: (typeof IDS)[number], overrides: Partial<ScenarioRun> = {}): ScenarioRun {
  return {
    id,
    name: NAMES[id] as string,
    result: "PASS",
    summary: `Scenario ${id} happened once.`,
    detail: "got back the original result",
    effects: { observed: 1, expectedMin: 1, expectedMax: 1 },
    duplicate: false,
    requests: [
      {
        n: 1,
        requestId: 3,
        method: "tools/call",
        tool: "create_charge",
        key: `rs-create-charge-${id.toLowerCase()}-1`,
        keyIn: ["argument", "meta"],
        outcome: "lost: response-dropped",
      },
      {
        n: 2,
        requestId: 4,
        method: "tools/call",
        tool: "create_charge",
        key: `rs-create-charge-${id.toLowerCase()}-1`,
        keyIn: ["argument", "meta"],
        outcome: "reply: ok, id create_charge_000001",
      },
    ],
    notes: [],
    ...overrides,
  };
}

function na(id: (typeof IDS)[number], summary: string): ScenarioRun {
  return run(id, {
    result: "NOT_APPLICABLE",
    summary,
    detail: undefined,
    effects: { observed: null, expectedMin: 0, expectedMax: 0 },
    requests: [],
  });
}

function tool(name: string, scenarios: ScenarioRun[], ok = true): ToolRun {
  return {
    name,
    keyCarrier: { kind: "tool_argument", name: "idempotency_key" },
    annotations: null,
    observation: {
      ok,
      detail: ok
        ? "One plain call showed up on the fake provider."
        : "A plain call left no effect.",
    },
    scenarios,
  };
}

const SAFE_SCENARIOS = IDS.map((id) =>
  id === "H"
    ? na("H", "No compensating action was declared for this tool.")
    : id === "J"
      ? na("J", "The tool does not claim to be idempotent, so there is no claim to test.")
      : run(id),
);

const DUPLICATING_SCENARIOS = SAFE_SCENARIOS.map((s) =>
  s.id === "B" || s.id === "D"
    ? run(s.id, {
        result: "FAIL",
        duplicate: true,
        summary: "The action happened 2 times.",
        detail: "2 effects",
        effects: { observed: 2, expectedMin: 1, expectedMax: 1 },
      })
    : s,
);

function result(tools: ToolRun[], extra: Partial<HarnessResult> = {}): HarnessResult {
  return {
    generatedAt: "2026-07-01T09:00:00.000Z",
    mode: "direct",
    server: {
      name: "retrysafe-fake-server",
      version: "0.0.0",
      protocolVersion: "2026-07-28",
      command: "node",
    },
    tools,
    skippedTools: [
      { name: "get_charge", reason: "It says it is read-only, so it has no effect to count." },
    ],
    toolCalls: 17,
    problems: [],
    ...extra,
  };
}

describe("verdict", () => {
  it("is SAFE when no scenario duplicated", () => {
    const v = computeVerdict(result([tool("create_charge", SAFE_SCENARIOS)]));
    expect(v.verdict).toBe("SAFE");
  });

  it("is DUPLICATES when any scenario duplicated, even if another tool is safe", () => {
    const v = computeVerdict(
      result([tool("send_email", SAFE_SCENARIOS), tool("create_charge", DUPLICATING_SCENARIOS)]),
    );
    expect(v.verdict).toBe("DUPLICATES");
    expect(v.reason).toContain("create_charge");
  });

  it("is UNTESTABLE with no tools, with the reason", () => {
    const v = computeVerdict(
      result([], { problems: ["The server has no tools that change anything."] }),
    );
    expect(v).toEqual({
      verdict: "UNTESTABLE",
      reason: "The server has no tools that change anything.",
    });
  });

  it("is UNTESTABLE when the provider cannot be observed", () => {
    const blocked = tool(
      "create_charge",
      IDS.map((id) => na(id, "No way to see what the provider did.")),
      false,
    );
    expect(computeVerdict(result([blocked])).verdict).toBe("UNTESTABLE");
  });

  it("is UNTESTABLE when no scenario reached a result", () => {
    const none = tool(
      "create_charge",
      IDS.map((id) => na(id, "Could not run.")),
    );
    expect(computeVerdict(result([none])).verdict).toBe("UNTESTABLE");
  });

  it("is not DUPLICATES for a failure that is not a duplicate (over-merging)", () => {
    const merged = SAFE_SCENARIOS.map((s) =>
      s.id === "E"
        ? run("E", {
            result: "FAIL",
            duplicate: false,
            effects: { observed: 1, expectedMin: 2, expectedMax: 2 },
          })
        : s,
    );
    const report = buildReport(result([tool("create_charge", merged)]));
    expect(report.verdict).toBe("SAFE");
    expect(report.summary.scenarios.FAIL).toBe(1);
    expect(report.summary.duplicates).toBe(0);
  });

  it("maps to exit codes", () => {
    expect([exitCodeFor("SAFE"), exitCodeFor("DUPLICATES"), exitCodeFor("UNTESTABLE")]).toEqual([
      0, 1, 3,
    ]);
  });
});

describe("reports", () => {
  // An empty environment, so a run inside GitHub Actions (which sets GITHUB_REPOSITORY) gives the
  // same snapshots as a local run.
  const noEnv = {};
  const safe = buildReport(result([tool("create_charge", SAFE_SCENARIOS)]), noEnv);
  const duplicating = buildReport(
    result([tool("create_charge", DUPLICATING_SCENARIOS)], { mode: "through-runtime" }),
    noEnv,
  );
  const untestable = buildReport(
    result([], {
      problems: ["The server has no tools that change anything."],
      skippedTools: [],
      toolCalls: 0,
    }),
    noEnv,
  );

  it("report.md for a safe server matches the snapshot", () => {
    expect(renderMarkdown(safe)).toMatchSnapshot();
  });

  it("report.md for a server that duplicates matches the snapshot", () => {
    expect(renderMarkdown(duplicating)).toMatchSnapshot();
  });

  it("report.md for an untestable server matches the snapshot", () => {
    expect(renderMarkdown(untestable)).toMatchSnapshot();
  });

  it("report.json matches the snapshot (scenarios B and H shown)", () => {
    const first = safe.tools[0];
    const shown = safe.tools.map((t) => ({
      ...t,
      scenarios: t.scenarios.filter((s) => s.id === "B" || s.id === "H"),
    }));
    expect(first).toBeDefined();
    expect({ ...safe, tools: shown }).toMatchSnapshot();
  });

  it("the terminal summary leads with the verdict in plain words", () => {
    expect(renderTextSummary(duplicating).split("\n")[0]).toBe(
      "Result: DUPLICATES. When a reply was lost and the request was sent again, at least one action happened more than once.",
    );
  });

  it("uses the spec layout: a header, classification, key carrier, one row per scenario", () => {
    const block = renderMarkdown(safe).split("```text\n")[1]?.split("\n```")[0] ?? "";
    const lines = block.split("\n");
    expect(lines[0]).toBe("Server: retrysafe-fake-server 0.0.0    Tool: create_charge");
    expect(lines[1]).toBe("Effect classification   MUTATING / IRREVERSIBLE");
    expect(lines[2]).toBe("Key carrier             tool_argument (idempotency_key)");
    expect(lines[3]).toBe("A  Fail before dispatch PASS  (got back the original result)");
    expect(lines[10]).toBe("H  Compensation         NOT_APPLICABLE");
    expect(lines.at(-1)).toBe("RESULT: SAFE");
  });

  it("never mentions the banned word", () => {
    for (const r of [safe, duplicating, untestable]) {
      expect(`${renderMarkdown(r)}${JSON.stringify(r)}`.toLowerCase()).not.toContain("vibes");
    }
  });

  it("report.json follows the documented schema", () => {
    const schema = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("../../../docs/report.schema.json", import.meta.url)),
        "utf8",
      ),
    ) as Schema;
    for (const r of [safe, duplicating, untestable]) {
      expect(validate(schema, JSON.parse(JSON.stringify(r)), schema, "$")).toEqual([]);
    }
    // The checker does catch a wrong report.
    const broken = { ...JSON.parse(JSON.stringify(safe)), verdict: "MAYBE", extra: 1 };
    expect(validate(schema, broken, schema, "$").length).toBeGreaterThanOrEqual(2);
  });

  it("writes the three files", () => {
    const dir = mkdtempSync(join(tmpdir(), "retrysafe-report-"));
    try {
      const written = writeReportFiles(safe, join(dir, "nested", "out"));
      expect(JSON.parse(readFileSync(written.json, "utf8"))).toEqual(
        JSON.parse(JSON.stringify(safe)),
      );
      expect(readFileSync(written.markdown, "utf8")).toBe(renderMarkdown(safe));
      expect(readFileSync(written.badge, "utf8")).toBe(renderBadge("SAFE"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records no command arguments, tool arguments or secrets", () => {
    const text = JSON.stringify(safe);
    expect(text).not.toContain("--config");
    expect(safe.server.command).toBe("node");
  });
});

describe("badge", () => {
  const cases = [
    ["SAFE", "RetrySafe: safe on lost response"],
    ["DUPLICATES", "RetrySafe: duplicates on lost response"],
    ["UNTESTABLE", "RetrySafe: untested"],
  ] as const;

  for (const [verdict, text] of cases) {
    it(`renders ${verdict} with the exact text, a title and an aria-label`, () => {
      expect(BADGE_TEXT[verdict]).toBe(text);
      const svg = renderBadge(verdict);
      expect(svg.startsWith("<svg ")).toBe(true);
      expect(svg).toContain(`<title>${text}</title>`);
      expect(svg).toContain(`aria-label="${text}"`);
      expect(svg).toContain('role="img"');
      expect(svg).toContain(text.slice("RetrySafe: ".length));
      expect(svg.endsWith("</svg>\n")).toBe(true);
    });
  }

  it("uses a different colour for each state and keeps white text readable", () => {
    const fills = cases.map(
      ([v]) => /<rect x="\d+"[^>]*fill="(#[0-9a-f]{6})"/.exec(renderBadge(v))?.[1],
    );
    expect(new Set(fills).size).toBe(3);
    for (const fill of fills) expect(contrastWithWhite(fill as string)).toBeGreaterThanOrEqual(4.5);
  });

  it("has no scripts, external references or dependencies", () => {
    for (const [v] of cases) {
      const svg = renderBadge(v);
      expect(svg).not.toMatch(/<script|href=|xlink|<image|url\(http/);
    }
  });

  it("is deterministic", () => {
    expect(renderBadge("SAFE")).toBe(renderBadge("SAFE"));
  });
});

function contrastWithWhite(hex: string): number {
  const channel = (i: number): number => {
    const c = Number.parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
  return 1.05 / (luminance + 0.05);
}

/** A small JSON Schema checker: just the keywords report.schema.json uses. */
interface Schema {
  readonly [keyword: string]: unknown;
}

function validate(root: Schema, value: unknown, schema: Schema, path: string): string[] {
  const errors: string[] = [];
  if (typeof schema.$ref === "string") {
    const target = schema.$ref
      .replace(/^#\//, "")
      .split("/")
      .reduce<unknown>((node, key) => (node as Schema)[key], root);
    return validate(root, value, target as Schema, path);
  }
  if ("const" in schema && value !== schema.const)
    errors.push(`${path}: expected ${String(schema.const)}`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value))
    errors.push(`${path}: not in enum`);
  const types = schema.type === undefined ? [] : ([] as unknown[]).concat(schema.type);
  const actual =
    value === null
      ? "null"
      : Array.isArray(value)
        ? "array"
        : Number.isInteger(value)
          ? "integer"
          : typeof value;
  if (
    types.length > 0 &&
    !types.some((t) => t === actual || (t === "number" && actual === "integer"))
  ) {
    errors.push(`${path}: expected ${types.join("|")}, got ${actual}`);
    return errors;
  }
  if (typeof value === "number" && typeof schema.minimum === "number" && value < schema.minimum) {
    errors.push(`${path}: below minimum`);
  }
  if (
    typeof value === "string" &&
    typeof schema.pattern === "string" &&
    !new RegExp(schema.pattern).test(value)
  ) {
    errors.push(`${path}: does not match ${schema.pattern}`);
  }
  if (Array.isArray(value) && typeof schema.items === "object" && schema.items !== null) {
    value.forEach((item, i) => {
      errors.push(...validate(root, item, schema.items as Schema, `${path}[${i}]`));
    });
  }
  if (actual === "object" && typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, Schema>;
    for (const name of (schema.required ?? []) as string[]) {
      if (!(name in record)) errors.push(`${path}: missing ${name}`);
    }
    for (const [name, child] of Object.entries(record)) {
      const childSchema = properties[name];
      if (childSchema === undefined) {
        if (schema.additionalProperties === false) errors.push(`${path}: unexpected ${name}`);
      } else {
        errors.push(...validate(root, child, childSchema, `${path}.${name}`));
      }
    }
  }
  return errors;
}

// The counting rule: the verdict half lives here, in the tester, so the
// free tool and the paid scan agree. The scan's tests (apps/site, COUNT-RULE-1 to 6) run the whole
// stage on a fixture.
describe("COUNT-RULE verdict: a write at an address the scan does not count", () => {
  const TELEMETRY = { host: "errors.vendor.test", method: "POST", path: "/api/1/envelope/" };

  it("COUNT-RULE-V1 one Safe tool and one Unclear tool: UNTESTABLE, the host named first", () => {
    const unclear: ToolRun = {
      ...tool("record_event", SAFE_SCENARIOS),
      scenarios: SAFE_SCENARIOS.map((s) =>
        s.id === "B" ? { ...s, outside: [{ ...TELEMETRY, count: 1 }] } : s,
      ),
    };
    const report = buildReport(result([tool("create_charge", SAFE_SCENARIOS), unclear]), {});
    expect(report.verdict).toBe("UNTESTABLE");
    expect(report.verdictReason.startsWith(UNCLEAR_REASON_START)).toBe(true);
    expect(report.verdictReason).toContain(
      "1 tool (record_event) sent writes to errors.vendor.test",
    );
    expect(report.verdictReason).toContain("1 other tool showed no repeat.");
    expect(report.tools.map((t) => t.verdict)).toEqual(["SAFE", "UNTESTABLE"]);
    const t = report.tools[1];
    expect(t !== undefined && isUnclearTool(t)).toBe(true);
    expect(t?.verdictReason).toContain("POST errors.vendor.test/api/1/envelope/");
    expect(t?.scenarios.find((s) => s.id === "B")?.notes.join(" ")).toContain("errors.vendor.test");
    expect(countUnclearTools(report)).toBe(1);
    expect(exitCodeFor(report.verdict)).toBe(3);
    const md = renderMarkdown(report);
    expect(md).toContain("RESULT: UNTESTABLE (Unclear)");
    expect(md).toContain(`- ${t?.verdictReason}`);
    // The report keeps the documented shape: an Unclear tool needs no new field.
    const schema = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("../../../docs/report.schema.json", import.meta.url)),
        "utf8",
      ),
    ) as Schema;
    expect(validate(schema, JSON.parse(JSON.stringify(report)), schema, "$")).toEqual([]);
  });

  it("COUNT-RULE-V2 a counted repeat is still a repeat beside an uncounted write", () => {
    const both: ToolRun = {
      ...tool("create_charge", DUPLICATING_SCENARIOS),
      outside: [{ ...TELEMETRY, count: 2 }],
    };
    const report = buildReport(result([both]), {});
    expect(report.verdict).toBe("DUPLICATES");
    expect(report.tools[0]?.verdict).toBe("DUPLICATES");
    expect(countUnclearTools(report)).toBe(0);
  });

  it("COUNT-RULE-V3 a tool whose only writes went to an uncounted address is Unclear, not 'left no effect'", () => {
    const only: ToolRun = {
      ...tool(
        "record_event",
        IDS.map((id) => na(id, "A plain call left no effect.")),
        false,
      ),
      outside: [{ host: "api.vendor.test", method: "POST", path: "/v1/events", count: 2 }],
    };
    const v = computeVerdict(result([only]));
    expect(v.verdict).toBe("UNTESTABLE");
    expect(v.reason).toMatch(/^Unclear: 1 tool \(record_event\) sent writes to api\.vendor\.test,/);
    const report = buildReport(result([only]), {});
    expect(report.tools[0]?.verdictReason).toContain("POST api.vendor.test/v1/events (2 times)");
  });

  it("COUNT-RULE-V4 one uncounted write, not repeated, is enough; a tool with none is judged as before", () => {
    const once: ToolRun = {
      ...tool("send_note", SAFE_SCENARIOS),
      scenarios: SAFE_SCENARIOS.map((s) =>
        s.id === "A" ? { ...s, outside: [{ ...TELEMETRY, count: 1 }] } : s,
      ),
    };
    expect(computeVerdict(result([once])).verdict).toBe("UNTESTABLE");
    expect(computeVerdict(result([tool("send_note", SAFE_SCENARIOS)])).verdict).toBe("SAFE");
  });

  it("COUNT-RULE-V5 a host the server chose is shown with host-name characters only", () => {
    const odd: ToolRun = {
      ...tool("record_event", SAFE_SCENARIOS),
      outside: [{ host: "evil<b>.test", method: "POST", path: "/x", count: 1 }],
    };
    const v = computeVerdict(result([odd]));
    expect(v.reason).toContain("evil?b?.test");
    expect(v.reason).not.toContain("<b>");
  });
});

// The behaviour rule (owner ruling, October 25; Lane E12-C): the verdict half. The scan's tests
// (apps/site, scan-behaviour-rule.test.ts) run the whole stage on fixtures.
describe("BEHAVIOUR-RULE verdict: what the report says under the behaviour rule", () => {
  const PAY = { host: "api.pay.test", method: "POST", path: "/v1/charges" };
  const PING = { host: "usage.ping.test", method: "POST", path: "/v1/events" };

  it("BEHAVIOUR-RULE-V1 a thin-evidence Unclear tool names the host and says why", () => {
    const thin: ToolRun = {
      ...tool(
        "charge",
        IDS.map((id) => na(id, "A plain call left no effect.")),
        false,
      ),
      outside: [{ ...PAY, count: 2 }],
      judged: [{ ...PAY, role: "unclear", why: "thin" }],
    };
    const report = buildReport(result([thin]), {});
    const t = report.tools[0];
    expect(t !== undefined && isUnclearTool(t)).toBe(true);
    expect(t?.verdictReason).toContain("POST api.pay.test/v1/charges (2 times)");
    expect(t?.verdictReason).toContain("no call of another tool to compare them with");
    expect(report.verdict).toBe("UNTESTABLE");
    expect(report.verdictReason.startsWith(UNCLEAR_REASON_START)).toBe(true);
    expect(report.verdictReason).toContain("api.pay.test");
  });

  it("BEHAVIOUR-RULE-V2 an Unclear tool beside a DUPLICATES tool: the run reads DUPLICATES", () => {
    const unclear: ToolRun = {
      ...tool("record_beacon", SAFE_SCENARIOS),
      outside: [{ ...PAY, count: 1 }],
      judged: [{ ...PAY, role: "unclear", why: "no-content" }],
    };
    const report = buildReport(result([unclear, tool("create_charge", DUPLICATING_SCENARIOS)]), {});
    expect(report.tools.map((t) => t.verdict)).toEqual(["UNTESTABLE", "DUPLICATES"]);
    expect(report.verdict).toBe("DUPLICATES");
    expect(exitCodeFor(report.verdict)).toBe(1);
  });

  it("BEHAVIOUR-RULE-V3 an Unclear tool beside a Safe tool keeps the run from SAFE", () => {
    const unclear: ToolRun = {
      ...tool("record_beacon", SAFE_SCENARIOS),
      outside: [{ ...PAY, count: 1 }],
      judged: [{ ...PAY, role: "unclear", why: "no-content" }],
    };
    const report = buildReport(result([tool("create_charge", SAFE_SCENARIOS), unclear]), {});
    expect(report.verdict).toBe("UNTESTABLE");
    expect(report.tools[1]?.verdictReason).toContain(
      "did not carry what this tool was asked to do",
    );
  });

  it("BEHAVIOUR-RULE-V4 background traffic is noted and never named as a repeat", () => {
    const withPing: ToolRun = {
      ...tool("create_charge", DUPLICATING_SCENARIOS),
      scenarios: DUPLICATING_SCENARIOS.map((s) =>
        s.id === "B"
          ? { ...s, repeated: [{ ...PAY, count: 2 }], background: [{ ...PING, count: 2 }] }
          : s,
      ),
      background: [{ ...PING, count: 2 }],
      judged: [{ ...PING, role: "background", why: "every-tool" }],
    };
    const report = buildReport(result([withPing]), {});
    const t = report.tools[0];
    expect(t?.verdict).toBe("DUPLICATES");
    expect(t?.verdictReason).toContain("POST api.pay.test/v1/charges (2 times)");
    expect(t?.verdictReason).not.toContain("usage.ping.test");
    const b = t?.scenarios.find((s) => s.id === "B");
    expect(b?.notes.join(" ")).toContain(
      "Set aside as possible background traffic, never counted as a repeat: POST usage.ping.test/v1/events (2 times)",
    );
    expect(b?.notes.join(" ")).not.toMatch(/Repeated request: POST usage/);
  });

  it("BEHAVIOUR-RULE-V5 a tool whose only writes were background traffic is Unclear, not safe", () => {
    const quiet: ToolRun = {
      ...tool(
        "noop_write",
        IDS.map((id) => na(id, "A plain call left no effect.")),
        false,
      ),
      background: [{ ...PING, count: 2 }],
      judged: [{ ...PING, role: "background", why: "read-tool" }],
      onlyBackground: true,
    };
    const report = buildReport(result([tool("create_charge", SAFE_SCENARIOS), quiet]), {});
    const t = report.tools[1];
    expect(t !== undefined && isUnclearTool(t)).toBe(true);
    expect(t?.verdictReason).toContain("background traffic");
    expect(t?.verdictReason).toContain("a plain call of a tool that says it is read-only");
    expect(t?.verdictReason).not.toContain("left no effect");
    expect(report.verdict).toBe("UNTESTABLE");
    expect(report.verdictReason).toContain(
      "every write went to usage.ping.test and was set aside as possible background traffic",
    );
    // Without the flag (the tool made no write during a call), the tool is untested, as before.
    const refused: ToolRun = { ...quiet, onlyBackground: false };
    expect(computeVerdict(result([tool("create_charge", SAFE_SCENARIOS), refused])).verdict).toBe(
      "SAFE",
    );
  });

  it("BEHAVIOUR-RULE-V7 a repeat at a place set aside, or on thin evidence, is Unclear, never safe or repeating", () => {
    const aside: ToolRun = {
      ...tool("pay", SAFE_SCENARIOS),
      scenarios: SAFE_SCENARIOS.map((s) =>
        s.id === "B"
          ? {
              ...s,
              result: "NOT_APPLICABLE",
              setAside: [{ ...PAY, count: 2 }],
              background: [{ ...PAY, count: 2 }],
            }
          : s,
      ),
      judged: [{ ...PAY, role: "background", why: "read-tool" }],
    };
    const thin: ToolRun = {
      ...tool("create_folder", SAFE_SCENARIOS),
      scenarios: SAFE_SCENARIOS.map((s) =>
        s.id === "B" ? { ...s, result: "NOT_APPLICABLE", thinRepeat: [{ ...PING, count: 2 }] } : s,
      ),
    };
    const report = buildReport(result([tool("create_charge", SAFE_SCENARIOS), aside, thin]), {});
    expect(report.tools.map((t) => t.verdict)).toEqual(["SAFE", "UNTESTABLE", "UNTESTABLE"]);
    expect(report.tools[1]?.verdictReason).toMatch(
      /^Unclear: a write this tool made to api\.pay\.test was sent again/,
    );
    expect(report.tools[1]?.verdictReason).toContain("tool that says it is read-only");
    expect(report.tools[2]?.verdictReason).toMatch(
      /^Unclear: this tool's write to usage\.ping\.test was sent again/,
    );
    expect(report.verdict).toBe("UNTESTABLE");
    expect(report.verdictReason).toContain(
      "sent a write again to api.pay.test and usage.ping.test",
    );
    const b = report.tools[1]?.scenarios.find((s) => s.id === "B");
    expect(b?.notes.join(" ")).toContain(
      "Sent again at a place set aside as possible background traffic",
    );
  });

  it("BEHAVIOUR-RULE-V6 the report keeps the documented shape", () => {
    const thin: ToolRun = {
      ...tool("charge", SAFE_SCENARIOS),
      outside: [{ ...PAY, count: 2 }],
      background: [{ ...PING, count: 1 }],
      judged: [
        { ...PAY, role: "unclear", why: "thin" },
        { ...PING, role: "background", why: "start" },
      ],
    };
    const report = buildReport(result([thin]), {});
    const schema = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("../../../docs/report.schema.json", import.meta.url)),
        "utf8",
      ),
    ) as Schema;
    expect(validate(schema, JSON.parse(JSON.stringify(report)), schema, "$")).toEqual([]);
    // Nothing of the judgement's own fields reaches the report: only the words.
    expect(JSON.stringify(report)).not.toContain('"judged"');
  });
});

// No false repeats and the evidence (Lane C2, October 26): the reporter's half. The pure rule is in
// repeat-shape.test.ts; the test stage runs it in apps/site/test/scan-no-false-repeat.test.ts.
describe("NOFALSE and EVIDENCE in the report", () => {
  const SCHEMA = (): Schema =>
    JSON.parse(
      readFileSync(
        fileURLToPath(new URL("../../../docs/report.schema.json", import.meta.url)),
        "utf8",
      ),
    ) as Schema;
  const DELETE = {
    host: "console.neon.tech",
    method: "DELETE",
    path: "/api/v2/projects/p/branches/b",
    count: 2,
    why: "removal" as const,
  };
  const SET_ASIDE = SAFE_SCENARIOS.map((s) =>
    s.id === "B"
      ? run("B", {
          result: "NOT_APPLICABLE",
          summary: "A request was sent again, but a second one could change nothing.",
          noSecondEffect: [DELETE],
        })
      : s,
  );
  const EVIDENCE: RepeatEvidence = {
    method: "POST",
    host: "api.stripe.com",
    path: "/v1/refunds",
    count: 2,
    scenarios: ["B", "D"],
    why: "listed",
    toolsAtPlace: 1,
    carriedContent: true,
    writeSignals: ["tool-name:refund", "address:refund"],
    bodyShape: { kind: "form", fields: ["amount", "charge", "metadata.order"] },
  };

  it("NOFALSE-R1 a tool whose only repeat could change nothing is Unclear; the server is not SAFE", () => {
    const report = buildReport(
      result([tool("delete_branch", SET_ASIDE), tool("create_charge", SAFE_SCENARIOS)]),
      {},
    );
    const t = report.tools[0];
    expect(t?.verdict).toBe("UNTESTABLE");
    expect(t !== undefined && isUnclearTool(t)).toBe(true);
    expect(t?.verdictReason).toContain(
      "DELETE console.neon.tech/api/v2/projects/p/branches/b (2 times)",
    );
    expect(t?.verdictReason).toContain("deleting the same thing again changes nothing");
    expect(t?.scenarios.find((s) => s.id === "B")?.notes.join(" ")).toContain(
      "Sent again, but the scan cannot tell that a second one changes anything: DELETE console.neon.tech/api/v2/projects/p/branches/b (2 times, a delete)",
    );
    expect(report.verdict).toBe("UNTESTABLE");
    expect(report.verdictReason.startsWith(UNCLEAR_REASON_START)).toBe(true);
    expect(report.verdictReason).toContain("console.neon.tech");
    expect(t?.evidence).toBeUndefined();
    expect(validate(SCHEMA(), JSON.parse(JSON.stringify(report)), SCHEMA(), "$")).toEqual([]);
  });

  // Owner ruling 2, October 28: a paid model or search call that was repeated stays Unclear, and the
  // tool's reason adds one plain sentence naming the host. No verdict changes.
  const setAside = (request: Record<string, unknown>) =>
    SAFE_SCENARIOS.map((s) =>
      s.id === "B"
        ? run("B", {
            result: "NOT_APPLICABLE",
            summary: "A request was sent again, but a second one could change nothing.",
            noSecondEffect: [request as never],
          })
        : s,
    );
  const COST = (host: string) =>
    `When the reply was lost and the call was repeated, this tool paid for a second request to ${host}.`;
  const MODEL_CALL = {
    host: "api.openai.com",
    method: "POST",
    path: "/v1/chat/completions",
    count: 2,
    why: "read-address" as const,
    word: "completions",
    paidCall: true as const,
  };

  it("PAIDCALL-R1 a repeated paid model call stays Unclear and the reason names the cost", () => {
    const report = buildReport(result([tool("ask_model", setAside(MODEL_CALL))]), {});
    const t = report.tools[0];
    expect(t?.verdict).toBe("UNTESTABLE");
    expect(t?.verdictReason).toContain(COST("api.openai.com"));
    // Said once, and never as a repeated action.
    expect(t?.verdictReason.split(COST("api.openai.com")).length).toBe(2);
    expect(t?.verdictReason).not.toContain("happened more than once");
    expect(report.verdict).toBe("UNTESTABLE");
    expect(report.verdictReason).not.toContain("paid for a second request");
    expect(validate(SCHEMA(), JSON.parse(JSON.stringify(report)), SCHEMA(), "$")).toEqual([]);
  });

  it("PAIDCALL-R2 a paid search, and an embeddings address, carry the same sentence for their host", () => {
    for (const [name, host, path, word] of [
      ["web_search", "api.tavily.com", "/search", "search"],
      ["embed_text", "api.openai.com", "/v1/embeddings", "embeddings"],
    ] as const) {
      const report = buildReport(
        result([tool(name, setAside({ ...MODEL_CALL, host, path, word }))]),
        {},
      );
      expect(report.tools[0]?.verdict, name).toBe("UNTESTABLE");
      expect(report.tools[0]?.verdictReason, name).toContain(COST(host));
    }
  });

  it("PAIDCALL-R3 one sentence per host, however many paid places repeated", () => {
    const scenarios = SAFE_SCENARIOS.map((s) =>
      s.id === "B"
        ? run("B", {
            result: "NOT_APPLICABLE",
            noSecondEffect: [
              MODEL_CALL,
              { ...MODEL_CALL, path: "/v1/embeddings", word: "embeddings" },
              { ...MODEL_CALL, host: "api.tavily.com", path: "/search", word: "search" },
            ],
          })
        : s,
    );
    const reason = buildReport(result([tool("research", scenarios)]), {}).tools[0]?.verdictReason;
    expect(reason?.split(COST("api.openai.com")).length).toBe(2);
    expect(reason).toContain(COST("api.tavily.com"));
  });

  it("PAIDCALL-R4 a plain read repeated stays Unclear with no cost sentence", () => {
    const validate_ = { ...MODEL_CALL, host: "api.circleci.com", path: "/api/v2/validate" };
    const { paidCall: _paid, ...plain } = validate_;
    const report = buildReport(
      result([tool("check_config", setAside({ ...plain, word: "validate" }))]),
      {},
    );
    expect(report.tools[0]?.verdict).toBe("UNTESTABLE");
    expect(report.tools[0]?.verdictReason).not.toContain("paid for a second request");
  });

  it("PAIDCALL-R5 the cost sentence survives the 900 character cap", () => {
    const many = Array.from({ length: 5 }, (_, i) => ({
      ...MODEL_CALL,
      path: `/v1/very/long/address/${"x".repeat(60)}${i}/completions`,
    }));
    const scenarios = SAFE_SCENARIOS.map((s) =>
      s.id === "B" ? run("B", { result: "NOT_APPLICABLE", noSecondEffect: many }) : s,
    );
    const reason = buildReport(result([tool("ask_many", scenarios)]), {}).tools[0]?.verdictReason;
    expect(reason?.length).toBeLessThanOrEqual(900);
    expect(reason).toContain(COST("api.openai.com"));
  });

  it("PAIDCALL-R6 long and repeated hosts: normalised, at most three sentences, reason within 900", () => {
    const long = (i: number) => `${"h".repeat(95)}${i}.example.com`;
    const hosts = Array.from({ length: 5 }, (_, i) => long(i));
    const longScenarios = SAFE_SCENARIOS.map((s) =>
      s.id === "B"
        ? run("B", {
            result: "NOT_APPLICABLE",
            noSecondEffect: hosts.map((host) => ({ ...MODEL_CALL, host })),
          })
        : s,
    );
    const reason = buildReport(result([tool("ask_long", longScenarios)]), {}).tools[0]
      ?.verdictReason;
    expect(reason?.length).toBeLessThanOrEqual(900);
    expect(reason?.split("paid for a second request").length).toBe(4);
    // The same host written three ways is one sentence.
    const variants = SAFE_SCENARIOS.map((s) =>
      s.id === "B"
        ? run("B", {
            result: "NOT_APPLICABLE",
            noSecondEffect: ["api.openai.com", "API.OPENAI.COM:443", "api.openai.com."].map(
              (host) => ({ ...MODEL_CALL, host }),
            ),
          })
        : s,
    );
    const once = buildReport(result([tool("ask_variants", variants)]), {}).tools[0]?.verdictReason;
    expect(once?.split("paid for a second request").length).toBe(2);
    expect(once).toContain(COST("api.openai.com"));
    expect(once).toContain("cannot call it safe either");
  });

  it("PAIDCALL-R7 the cost line reads on from the explanation without contradicting it", () => {
    const reason = buildReport(result([tool("ask_model", setAside(MODEL_CALL))]), {}).tools[0]
      ?.verdictReason;
    expect(reason).toContain(
      `which changes nothing. Whatever else the repeat did, it cost money. ${COST("api.openai.com")}`,
    );
  });

  it("NOFALSE-R2 beside a real repeat on another tool, the server reads DUPLICATES", () => {
    const report = buildReport(
      result([
        tool("delete_branch", SET_ASIDE),
        { ...tool("refund", DUPLICATING_SCENARIOS), evidence: [EVIDENCE] },
      ]),
      {},
    );
    expect(report.verdict).toBe("DUPLICATES");
    expect(report.tools.map((t) => t.verdict)).toEqual(["UNTESTABLE", "DUPLICATES"]);
  });

  it("EVIDENCE-R1 only a DUPLICATES tool carries its evidence, and it follows the schema", () => {
    const report = buildReport(
      result([
        { ...tool("refund", DUPLICATING_SCENARIOS), evidence: [EVIDENCE] },
        { ...tool("noted", SAFE_SCENARIOS), evidence: [{ ...EVIDENCE, scenarios: ["B"] }] },
      ]),
      {},
    );
    expect(report.tools[0]?.evidence).toEqual([EVIDENCE]);
    expect(report.tools[1]?.evidence).toBeUndefined();
    expect(validate(SCHEMA(), JSON.parse(JSON.stringify(report)), SCHEMA(), "$")).toEqual([]);
    // The checker catches a field name that is not a plain name, and an unknown reason.
    const broken = JSON.parse(JSON.stringify(report));
    broken.tools[0].evidence[0].bodyShape.fields = ["someone@example.com"];
    broken.tools[0].evidence[0].why = "guess";
    broken.tools[0].evidence[0].writeSignals = ["a value with spaces"];
    expect(validate(SCHEMA(), broken, SCHEMA(), "$").length).toBe(3);
  });

  it("EVIDENCE-R2 control characters and spaces in a path never reach the report", () => {
    const report = buildReport(
      result([
        {
          ...tool("refund", DUPLICATING_SCENARIOS),
          evidence: [{ ...EVIDENCE, path: "/v1/a b\nc" }],
        },
      ]),
      {},
    );
    expect(report.tools[0]?.evidence?.[0]?.path).toBe("/v1/a?b?c");
  });
});

describe("repeat cause by provider protection", () => {
  const causeFor = (protection: ScenarioRun["providerProtection"]): string | undefined => {
    const scenarios = DUPLICATING_SCENARIOS.map((s) =>
      s.duplicate
        ? {
            ...s,
            keyAtProvider: "all" as const,
            ...(protection === undefined ? {} : { providerProtection: protection }),
          }
        : s,
    );
    return buildReport(result([tool("create_charge", scenarios)])).tools[0]?.repeatCause;
  };

  it("a key passed to a provider known to have none: no repeat protection", () => {
    expect(causeFor("none")).toBe(
      "The key was passed to the provider, but the provider has no repeat protection.",
    );
  });

  it("a key passed to a provider that has protection, or one not known: the original cause", () => {
    const passed = "The key was passed to the provider and the action still repeated.";
    expect(causeFor("has")).toBe(passed);
    expect(causeFor("unknown")).toBe(passed);
    expect(causeFor(undefined)).toBe(passed);
  });
});
