/**
 * The contract between what `retrysafe test` writes and what the results store accepts.
 *
 * Twice the harness grew a field in report.json that the published schema and the store's strict
 * ingest did not know, and the store then refused every report from a tool that was really
 * tested. Both fixes were tested apart and the join was never tested. This is the join.
 *
 * Each case runs the real harness through the real command line (from source), then:
 *   1. checks the report.json it wrote against docs/report.schema.json with a strict checker, and
 *   2. posts the very same file to the store's ingest handler and expects 201.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { main } from "@retrysafe/cli";
import { fakeServerCommand, type Report, type StdioServerConfig } from "@retrysafe/tester";
import { afterAll, describe, expect, it } from "vitest";
import { harness } from "../../apps/store/test/helpers.ts";
import { mintToken } from "../../apps/store/test/oidc-helpers.ts";
import { type Schema, unsupportedKeywords, validate } from "./helpers/json-schema.ts";

const SLOW = 180_000;
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MULTI_WRITE = join(ROOT, "packages/tester/test/fixtures/multi-write-server.mjs");
const ENV_SPY = join(ROOT, "packages/cli/test/fixtures/env-spy-server.mjs");

const SCHEMA = JSON.parse(readFileSync(join(ROOT, "docs/report.schema.json"), "utf8")) as Schema;

const work = mkdtempSync(join(tmpdir(), "retrysafe-contract-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

interface Run {
  readonly code: number;
  readonly path: string;
  readonly text: string;
  readonly report: Report;
}

let counter = 0;
async function runCli(args: string[]): Promise<Run> {
  counter += 1;
  const folder = join(work, `run-${counter}`);
  mkdirSync(folder, { recursive: true });
  const out = new PassThrough();
  const err = new PassThrough();
  out.resume();
  err.resume();
  const code = await main(["test", "--out", join(folder, "report"), ...args], {
    stdin: new PassThrough(),
    stdout: out,
    stderr: err,
    cwd: folder,
    env: { ...process.env },
  });
  const path = join(folder, "report", "report.json");
  const text = readFileSync(path, "utf8");
  return { code, path, text, report: JSON.parse(text) as Report };
}

const multiWrite = (settings: Record<string, string>, extra: string[] = []): string[] => [
  ...extra,
  ...Object.entries(settings).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
  "--",
  process.execPath,
  MULTI_WRITE,
];

const HONOURING: StdioServerConfig = {
  requireMeta: true,
  honorArgumentKey: true,
  honorMetaKey: true,
  defaultOperation: { idempotency: "keyed" },
};

function fakeServer(): string[] {
  const path = join(work, "fake-honouring.json");
  writeFileSync(path, JSON.stringify(HONOURING));
  const { command, args } = fakeServerCommand(path);
  return ["--", command, ...args];
}

/** The schema file itself, and the checker that reads it, must be trustworthy first. */
describe("the contract checker", () => {
  it("understands every keyword the schema uses", () => {
    expect(unsupportedKeywords(SCHEMA)).toEqual([]);
  });

  it("refuses a field the schema does not describe, anywhere in a report", () => {
    const base = {
      schemaVersion: 1,
      generatedAt: "2026-10-14T00:00:00.000Z",
      mode: "direct",
      server: { name: "x", version: "1", protocolVersion: "v", command: "node" },
      verdict: "UNTESTABLE",
      verdictReason: "r",
      summary: {
        toolsTested: 0,
        toolsSkipped: 0,
        toolCalls: 0,
        scenarios: { PASS: 0, FAIL: 0, NOT_APPLICABLE: 0 },
        duplicates: 0,
      },
      tools: [],
      skippedTools: [],
      problems: [],
    };
    expect(validate(SCHEMA, base)).toEqual([]);
    expect(validate(SCHEMA, { ...base, extra: 1 })).not.toEqual([]);
    expect(validate(SCHEMA, { ...base, server: { ...base.server, args: [] } })).not.toEqual([]);
    expect(validate(SCHEMA, { ...base, verdict: "MAYBE" })).not.toEqual([]);
  });
});

describe("report.json from the real harness: schema and store agree", () => {
  const cases: ReadonlyArray<{
    name: string;
    args: () => string[];
    code: number;
    verdict: Report["verdict"];
    mode: Report["mode"];
    writes?: number;
  }> = [
    {
      name: "a multi-write server that honours its key, direct",
      args: () => multiWrite({ EFFECTS_PER_CALL: "2" }),
      code: 0,
      verdict: "SAFE",
      mode: "direct",
      writes: 2,
    },
    {
      name: "the same multi-write server through the runtime",
      args: () => multiWrite({ EFFECTS_PER_CALL: "2" }, ["--through-runtime"]),
      code: 0,
      verdict: "SAFE",
      mode: "through-runtime",
      writes: 2,
    },
    {
      name: "a server that comes out UNTESTABLE",
      args: () => ["--", process.execPath, ENV_SPY, join(work, "spy.log")],
      code: 3,
      verdict: "UNTESTABLE",
      mode: "direct",
    },
    {
      name: "a multi-write server that ignores its key (DUPLICATES)",
      args: () => multiWrite({ EFFECTS_PER_CALL: "2", HONOUR_KEY: "0" }),
      code: 1,
      verdict: "DUPLICATES",
      mode: "direct",
      writes: 2,
    },
    {
      name: "a plain one-write server that honours its key",
      args: fakeServer,
      code: 0,
      verdict: "SAFE",
      mode: "direct",
      writes: 1,
    },
  ];

  for (const c of cases) {
    it(
      `${c.name}: the file matches docs/report.schema.json and the store answers 201`,
      async () => {
        const run = await runCli(c.args());
        expect(run.code).toBe(c.code);
        expect(run.report.verdict).toBe(c.verdict);
        expect(run.report.mode).toBe(c.mode);

        // 1. The published schema describes exactly what was written.
        expect(validate(SCHEMA, JSON.parse(run.text))).toEqual([]);

        // The new field is really in the file for a tool that was tested, and absent otherwise.
        const tested = run.report.tools.filter((t) => t.observation.ok);
        if (c.writes !== undefined) {
          expect(tested.length).toBeGreaterThan(0);
          for (const tool of tested) {
            expect(tool.observation.writesPerAction).toBe(c.writes);
          }
        } else {
          expect(tested).toEqual([]);
        }

        // 2. The store accepts that same file, byte for byte.
        const store = harness();
        const res = await store.post(run.text);
        const body = (await res.json()) as { error?: { issues?: unknown } } & Record<
          string,
          string
        >;
        expect(res.status, JSON.stringify(body.error ?? body)).toBe(201);
        expect(body.slug).toBeTruthy();
        const row = store.db.raw.prepare("SELECT result FROM reports WHERE id = ?").get(body.id) as
          | { result: string }
          | undefined;
        expect(row?.result).toBe(c.verdict);
      },
      SLOW,
    );
  }

  it(
    "the store still refuses a report with a field the reporter does not write",
    async () => {
      const run = await runCli(multiWrite({ EFFECTS_PER_CALL: "2" }));
      const report = JSON.parse(run.text) as { tools: { observation: Record<string, unknown> }[] };
      const tool = report.tools[0];
      expect(tool).toBeDefined();
      if (tool === undefined) return;
      tool.observation.somethingNew = 1;
      expect(validate(SCHEMA, report)).not.toEqual([]);
      const res = await harness().post(report);
      expect(res.status).toBe(422);
    },
    SLOW,
  );
});

/**
 * The repository field. The harness writes it in GitHub Actions (from GITHUB_REPOSITORY), the
 * published schema describes it, and the store sets a badge only for an upload whose signed
 * GitHub identity token names the same repository.
 */
describe("report.json from the real harness: the repository field and a signed upload", () => {
  async function withRepositoryEnv(value: string | undefined, run: () => Promise<void>) {
    const before = process.env.GITHUB_REPOSITORY;
    if (value === undefined) delete process.env.GITHUB_REPOSITORY;
    else process.env.GITHUB_REPOSITORY = value;
    try {
      await run();
    } finally {
      if (before === undefined) delete process.env.GITHUB_REPOSITORY;
      else process.env.GITHUB_REPOSITORY = before;
    }
  }

  it(
    "writes GITHUB_REPOSITORY into the report, the schema allows it, and a token for that repository sets the badge",
    async () => {
      await withRepositoryEnv("Acme/Widgets-MCP", async () => {
        const run = await runCli(fakeServer());
        expect(run.report.repository).toBe("Acme/Widgets-MCP");
        expect(validate(SCHEMA, JSON.parse(run.text))).toEqual([]);

        const store = harness();
        const anonymous = await store.post(run.text);
        expect(anonymous.status).toBe(201);
        const { slug } = (await anonymous.json()) as { slug: string };
        expect(await (await store.get(`/badge/${slug}.svg`)).text()).toContain("not verified");

        const token = await mintToken("acme/widgets-mcp");
        const signed = await store.postWithToken(run.text, token);
        expect(signed.status).toBe(201);
        expect(((await signed.json()) as { verified: boolean }).verified).toBe(true);
        expect(await (await store.get(`/badge/${slug}.svg`)).text()).toContain(
          "safe on lost response",
        );

        // A token for another repository does not.
        const other = harness();
        const refused = await other.postWithToken(run.text, await mintToken("mallory/widgets-mcp"));
        expect(((await refused.json()) as { verified: boolean }).verified).toBe(false);
        expect(await (await other.get(`/badge/${slug}.svg`)).text()).toContain("not verified");
      });
    },
    SLOW,
  );

  it(
    "writes no repository outside GitHub Actions, or for a value that is not owner/name",
    async () => {
      for (const value of [undefined, "", "not-a-repository", "a/b/c", "https://github.com/a/b"]) {
        await withRepositoryEnv(value, async () => {
          const run = await runCli(fakeServer());
          expect(Object.keys(run.report), String(value)).not.toContain("repository");
          expect(validate(SCHEMA, JSON.parse(run.text))).toEqual([]);
        });
      }
    },
    SLOW,
  );

  it("the schema refuses a repository that is not owner/name", () => {
    const base = JSON.parse(
      JSON.stringify({
        schemaVersion: 1,
        generatedAt: "2026-10-14T00:00:00.000Z",
        mode: "direct",
        server: { name: "x", version: "1", protocolVersion: "v", command: "node" },
        verdict: "UNTESTABLE",
        verdictReason: "r",
        summary: {
          toolsTested: 0,
          toolsSkipped: 0,
          toolCalls: 0,
          scenarios: { PASS: 0, FAIL: 0, NOT_APPLICABLE: 0 },
          duplicates: 0,
        },
        tools: [],
        skippedTools: [],
        problems: [],
      }),
    );
    expect(validate(SCHEMA, { ...base, repository: "acme/widgets" })).toEqual([]);
    expect(validate(SCHEMA, { ...base, repository: "acme" })).not.toEqual([]);
    expect(validate(SCHEMA, { ...base, repository: "a/b/c" })).not.toEqual([]);
    expect(validate(SCHEMA, { ...base, repository: 5 })).not.toEqual([]);
  });
});
