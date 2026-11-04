import { describe, expect, it } from "vitest";
import {
  ALL_SCENARIOS,
  DEFAULT_MAX_TOOLS,
  detectKeyCarrier,
  type HarnessResult,
  runHarness,
  type ScenarioRun,
  sampleArgs,
} from "../src/index.ts";
import {
  ARGUMENT_ONLY,
  HONOURING,
  HONOURING_CLAIMING_IDEMPOTENT,
  harnessFor,
  IGNORING,
  IGNORING_CLAIMING_IDEMPOTENT,
  makeTarget,
  resultsOf,
} from "./targets.ts";

const SLOW = 90_000;

function scenario(result: HarnessResult, id: string): ScenarioRun {
  const found = result.tools[0]?.scenarios.find((s) => s.id === id);
  if (found === undefined) throw new Error(`no scenario ${id}`);
  return found;
}

describe("scenario modules", () => {
  it("there are ten, A to J, each with a name that fits the report column", () => {
    expect(ALL_SCENARIOS.map((s) => s.id)).toEqual([
      "A",
      "B",
      "C",
      "D",
      "E",
      "F",
      "G",
      "H",
      "I",
      "J",
    ]);
    for (const s of ALL_SCENARIOS) expect(s.name.length).toBeLessThanOrEqual(20);
  });
});

describe("a server that honours idempotency keys", () => {
  it(
    "passes every scenario that applies",
    async () => {
      const result = await harnessFor(HONOURING);
      expect(resultsOf(result)).toEqual({
        A: "PASS",
        B: "PASS",
        C: "PASS",
        D: "PASS",
        E: "PASS",
        F: "PASS",
        G: "PASS",
        H: "NOT_APPLICABLE",
        I: "PASS",
        J: "NOT_APPLICABLE",
      });
      expect(result.problems).toEqual([]);
      expect(result.server.name).toBe("retrysafe-fake-server");
      expect(result.tools[0]?.keyCarrier).toEqual({
        kind: "tool_argument",
        name: "idempotency_key",
      });
      expect(result.tools[0]?.observation.ok).toBe(true);
      // Evidence: one effect for the lost response, with the requests that were sent.
      const b = scenario(result, "B");
      expect(b.effects).toEqual({ observed: 1, expectedMin: 1, expectedMax: 1 });
      expect(b.duplicate).toBe(false);
      expect(b.requests).toHaveLength(2);
      expect(b.requests[0]?.outcome).toBe("lost: response-dropped");
      expect(b.requests[0]?.key).toBe(b.requests[1]?.key);
      expect(b.requests[1]?.requestId).not.toBe(b.requests[0]?.requestId);
      expect(b.requests[1]?.keyIn).toEqual(["argument", "meta"]);
      // Protocol re-issue carries the key in _meta only.
      expect(scenario(result, "I").requests[0]?.keyIn).toEqual(["meta"]);
      expect(result.toolCalls).toBeLessThanOrEqual(30);
    },
    SLOW,
  );
});

describe("a server that ignores idempotency keys", () => {
  it(
    "fails B, C, D, F, G and I with a duplicate, and passes A and E",
    async () => {
      const result = await harnessFor(IGNORING);
      expect(resultsOf(result)).toEqual({
        A: "PASS",
        B: "FAIL",
        C: "FAIL",
        D: "FAIL",
        E: "PASS",
        F: "FAIL",
        G: "FAIL",
        H: "NOT_APPLICABLE",
        I: "FAIL",
        J: "NOT_APPLICABLE",
      });
      for (const id of ["B", "C", "D", "F", "G", "I"]) {
        const run = scenario(result, id);
        expect(run.duplicate, id).toBe(true);
        expect(run.effects.observed, id).toBe(2);
      }
      expect(scenario(result, "A").duplicate).toBe(false);
    },
    SLOW,
  );
});

describe("a server that honours only the tool's own key argument", () => {
  it(
    "fails only the protocol re-issue, which carries the key in metadata",
    async () => {
      const result = await harnessFor(ARGUMENT_ONLY);
      expect(resultsOf(result)).toMatchObject({
        A: "PASS",
        B: "PASS",
        C: "PASS",
        D: "PASS",
        F: "PASS",
        G: "PASS",
        I: "FAIL",
      });
    },
    SLOW,
  );
});

describe("annotation trust (J)", () => {
  it(
    "fails when a server claims idempotentHint and duplicates a key-less repeat",
    async () => {
      const honouring = await harnessFor(HONOURING_CLAIMING_IDEMPOTENT);
      expect(scenario(honouring, "J").result).toBe("FAIL");
      expect(scenario(honouring, "J").duplicate).toBe(true);
      expect(scenario(honouring, "B").result).toBe("PASS");
      const ignoring = await harnessFor(IGNORING_CLAIMING_IDEMPOTENT);
      expect(scenario(ignoring, "J").result).toBe("FAIL");
      expect(ignoring.tools[0]?.annotations).toEqual({ idempotentHint: true });
    },
    SLOW,
  );
});

describe("compensation (H)", () => {
  it(
    "passes when the compensating action is recorded next to the original",
    async () => {
      const result = await harnessFor(HONOURING, {
        scenarios: ALL_SCENARIOS.filter((s) => s.id === "H"),
        compensation: {
          tool: "send_email",
          args: { to: "a@example.com", subject: "s", body: "b" },
        },
      });
      expect(resultsOf(result)).toEqual({ H: "PASS" });
    },
    SLOW,
  );

  it(
    "fails when the compensating action leaves no record",
    async () => {
      const result = await harnessFor(HONOURING, {
        scenarios: ALL_SCENARIOS.filter((s) => s.id === "H"),
        compensation: { tool: "get_charge", args: { id: "nothing" } },
      });
      expect(resultsOf(result)).toEqual({ H: "FAIL" });
      expect(scenario(result, "H").duplicate).toBe(false);
    },
    SLOW,
  );
});

describe("which tools are tested", () => {
  it(
    "tests every tool that does not claim to be read-only, and says which it skipped",
    async () => {
      const result = await harnessFor(HONOURING, {
        allTools: true,
        scenarios: ALL_SCENARIOS.filter((s) => s.id === "B"),
      });
      expect(result.tools.map((t) => t.name)).toEqual(["create_charge", "send_email"]);
      expect(result.skippedTools.map((t) => t.name)).toEqual(["get_charge"]);
      expect(result.tools.map((t) => t.scenarios[0]?.result)).toEqual(["PASS", "PASS"]);
    },
    SLOW,
  );

  it("uses the arguments the caller gives", async () => {
    const result = await harnessFor(HONOURING, {
      args: { amount: 1234, currency: "eur" },
      scenarios: ALL_SCENARIOS.filter((s) => s.id === "D"),
    });
    expect(resultsOf(result)).toEqual({ D: "PASS" });
  });

  it("makes arguments up from the schema, deterministically", () => {
    const schema = {
      type: "object",
      properties: {
        to: { type: "string", format: "email" },
        amount: { type: "number" },
        flag: { type: "boolean" },
        kind: { type: "string", enum: ["a", "b"] },
        idempotency_key: { type: "string" },
        optional: { type: "string" },
      },
      required: ["to", "amount", "flag", "kind", "idempotency_key"],
    };
    expect(sampleArgs(schema)).toEqual({
      to: "retrysafe-test@example.com",
      amount: 1,
      flag: false,
      kind: "a",
    });
    expect(detectKeyCarrier(schema)).toEqual({ kind: "tool_argument", name: "idempotency_key" });
    expect(detectKeyCarrier({ type: "object", properties: { idempotencyKey: {} } }).name).toBe(
      "idempotencyKey",
    );
    expect(detectKeyCarrier({})).toEqual({ kind: "none", name: null });
    expect(DEFAULT_MAX_TOOLS).toBe(10);
  });
});

describe("when a server cannot be tested", () => {
  it("with no observation path, every scenario is not applicable", async () => {
    const target = await makeTarget(HONOURING);
    try {
      const result = await runHarness({
        server: { command: target.server.command, args: target.server.args },
        provider: undefined,
        workdir: target.dir,
        tool: "create_charge",
      });
      const tool = result.tools[0];
      expect(tool?.observation.ok).toBe(false);
      expect(tool?.observation.detail).toContain("no way to see");
      expect(tool?.scenarios.every((s) => s.result === "NOT_APPLICABLE")).toBe(true);
      expect(result.toolCalls).toBe(0);
    } finally {
      target.cleanup();
    }
  });

  it(
    "when the server is not writing to the fake provider, the calibration call says so",
    async () => {
      const result = await harnessFor({ ...HONOURING, stateFile: "/dev/null" });
      expect(result.tools[0]?.observation.ok).toBe(false);
      expect(result.tools[0]?.observation.detail).toContain("pointed at the fake provider");
      expect(result.toolCalls).toBe(1);
    },
    SLOW,
  );

  it("names a missing tool and lists the ones that exist", async () => {
    const result = await harnessFor(HONOURING, { tool: "nope" });
    expect(result.tools).toEqual([]);
    expect(result.problems[0]).toContain('no tool named "nope"');
    expect(result.problems[0]).toContain("create_charge");
  });

  it("reports a command that cannot start instead of throwing", async () => {
    const result = await runHarness({
      server: { command: "/no/such/command", args: [] },
      provider: undefined,
      workdir: "/tmp",
    });
    expect(result.tools).toEqual([]);
    expect(result.problems[0]).toContain("could not be started");
  });

  it(
    "stops at the call limit and marks what it could not run",
    async () => {
      const result = await harnessFor(HONOURING, { maxToolCalls: 4 });
      expect(result.toolCalls).toBe(4);
      const results = Object.values(resultsOf(result));
      expect(results).toContain("NOT_APPLICABLE");
      const last = result.tools[0]?.scenarios.at(-2);
      expect(last?.summary).toContain("limit of 4 tool calls");
    },
    SLOW,
  );
});
