import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The GitHub Action's "Send history to RetrySafe" step, run on this machine with the inputs the
 * runner would give it. The step's bash is cut out of action/action.yml, so a change to the file
 * is a change to what is tested. A stand-in command line records how it was called.
 */
const ACTION_YML = fileURLToPath(new URL("../../../action/action.yml", import.meta.url));
const NAME = "- name: Send history to RetrySafe";

// Made up. Not a credential.
const TEAM_KEY = `rst_${"b".repeat(64)}`;

function stepLines(): string[] {
  const lines = readFileSync(ACTION_YML, "utf8").split("\n");
  const start = lines.findIndex((line) => line.trim() === NAME);
  expect(start, "the step is in action.yml").toBeGreaterThan(-1);
  return lines.slice(start);
}

function stepScript(): string {
  const lines = stepLines();
  const run = lines.findIndex((line) => line.trim() === "run: |");
  const out: string[] = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() !== "" && !line.startsWith("        ")) break;
    out.push(line.slice(8));
  }
  return out.join("\n");
}

function runStep(inputs: Record<string, string>) {
  const folder = mkdtempSync(join(tmpdir(), "retrysafe-action-history-"));
  const script = join(folder, "step.sh");
  writeFileSync(script, stepScript());
  const fake = join(folder, "fake-cli.mjs");
  const record = join(folder, "call.json");
  writeFileSync(
    fake,
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), key: process.env.RETRYSAFE_TEAM_KEY ?? null }));
console.log("fake upload done");
process.exitCode = process.env.FAKE_EXIT === "1" ? 1 : 0;
`,
  );
  const result = spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      RS_HISTORY_UPLOAD: "true",
      RS_HISTORY_LEDGER: "",
      RS_HISTORY_SITE: "https://retrysafe.com",
      RS_CLI_PATH: fake,
      RETRYSAFE_TEAM_KEY: TEAM_KEY,
      ...inputs,
    },
  });
  const call = existsSync(record)
    ? (JSON.parse(readFileSync(record, "utf8")) as { argv: string[]; key: string | null })
    : null;
  return { call, status: result.status, log: `${result.stdout}${result.stderr}` };
}

describe("the GitHub Action's history step", () => {
  it("HIST-ACTION-1 runs only when asked: the step is conditional on the input", () => {
    const head = stepLines().slice(0, 4).join("\n");
    expect(head).toContain("inputs.history-upload == 'true'");
    expect(readFileSync(ACTION_YML, "utf8")).toMatch(/history-upload:[\s\S]*?default: "false"/);
  });

  it("HIST-ACTION-2 sends nothing when the input is off", () => {
    const run = runStep({ RS_HISTORY_UPLOAD: "false" });
    expect(run.call).toBeNull();
    expect(run.status).toBe(0);
  });

  it("HIST-ACTION-3 sends nothing, with a warning, when the key is empty", () => {
    for (const empty of ["", undefined]) {
      const run = runStep(
        empty === undefined ? { RETRYSAFE_TEAM_KEY: "" } : { RETRYSAFE_TEAM_KEY: empty },
      );
      expect(run.call).toBeNull();
      expect(run.status).toBe(0);
      expect(run.log).toContain("::warning::");
      expect(run.log).toContain("team-key is empty");
    }
  });

  it("HIST-ACTION-4 runs the upload with the key in the environment only, and never prints it", () => {
    const run = runStep({ RS_HISTORY_LEDGER: "a.db\nb.db\n" });
    expect(run.status).toBe(0);
    expect(run.call?.key).toBe(TEAM_KEY);
    expect(run.call?.argv).toEqual([
      "history",
      "upload",
      "--site",
      "https://retrysafe.com",
      "--ledger",
      "a.db",
      "--ledger",
      "b.db",
    ]);
    // Not an option on the command line; only masked, never echoed.
    expect(JSON.stringify(run.call?.argv)).not.toContain(TEAM_KEY);
    expect(run.log).toContain(`::add-mask::${TEAM_KEY}`);
    expect(run.log.replace(`::add-mask::${TEAM_KEY}`, "")).not.toContain(TEAM_KEY);
  });

  it("HIST-ACTION-5 an address that is not https is refused, and a failed upload never fails the job", () => {
    const http = runStep({ RS_HISTORY_SITE: "http://example.com" });
    expect(http.call).toBeNull();
    expect(http.log).toContain("https://");
    const failed = runStep({ FAKE_EXIT: "1" });
    expect(failed.call).not.toBeNull();
    expect(failed.status).toBe(0);
    expect(failed.log).toContain("::warning::");
    expect(failed.log.replace(`::add-mask::${TEAM_KEY}`, "")).not.toContain(TEAM_KEY);
  });

  it("HIST-ACTION-6 the CI marker goes by default and is left out with history-ci-marker set to false", () => {
    expect(readFileSync(ACTION_YML, "utf8")).toMatch(/history-ci-marker:[\s\S]*?default: "true"/);
    const defaults = runStep({});
    expect(defaults.call?.argv).not.toContain("--no-ci");
    const explicit = runStep({ RS_HISTORY_CI: "true" });
    expect(explicit.call?.argv).not.toContain("--no-ci");
    const empty = runStep({ RS_HISTORY_CI: "" });
    expect(empty.call?.argv).not.toContain("--no-ci");
    for (const off of ["false", "False", "FALSE", "no", "0"]) {
      const run = runStep({ RS_HISTORY_CI: off });
      expect(run.status, off).toBe(0);
      expect(run.call?.argv, off).toEqual([
        "history",
        "upload",
        "--site",
        "https://retrysafe.com",
        "--no-ci",
      ]);
      expect(run.call?.key, off).toBe(TEAM_KEY);
    }
  });
});
