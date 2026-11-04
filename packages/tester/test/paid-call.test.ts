/**
 * The cost line (owner ruling 2, October 28) through the harness's own path: `TrafficBook.judgeAt`
 * sets `paidCall`, the runner records it on the set-aside request, the reporter writes one sentence.
 * The verdict never changes. The free CLI never turns the behaviour rule on, so it never gets the
 * sentence. The pure rule is pinned in repeat-shape.test.ts (PAIDCALL-U1) and the wording in
 * reporter.test.ts (PAIDCALL-R1 to R6).
 *
 * PAIDCALL-H1  judgeAt: a model body at a listed host is paid; at an unlisted host, and for a free
 *              endpoint at a listed host, it is not; the shape (and so the verdict) is the same.
 * PAIDCALL-H2  a real harness run with the rule on: a repeated model call at api.openai.com is
 *              Unclear with the sentence; at an unlisted host it is Unclear with none.
 * PAIDCALL-H3  the rule off (the free CLI): no set-aside repeat, so no sentence.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  bodyFactsOf,
  buildReport,
  GENERIC_PROFILE,
  HttpFakeObserver,
  HttpFakeProvider,
  type ObservedEffect,
  runHarness,
} from "../src/index.ts";
import { TrafficBook } from "../src/runner.ts";

const SERVER = fileURLToPath(new URL("./fixtures/model-call-server.mjs", import.meta.url));
const SLOW = 180_000;
const SENTENCE = (host: string) =>
  `When the reply was lost and the call was repeated, this tool paid for a second request to ${host}.`;

const MODEL_BODY = JSON.stringify({
  model: "gpt-4o",
  max_tokens: 64,
  messages: [{ role: "user", content: "hello" }],
});

function effect(host: string, path: string, body = MODEL_BODY): ObservedEffect {
  return {
    id: `${host}${path}`,
    operation: "ask_model",
    idempotencyKey: null,
    host,
    method: "POST",
    path,
    bodyFacts: () => bodyFactsOf(body, []),
    requestDigest: () => `${host}${path}${body}`,
  };
}

describe("PAIDCALL-H1: TrafficBook.judgeAt sets paidCall for a paid call only", () => {
  const book = new TrafficBook({} as never);
  book.describe({ name: "ask_model", description: "Answers a question." });

  it("a model body at a listed host is paid", () => {
    const judged = book.judgeAt("ask_model", [effect("api.openai.com", "/v1/chat/completions")]);
    expect(judged.shape?.why).toBe("read-address");
    expect(judged.paidCall).toBe(true);
  });

  it("the same call at an unlisted host, or the stand-in, is not paid, and reads the same", () => {
    for (const host of ["llm.example.com", "localhost:11434", "standin.retrysafe.test"]) {
      const judged = book.judgeAt("ask_model", [effect(host, "/v1/chat/completions")]);
      expect(judged.shape?.why, host).toBe("read-address");
      expect(judged.paidCall, host).toBeUndefined();
    }
  });

  it("a free endpoint at a listed host is not paid, whatever the body says", () => {
    const judged = book.judgeAt("ask_model", [
      effect("api.anthropic.com", "/v1/messages/count_tokens"),
    ]);
    expect(judged.shape).toBeDefined();
    expect(judged.paidCall).toBeUndefined();
  });

  it("a model body at a listed host with no read word is paid and still Unclear", () => {
    const judged = book.judgeAt("ask_model", [effect("api.anthropic.com", "/v1/messages")]);
    // Nothing in the address says it reads; the tool's own description does. Unclear either way.
    expect(judged.shape?.why).toBe("read-tool");
    expect(judged.paidCall).toBe(true);
  });
});

const open: HttpFakeProvider[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((f) => f.close()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function run(judge: boolean, modelHost: string) {
  const fake = new HttpFakeProvider({ profile: GENERIC_PROFILE, keepRequestText: true });
  open.push(fake);
  const url = await fake.listen();
  const dir = mkdtempSync(join(tmpdir(), "rs-paidcall-"));
  dirs.push(dir);
  const observer = new HttpFakeObserver(
    () => fake.effects(),
    () => true,
    // The test counts no model host: it is judged by behaviour alone.
    (e) => e.host !== modelHost,
    () => true,
    { textOf: (e) => fake.textOf(e.id) },
  );
  const result = await runHarness({
    server: {
      command: process.execPath,
      args: [SERVER],
      env: { FAKE_URL: url, MODEL_HOST: modelHost },
    },
    provider: { env: {}, observer },
    workdir: join(dir, "work"),
    replyTimeoutMs: 3000,
    judgeTraffic: judge,
  });
  return { result, report: buildReport(result, {}) };
}

describe("PAIDCALL-H2: a real run with the behaviour rule on", () => {
  it(
    "a repeated model call at api.openai.com stays Unclear and names the cost",
    async () => {
      const { report, result } = await run(true, "api.openai.com");
      const tool = report.tools.find((t) => t.name === "ask_model");
      expect(tool?.verdict).toBe("UNTESTABLE");
      expect(tool?.verdictReason).toContain(SENTENCE("api.openai.com"));
      const flagged = result.tools
        .flatMap((t) => t.scenarios)
        .flatMap((s) => s.noSecondEffect ?? []);
      expect(flagged.length).toBeGreaterThan(0);
      expect(flagged.every((r) => r.paidCall === true)).toBe(true);
      expect(report.verdict).toBe("UNTESTABLE");
    },
    SLOW,
  );

  it(
    "the same call at a host on no list stays Unclear with no cost sentence",
    async () => {
      const { report, result } = await run(true, "llm.example.test");
      const tool = report.tools.find((t) => t.name === "ask_model");
      expect(tool?.verdict).toBe("UNTESTABLE");
      expect(tool?.verdictReason).not.toContain("paid for a second request");
      const flagged = result.tools
        .flatMap((t) => t.scenarios)
        .flatMap((s) => s.noSecondEffect ?? []);
      expect(flagged.length).toBeGreaterThan(0);
      expect(flagged.some((r) => r.paidCall === true)).toBe(false);
    },
    SLOW,
  );
});

describe("PAIDCALL-H3: the rule off (the free CLI) never produces the sentence", () => {
  it(
    "no request is set aside as a no-second-effect shape, so no cost line",
    async () => {
      const { report, result } = await run(false, "api.openai.com");
      const flagged = result.tools
        .flatMap((t) => t.scenarios)
        .flatMap((s) => s.noSecondEffect ?? []);
      expect(flagged).toEqual([]);
      expect(JSON.stringify(report)).not.toContain("paid for a second request");
    },
    SLOW,
  );
});
