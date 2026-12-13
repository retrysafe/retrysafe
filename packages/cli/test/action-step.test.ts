import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The GitHub Action's shell step, run on this machine with the same inputs the runner would
 * give it. The step's bash is cut out of action/action.yml, so a change to the file is a change
 * to what is tested. It runs the built command line (CI builds before it tests).
 */
const ACTION_YML = fileURLToPath(new URL("../../../action/action.yml", import.meta.url));
const CLI_BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const SPY_SOURCE = fileURLToPath(new URL("./fixtures/env-spy-server.mjs", import.meta.url));

/**
 * The action splits its command input on spaces, so the server it starts must live at a path
 * with none. This repository's folder may have spaces in it; a copy in the temp folder does not.
 */
function spyAndLog(): { spy: string; log: string } {
  const folder = mkdtempSync(join(tmpdir(), "retrysafe-action-spy-"));
  const spy = join(folder, "env-spy-server.mjs");
  copyFileSync(SPY_SOURCE, spy);
  return { spy, log: join(folder, "spy.log") };
}

/** The `run: |` script of the step named "Run retrysafe test". */
function testStepScript(): string {
  const lines = readFileSync(ACTION_YML, "utf8").split("\n");
  const start = lines.findIndex((line) => line.trim() === "- name: Run retrysafe test");
  expect(start, "the step is in action.yml").toBeGreaterThan(-1);
  const run = lines.findIndex((line, i) => i > start && line.trim() === "run: |");
  const out: string[] = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() !== "" && !line.startsWith("        ")) break;
    out.push(line.slice(8));
  }
  return out.join("\n");
}

function runStep(inputs: Record<string, string>) {
  expect(existsSync(CLI_BIN), "run pnpm build first: the action runs the built command line").toBe(
    true,
  );
  const folder = mkdtempSync(join(tmpdir(), "retrysafe-action-"));
  const script = join(folder, "step.sh");
  writeFileSync(script, testStepScript());
  const output = join(folder, "github-output");
  const summary = join(folder, "github-summary");
  writeFileSync(output, "");
  writeFileSync(summary, "");
  const result = spawnSync("bash", [script], {
    cwd: folder,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      RS_TOOL: "",
      RS_ARGS: "",
      RS_ENV: "",
      RS_PASS_ENV: "",
      RS_HTTP_FAKE: "",
      RS_PROFILE: "",
      RS_THROUGH_RUNTIME: "false",
      RS_OUT: "retrysafe-report",
      RS_CLI_PATH: CLI_BIN,
      RS_CLI_VERSION: "0.1.0",
      RS_COMMAND: "",
      ...inputs,
    },
  });
  return {
    folder,
    log: `${result.stdout}${result.stderr}`,
    outputs: readFileSync(output, "utf8"),
  };
}

// Made up. Shaped like a live Stripe key. Not a credential.
const KEY = "sk_live_PROBEnotrealPROBE";

describe("the GitHub Action's test step", () => {
  it.each([
    ["--api-key=KEY", `--api-key=${KEY}`],
    ["--api-key KEY", `--api-key ${KEY}`],
    ["a Bearer header split on spaces", `--header Authorization: Bearer ${KEY}`],
    ["a URL with the key in its query", `https://mcp.example.com/mcp?api_key=${KEY}`],
    ["a token with no live marker but a GitLab shape", "--token glcbt-PROBEnotrealPROBE"],
  ])(
    "refuses a live key in the command input (%s), starts nothing, and never prints it",
    (_label, tail) => {
      const { spy, log } = spyAndLog();
      const run = runStep({ RS_COMMAND: `${process.execPath} ${spy} ${log} ${tail}` });
      expect(run.outputs).toContain("verdict=ERROR");
      expect(run.outputs).toContain("exit-code=2");
      expect(run.log).toContain("refusing to start the server");
      expect(run.log).not.toContain("PROBEnotreal");
      expect(run.log).not.toContain("sk_live");
      expect(run.outputs).not.toContain("PROBEnotreal");
      expect(existsSync(log), "the server was never started").toBe(false);
      expect(existsSync(join(run.folder, "retrysafe-report", "report.json"))).toBe(false);
    },
  );

  it.each([
    ["a Stripe key", { charge: "ch_1", api_key: KEY }, "args.api_key"],
    [
      "a nested DigitalOcean token",
      { droplet: { auth: { token: "dop_v1_PROBEnotrealPROBEnotreal" } } },
      "args.droplet.auth.token",
    ],
    ["a key in a list", { keys: ["a", "glcbt-PROBEnotrealPROBEnotreal"] }, "args.keys[1]"],
  ])("refuses %s in the args input, starts nothing, and never prints it", (_label, value, path) => {
    const { spy, log } = spyAndLog();
    const run = runStep({
      RS_COMMAND: `${process.execPath} ${spy} ${log}`,
      RS_TOOL: "create_refund",
      RS_ARGS: JSON.stringify(value),
    });
    expect(run.outputs).toContain("verdict=ERROR");
    expect(run.outputs).toContain("exit-code=2");
    expect(run.log).toContain("refusing to start the server");
    expect(run.log).toContain(`The tool argument ${path}`);
    expect(run.log).not.toContain("PROBEnotreal");
    expect(run.log).not.toContain("sk_live");
    expect(run.outputs).not.toContain("PROBEnotreal");
    expect(existsSync(log), "the server was never started").toBe(false);
    expect(existsSync(join(run.folder, "retrysafe-report", "report.json"))).toBe(false);
  });

  it("refuses an AWS key id in the command input when the secret is in the env input", () => {
    const { spy, log } = spyAndLog();
    const run = runStep({
      RS_COMMAND: `${process.execPath} ${spy} ${log} --access-key=AKIAQZPROBEN0TREAL12`,
      RS_ENV: "AWS_SECRET_ACCESS_KEY=madeup",
    });
    expect(run.outputs).toContain("verdict=ERROR");
    expect(run.outputs).toContain("exit-code=2");
    expect(run.log).toContain("an AWS access key");
    expect(run.log).not.toContain("AKIAQZ");
    expect(existsSync(log), "the server was never started").toBe(false);
  });

  it("a test key in the args input still runs the server", () => {
    const { spy, log } = spyAndLog();
    const run = runStep({
      RS_COMMAND: `${process.execPath} ${spy} ${log}`,
      RS_TOOL: "create_refund",
      RS_ARGS: JSON.stringify({ charge: "ch_1", api_key: "sk_test_0000000000000000" }),
    });
    expect(run.log).not.toContain("refusing to start");
    expect(existsSync(log), `the server was started: ${run.log}`).toBe(true);
  });

  it("a test key in the command input still runs the server", () => {
    const { spy, log } = spyAndLog();
    const run = runStep({
      RS_COMMAND: `${process.execPath} ${spy} ${log} --api-key=sk_test_0000000000000000`,
    });
    expect(run.log).not.toContain("refusing to start");
    expect(existsSync(log), `the server was started: ${run.log}`).toBe(true);
    expect(run.outputs).toContain("verdict=UNTESTABLE");
  });
});

/** A folder with an `npx` that only writes down its arguments. Nothing is downloaded. */
function stubNpx(): { bin: string; log: string } {
  const folder = mkdtempSync(join(tmpdir(), "retrysafe-action-npx-"));
  const log = join(folder, "npx.log");
  writeFileSync(join(folder, "npx"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexit 0\n`);
  chmodSync(join(folder, "npx"), 0o755);
  return { bin: folder, log };
}

describe("the GitHub Action's choice of command line", () => {
  it("with no cli-path it runs the published package at the exact version, through npx", () => {
    const { spy, log } = spyAndLog();
    const npx = stubNpx();
    const run = runStep({
      RS_CLI_PATH: "",
      RS_CLI_VERSION: "0.1.0",
      PATH: `${npx.bin}:${process.env.PATH ?? ""}`,
      RS_COMMAND: `${process.execPath} ${spy} ${log}`,
    });
    const called = readFileSync(npx.log, "utf8");
    expect(called).toMatch(/^--yes @retrysafe\/cli@0\.1\.0 test --out retrysafe-report -- /);
    expect(run.outputs).toContain("verdict=SAFE");
  });

  it.each(["latest", "^0.1.0", "0.1", "0.1.0 && echo hi", ""])(
    "with no cli-path and the version %j it stops with ERROR and runs nothing",
    (version) => {
      const { spy, log } = spyAndLog();
      const npx = stubNpx();
      const run = runStep({
        RS_CLI_PATH: "",
        RS_CLI_VERSION: version,
        PATH: `${npx.bin}:${process.env.PATH ?? ""}`,
        RS_COMMAND: `${process.execPath} ${spy} ${log}`,
      });
      expect(run.outputs).toContain("verdict=ERROR");
      expect(run.outputs).toContain("exit-code=2");
      expect(run.log).toContain("exact version");
      expect(existsSync(npx.log), "npx was not called").toBe(false);
      expect(existsSync(log), "the server was never started").toBe(false);
    },
  );

  it("with a cli-path it runs that file and does not call npx, whatever the version says", () => {
    const { spy, log } = spyAndLog();
    const npx = stubNpx();
    runStep({
      RS_CLI_VERSION: "latest",
      PATH: `${npx.bin}:${process.env.PATH ?? ""}`,
      RS_COMMAND: `${process.execPath} ${spy} ${log}`,
    });
    expect(existsSync(npx.log), "npx was not called").toBe(false);
    expect(existsSync(log), "the server was started through the built command line").toBe(true);
  });
});
