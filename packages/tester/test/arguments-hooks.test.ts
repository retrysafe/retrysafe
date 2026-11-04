import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildReport,
  type HarnessOptions,
  type HarnessResult,
  type RepairRequest,
  runHarness,
  stateFileProviderAdapter,
} from "../src/index.ts";

const SLOW = 120_000;
const SERVER = fileURLToPath(new URL("./fixtures/picky-server.mjs", import.meta.url));

async function run(extra: Partial<HarnessOptions> = {}): Promise<HarnessResult> {
  const dir = mkdtempSync(join(tmpdir(), "retrysafe-picky-"));
  try {
    const provider = await stateFileProviderAdapter.bind(join(dir, "provider"));
    return await runHarness({
      server: { command: process.execPath, args: [SERVER] },
      provider,
      workdir: join(dir, "work"),
      scenarios: [],
      ...extra,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const byName = (result: HarnessResult, name: string) => result.tools.find((t) => t.name === name);

describe("a server that turns made-up arguments down", () => {
  it(
    "without help, the tool is not testable and a read-only claimer is skipped",
    async () => {
      const result = await run();
      expect(byName(result, "create_note")?.observation.ok).toBe(false);
      expect(byName(result, "create_note")?.observation.detail).toMatch(/error/);
      expect(result.skippedTools.map((t) => t.name).sort()).toEqual(["delete_note", "list_notes"]);
    },
    SLOW,
  );

  it(
    "reads the server's message and tries other arguments (repairArgs)",
    async () => {
      const seen: RepairRequest[] = [];
      const result = await run({
        repairArgs: (request) => {
          seen.push(request);
          return request.answer.includes('"alpha"')
            ? { ...request.args, project: "alpha" }
            : undefined;
        },
      });
      expect(byName(result, "create_note")?.observation.ok).toBe(true);
      const request = seen.find((r) => r.tool.name === "create_note");
      expect(request).toMatchObject({ kind: "error", attempt: 1 });
      expect(request?.answer).toContain("unknown project");
      // The made-up arguments held no key.
      expect(JSON.stringify(request?.args)).not.toMatch(/idempotency/i);
    },
    SLOW,
  );

  it(
    "tries again when the call did nothing and said nothing, with kind no-effect",
    async () => {
      const seen: RepairRequest[] = [];
      const result = await run({
        repairArgs: (request) => {
          seen.push(request);
          return request.tool.name === "quiet_note" && request.args.commit !== true
            ? { ...request.args, commit: true }
            : undefined;
        },
      });
      expect(byName(result, "quiet_note")?.observation.ok).toBe(true);
      expect(seen.find((r) => r.tool.name === "quiet_note")).toMatchObject({
        kind: "no-effect",
        answer: "preview only",
      });
    },
    SLOW,
  );

  it(
    "stops after the allowed number of corrections, and every try counts against the call limit",
    async () => {
      let calls = 0;
      const result = await run({
        tool: "create_note",
        args: { title: "x" },
        maxRepairs: 2,
        repairArgs: (request) => {
          calls += 1;
          return { ...request.args, n: calls };
        },
      });
      expect(calls).toBe(2);
      expect(byName(result, "create_note")?.observation.ok).toBe(false);
      // The first try and two corrections, one plain call each (a failed call stops calibration).
      expect(result.toolCalls).toBe(3);
    },
    SLOW,
  );

  it(
    "uses arguments the caller chose from the tool's listing (argsFor)",
    async () => {
      const result = await run({
        argsFor: (tool) =>
          tool.name === "create_note" ? { project: "alpha", title: "t" } : undefined,
      });
      expect(byName(result, "create_note")?.observation.ok).toBe(true);
    },
    SLOW,
  );

  it(
    "tests a tool that claims to be read-only when asked to, and says its label is false",
    async () => {
      const result = await run({
        testAlso: (tool) => /^delete_/.test(String(tool.name)),
        argsFor: (tool) => (tool.name === "delete_note" ? { note_id: "n1" } : undefined),
      });
      expect(byName(result, "delete_note")?.observation.ok).toBe(true);
      expect(result.problems.join(" ")).toMatch(
        /"delete_note" says it is read-only, but a plain call/,
      );
      // list_notes was not asked for, so it is still skipped.
      expect(result.skippedTools.map((t) => t.name)).toEqual(["list_notes"]);
      const report = buildReport(result, {});
      expect(report.problems.join(" ")).toMatch(/read-only label is not true/);
    },
    SLOW,
  );

  it(
    "a read-only tool that really only reads is not reported as lying",
    async () => {
      const result = await run({ testAlso: (tool) => tool.name === "list_notes" });
      expect(byName(result, "list_notes")?.observation.ok).toBe(false);
      expect(result.problems.join(" ")).not.toMatch(/list_notes/);
    },
    SLOW,
  );

  it(
    "tests tools in the order the caller asks for when there are more than fit",
    async () => {
      const result = await run({
        maxTools: 1,
        toolPriority: (tool) => (tool.name === "quiet_note" ? 0 : 1),
      });
      expect(result.tools.map((t) => t.name)).toEqual(["quiet_note"]);
      expect(result.skippedTools.some((t) => t.name === "create_note")).toBe(true);
    },
    SLOW,
  );

  it(
    "hands every plain call's answer to onReply",
    async () => {
      const replies: Array<[string, string | undefined]> = [];
      await run({
        tool: "create_note",
        args: { project: "alpha", title: "t" },
        onReply: (name, reply) => replies.push([name, reply.text]),
      });
      expect(replies.length).toBeGreaterThanOrEqual(2);
      expect(replies[0]?.[0]).toBe("create_note");
      expect(replies[0]?.[1]).toMatch(/"id":"create_note_/);
    },
    SLOW,
  );
});
