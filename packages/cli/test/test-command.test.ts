import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  ALL_HTTP_FAKE_PROFILES,
  fakeServerCommand,
  type Report,
  type StdioServerConfig,
} from "@retrysafe/tester";
import { describe, expect, it } from "vitest";
import { HELP, main, parseTestArgs, UsageError } from "../src/index.js";

const SLOW = 120_000;

const HONOURING: StdioServerConfig = {
  requireMeta: true,
  honorArgumentKey: true,
  honorMetaKey: true,
  defaultOperation: { idempotency: "keyed" },
};
const IGNORING: StdioServerConfig = { ...HONOURING, honorArgumentKey: false, honorMetaKey: false };
const IGNORING_CLAIMING_IDEMPOTENT: StdioServerConfig = {
  ...IGNORING,
  tools: { create_charge: { annotations: { idempotentHint: true } } },
};

async function capture(argv: string[], cwd: string, env?: NodeJS.ProcessEnv) {
  const out = new PassThrough();
  const err = new PassThrough();
  const outText: string[] = [];
  const errText: string[] = [];
  out.on("data", (d: Buffer) => outText.push(String(d)));
  err.on("data", (d: Buffer) => errText.push(String(d)));
  const code = await main(argv, {
    stdin: new PassThrough(),
    stdout: out,
    stderr: err,
    cwd,
    ...(env === undefined ? {} : { env }),
  });
  return { code, out: outText.join(""), err: errText.join("") };
}

function dir(): string {
  return mkdtempSync(join(tmpdir(), "retrysafe-cli-test-"));
}

function serverArgs(folder: string, config: object): string[] {
  const path = join(folder, "fake.json");
  writeFileSync(path, JSON.stringify(config));
  const { command, args } = fakeServerCommand(path);
  return [command, ...args];
}

function readReport(folder: string, out = "retrysafe-report"): Report {
  return JSON.parse(readFileSync(join(folder, out, "report.json"), "utf8")) as Report;
}

function results(report: Report): Record<string, string> {
  return Object.fromEntries((report.tools[0]?.scenarios ?? []).map((s) => [s.id, s.result]));
}

describe("retrysafe test: command line", () => {
  it("is in the help", () => {
    expect(HELP).toContain("retrysafe test [options] -- <server command>");
    expect(HELP).toContain("--through-runtime");
  });

  it("needs a server command or a URL, and well-formed options", async () => {
    const folder = dir();
    expect((await capture(["test"], folder)).code).toBe(2);
    expect((await capture(["test", "--tool", "x"], folder)).code).toBe(2);
    const noTool = await capture(["test", "--args", "{}", "--", "node"], folder);
    expect(noTool.code).toBe(2);
    expect(noTool.err).toContain("--args needs --tool");
    const badJson = await capture(["test", "--tool", "x", "--args", "{nope", "--", "node"], folder);
    expect(badJson.code).toBe(2);
    expect(badJson.err).toContain("JSON object");
    const array = await capture(["test", "--tool", "x", "--args", "[1]", "--", "node"], folder);
    expect(array.code).toBe(2);
    const both = await capture(["test", "https://example.com/mcp", "--", "node"], folder);
    expect(both.code).toBe(2);
    const ftp = await capture(["test", "ftp://example.com/mcp"], folder);
    expect(ftp.code).toBe(2);
    expect(() => parseTestArgs(["a", "b"])).toThrow(UsageError);
  });

  it("parses every option", () => {
    const parsed = parseTestArgs([
      "--tool",
      "create_charge",
      "--args",
      '{"amount":5}',
      "--out",
      "reports",
      "--through-runtime",
      "--upload",
      "--",
      "node",
      "server.js",
      "--flag",
    ]);
    expect(parsed).toEqual({
      tool: "create_charge",
      toolArgs: { amount: 5 },
      out: "reports",
      throughRuntime: true,
      upload: true,
      env: [],
      passEnv: [],
      profiles: [],
      keepHome: false,
      httpFake: undefined,
      url: undefined,
      command: "node",
      commandArgs: ["server.js", "--flag"],
    });
  });

  it("says testing by URL is not available yet, and writes nothing", async () => {
    const folder = dir();
    const result = await capture(["test", "https://example.com/mcp"], folder);
    expect(result.code).toBe(2);
    expect(result.err).toContain("not available yet");
    expect(existsSync(join(folder, "retrysafe-report"))).toBe(false);
  });
});

describe("retrysafe test: exit codes and files", () => {
  it(
    "a server that honours keys is SAFE: exit 0, three files, a green badge",
    async () => {
      const folder = dir();
      const result = await capture(
        ["test", "--tool", "create_charge", "--upload", "--", ...serverArgs(folder, HONOURING)],
        folder,
      );
      expect(result.code).toBe(0);
      expect(result.out.split("\n")[0]).toContain("Result: SAFE.");
      expect(result.out).toContain("RESULT: SAFE");
      expect(result.err).toContain("upload: true");
      expect(result.err).toContain("id-token: write");
      expect(result.err).toContain("https://retrysafe.com/docs#badge");
      expect(results(readReport(folder))).toMatchObject({ A: "PASS", B: "PASS", I: "PASS" });
      const report = readReport(folder);
      expect(report.verdict).toBe("SAFE");
      expect(report.mode).toBe("direct");
      expect(readFileSync(join(folder, "retrysafe-report", "report.md"), "utf8")).toContain(
        "**Result: SAFE.**",
      );
      expect(readFileSync(join(folder, "retrysafe-report", "badge.svg"), "utf8")).toContain(
        'aria-label="RetrySafe: safe on lost response"',
      );
    },
    SLOW,
  );

  it(
    "a server that ignores keys is DUPLICATES: exit 1, a red badge, --out is honoured",
    async () => {
      const folder = dir();
      const result = await capture(
        [
          "test",
          "--tool",
          "create_charge",
          "--out",
          "out/here",
          "--",
          ...serverArgs(folder, IGNORING),
        ],
        folder,
      );
      expect(result.code).toBe(1);
      expect(result.out).toContain("Result: DUPLICATES.");
      const report = readReport(folder, "out/here");
      expect(report.verdict).toBe("DUPLICATES");
      expect(results(report)).toMatchObject({ B: "FAIL", D: "FAIL", G: "FAIL", I: "FAIL" });
      expect(readFileSync(join(folder, "out/here", "badge.svg"), "utf8")).toContain(
        "RetrySafe: duplicates on lost response",
      );
      expect(JSON.stringify(report)).not.toContain("fake.json");
    },
    SLOW,
  );

  it("a tool that does not exist is UNTESTABLE: exit 3, a grey badge", async () => {
    const folder = dir();
    const result = await capture(
      ["test", "--tool", "nope", "--", ...serverArgs(folder, HONOURING)],
      folder,
    );
    expect(result.code).toBe(3);
    expect(result.out).toContain("Result: UNTESTABLE.");
    expect(result.out).toContain('no tool named "nope"');
    expect(readFileSync(join(folder, "retrysafe-report", "badge.svg"), "utf8")).toContain(
      "RetrySafe: untested",
    );
  });

  it("a command that cannot start is UNTESTABLE and says why", async () => {
    const folder = dir();
    const result = await capture(["test", "--", "/no/such/command"], folder);
    expect(result.code).toBe(3);
    expect(readReport(folder).problems[0]).toContain("could not be started");
  });

  it(
    "a server not pointed at the fake provider is UNTESTABLE",
    async () => {
      const folder = dir();
      const result = await capture(
        [
          "test",
          "--tool",
          "create_charge",
          "--",
          ...serverArgs(folder, { ...HONOURING, stateFile: join(folder, "own-state.jsonl") }),
        ],
        folder,
      );
      expect(result.code).toBe(3);
      expect(readReport(folder).tools[0]?.observation.ok).toBe(false);
      expect(result.out).toContain("Nothing was observed");
      expect(result.out).toContain("--http-fake <provider>");
      expect(result.out).toContain(`(known: ${Object.keys(ALL_HTTP_FAKE_PROFILES).join(", ")})`);
      expect(result.out).toContain("https://retrysafe.com/docs#quick-start");
    },
    SLOW,
  );
});

describe("retrysafe test --through-runtime", () => {
  it(
    "turns the duplicates of a key-ignoring server into PASS: no second effect",
    async () => {
      const folder = dir();
      const result = await capture(
        [
          "test",
          "--tool",
          "create_charge",
          "--through-runtime",
          "--",
          ...serverArgs(folder, IGNORING_CLAIMING_IDEMPOTENT),
        ],
        folder,
      );
      expect(result.code, result.out + result.err).toBe(0);
      const report = readReport(folder);
      expect(report.mode).toBe("through-runtime");
      expect(report.verdict).toBe("SAFE");
      expect(report.summary.duplicates).toBe(0);
      expect(results(report)).toEqual({
        A: "PASS",
        B: "PASS",
        C: "PASS",
        D: "PASS",
        E: "PASS",
        F: "PASS",
        G: "PASS",
        H: "NOT_APPLICABLE",
        I: "PASS",
        J: "PASS",
      });
      const scenarios = report.tools[0]?.scenarios ?? [];
      for (const id of ["B", "F", "G", "I", "J"]) {
        expect(scenarios.find((s) => s.id === id)?.effects.observed, id).toBe(1);
      }
      for (const id of ["B", "F", "I", "J"]) {
        // The repeat was stopped by the runtime, not sent on.
        expect(scenarios.find((s) => s.id === id)?.summary, id).toContain("stopped by RetrySafe");
      }
      expect(scenarios.find((s) => s.id === "D")?.effects.observed).toBe(1);
      expect(scenarios.find((s) => s.id === "E")?.effects.observed).toBe(2);
      expect(readFileSync(join(folder, "retrysafe-report", "report.md"), "utf8")).toContain(
        "RetrySafe runtime in front of the server",
      );
    },
    SLOW,
  );

  it(
    "the same server fails without the runtime",
    async () => {
      const folder = dir();
      const result = await capture(
        [
          "test",
          "--tool",
          "create_charge",
          "--",
          ...serverArgs(folder, IGNORING_CLAIMING_IDEMPOTENT),
        ],
        folder,
      );
      expect(result.code).toBe(1);
      expect(results(readReport(folder)).J).toBe("FAIL");
    },
    SLOW,
  );
});
