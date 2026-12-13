import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MAX_REPORT_BYTES, slugFromName } from "../src/schema.ts";
import {
  duplicatesReport,
  readReportFile,
  reportWith,
  scenario,
  syntheticReports,
  toolWith,
  untestableReport,
  validReport,
} from "./fixtures.ts";
import { harness } from "./helpers.ts";

async function errorOf(res: Response) {
  const body = (await res.json()) as {
    error: { code: string; message: string; issues?: { path: string; message: string }[] };
  };
  return body.error;
}

function count(h: ReturnType<typeof harness>, table: string): number {
  const row = h.db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  return row.n;
}

describe("POST /v1/reports: valid input", () => {
  it("stores a valid report and returns links", async () => {
    const h = harness();
    const res = await h.post(validReport());
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, string>;
    expect(body.id).toMatch(/^rpt_[a-f0-9]{24}$/);
    expect(body.slug).toBe("example-mail-mcp");
    expect(body.report_url).toBe("https://store.test/report/example-mail-mcp");
    expect(body.badge_url).toBe("https://store.test/badge/example-mail-mcp.svg");
    expect(body.json_url).toBe(`https://store.test/v1/reports/${body.id}`);
    expect(count(h, "reports")).toBe(1);
    const server = h.db.raw.prepare("SELECT * FROM servers").get() as Record<string, string>;
    expect(server).toMatchObject({
      slug: "example-mail-mcp",
      display_name: "Example Mail MCP",
      latest_report_id: body.id,
    });
  });

  it("accepts all three verdicts", async () => {
    const h = harness();
    for (const report of [validReport(), duplicatesReport(), untestableReport()]) {
      expect((await h.post(report)).status).toBe(201);
    }
    expect(count(h, "servers")).toBe(3);
  });

  it("keeps the newest report as the server's latest", async () => {
    const h = harness();
    await h.post(validReport());
    const second = (await (await h.post(validReport())).json()) as { id: string };
    const row = h.db.raw.prepare("SELECT latest_report_id FROM servers").get() as {
      latest_report_id: string;
    };
    expect(row.latest_report_id).toBe(second.id);
    expect(count(h, "reports")).toBe(2);
    expect(count(h, "servers")).toBe(1);
  });

  it("accepts a report made with the runtime in front, and keeps the mode", async () => {
    const h = harness();
    const report = validReport({ mode: "through-runtime" });
    expect((await h.post(report)).status).toBe(201);
    const row = h.db.raw.prepare("SELECT scenarios_json FROM reports").get() as {
      scenarios_json: string;
    };
    expect(JSON.parse(row.scenarios_json).mode).toBe("through-runtime");
  });

  it("keeps a harness version when the report carries one, and works without it", async () => {
    const h = harness();
    const withVersion = validReport({ harnessVersion: "0.1.0" });
    expect((await h.post(withVersion)).status).toBe(201);
    const row = h.db.raw.prepare("SELECT scenarios_json FROM reports").get() as {
      scenarios_json: string;
    };
    expect(JSON.parse(row.scenarios_json).harness).toEqual({ version: "0.1.0" });
    const bad = validReport({ harnessVersion: "not a version!" });
    expect((await h.post(bad)).status).toBe(422);
  });

  it("stores a derived record, not the request trace, notes or program name", async () => {
    const h = harness();
    await h.post(validReport());
    const row = h.db.raw.prepare("SELECT scenarios_json FROM reports").get() as {
      scenarios_json: string;
    };
    const stored = JSON.parse(row.scenarios_json);
    expect(stored).toMatchObject({
      schema_version: 1,
      server: { slug: "example-mail-mcp", name: "Example Mail MCP", version: "1.4.0" },
      mode: "direct",
      result: "SAFE",
      generated_at: "2026-10-12T10:00:00.000Z",
    });
    const text = row.scenarios_json;
    expect(text).not.toContain("requests");
    expect(text).not.toContain("rs-send-email");
    expect(text).not.toContain("first call: lost");
    expect(text).not.toContain("example-server");
    expect(text).not.toContain("claimedAnnotations");
    expect(stored.tools[0].scenarios[0]).toEqual({
      id: "A",
      result: "PASS",
      note: "The server acted once and the repeat did not act again.",
    });
  });
});

describe("POST /v1/reports: reports as retrysafe test writes them", () => {
  it("ingests every synthetic report committed as a fixture, with 201", async () => {
    const reports = syntheticReports();
    expect(reports.length).toBeGreaterThanOrEqual(3);
    const verdicts = new Set(reports.map((r) => r.report.verdict));
    expect(verdicts).toEqual(new Set(["SAFE", "DUPLICATES", "UNTESTABLE"]));
    for (const { file, report } of reports) {
      const h = harness();
      const res = await h.post(report);
      expect(res.status, file).toBe(201);
      const body = (await res.json()) as { slug: string; result: string };
      expect(body.result, file).toBe(report.verdict);
    }
  });

  it("serves the page and the badge for a synthetic report", async () => {
    const h = harness();
    const example = syntheticReports().find((r) => r.file.startsWith("example"));
    expect(example).toBeDefined();
    const res = await h.postVerified(example?.report, "acme/example-payments-server");
    expect(res.status).toBe(201);
    const { slug } = (await res.json()) as { slug: string };
    expect(slug).toBe("example-payments-server");
    const badge = await (await h.get(`/badge/${slug}.svg`)).text();
    expect(badge).toContain("duplicates on lost response");
    const page = await (await h.get(`/report/${slug}`)).text();
    expect(page).toContain("create_charge");
    expect(page).toContain("Repeats an action when the reply is lost");
  });

  it("ingests every report in a local retrysafe test run folder, when one is present", async () => {
    // RETRYSAFE_REPORTS_DIR, or the repo's gitignored .retrysafe/report-v1 from a full run.
    // Those reports are kept locally, so a clean checkout has none.
    const dir =
      process.env.RETRYSAFE_REPORTS_DIR ??
      fileURLToPath(new URL("../../../.retrysafe/report-v1", import.meta.url));
    const files = existsSync(dir)
      ? readdirSync(dir)
          .map((d) => join(dir, d, "report.json"))
          .filter((f) => existsSync(f))
      : [];
    // Asking for a folder by name and finding nothing in it is an error, not a pass.
    if (process.env.RETRYSAFE_REPORTS_DIR) expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const h = harness();
      const res = await h.post(readReportFile(file));
      expect(res.status, file).toBe(201);
    }
  });

  it("refuses the old store-only format with a clear 422", async () => {
    const h = harness();
    const old = {
      schema_version: 1,
      server: { slug: "example-mail-mcp", name: "Example Mail MCP", version: "1.4.0" },
      harness: { version: "0.1.0" },
      result: "SAFE",
      tools: [],
    };
    const res = await h.post(old);
    expect(res.status).toBe(422);
    const error = await errorOf(res);
    expect(error.code).toBe("invalid_report");
    expect(error.message).toContain("retrysafe test");
    expect(error.issues?.some((i) => i.message === "unknown field")).toBe(true);
    expect(error.issues?.some((i) => i.path === "schemaVersion")).toBe(true);
    expect(count(h, "reports")).toBe(0);
  });

  it("derives the page address from the server name", () => {
    expect(slugFromName("Example Mail MCP")).toBe("example-mail-mcp");
    expect(slugFromName("example-payments-server")).toBe("example-payments-server");
    expect(slugFromName("Example API Server (acme, superseded)")).toBe(
      "example-api-server-acme-superseded",
    );
    expect(slugFromName("@acme/example-api-mcp")).toBe("acme-example-api-mcp");
    expect(slugFromName("  --Weird__Name--  ")).toBe("weird__name");
    expect(slugFromName("x".repeat(200))?.length).toBe(64);
    expect(slugFromName("unknown")).toBeNull();
    expect(slugFromName("!!!")).toBeNull();
    expect(slugFromName("")).toBeNull();
  });

  it("refuses a report from a server that did not announce a usable name", async () => {
    const h = harness();
    for (const name of ["unknown", "???"]) {
      const res = await h.post(validReport({ server: { ...validReport().server, name } }));
      expect(res.status, name).toBe(422);
      const error = await errorOf(res);
      expect(error.issues?.some((i) => i.path === "server.name")).toBe(true);
    }
  });
});

describe("POST /v1/reports: invalid input", () => {
  it("rejects bad JSON with 400", async () => {
    const res = await harness().post("{not json");
    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe("invalid_json");
  });

  it("rejects invalid UTF-8 with 400", async () => {
    const h = harness();
    const res = await h.call(
      new Request("https://store.test/v1/reports", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]),
      }),
    );
    expect(res.status).toBe(400);
  });

  it("rejects a non-JSON content type with 415", async () => {
    const res = await harness().post(JSON.stringify(validReport()), { contentType: "text/plain" });
    expect(res.status).toBe(415);
  });

  it("rejects unknown fields at every level", async () => {
    const h = harness();
    const cases: Record<string, (r: ReturnType<typeof validReport>) => void> = {
      top: (r) => Object.assign(r, { extra: 1 }),
      server: (r) => Object.assign(r.server, { owner: "x" }),
      summary: (r) => Object.assign(r.summary, { cost: 5 }),
      counts: (r) => Object.assign(r.summary.scenarios, { SKIPPED: 5 }),
      tool: (r) => Object.assign(r.tools[0] ?? {}, { description: "x" }),
      carrier: (r) => Object.assign(r.tools[0]?.keyCarrier ?? {}, { where: "x" }),
      observation: (r) => Object.assign(r.tools[0]?.observation ?? {}, { extra: "x" }),
      scenario: (r) => Object.assign(r.tools[0]?.scenarios[0] ?? {}, { duration_ms: 5 }),
      effects: (r) => Object.assign(r.tools[0]?.scenarios[0]?.effects ?? {}, { extra: 5 }),
      request: (r) => Object.assign(r.tools[0]?.scenarios[0]?.requests[0] ?? {}, { extra: 5 }),
    };
    for (const [name, mutate] of Object.entries(cases)) {
      const report = validReport();
      mutate(report);
      const res = await h.post(report);
      expect(res.status, name).toBe(422);
      const error = await errorOf(res);
      expect(error.code, name).toBe("invalid_report");
      expect(
        error.issues?.some((i) => i.message === "unknown field"),
        name,
      ).toBe(true);
    }
    expect(count(h, "reports")).toBe(0);
  });

  it("rejects missing fields, wrong types, enums and formats without echoing the value", async () => {
    const h = harness();
    const bad = validReport() as unknown as Record<string, unknown>;
    bad.verdict = "MAYBE";
    bad.schemaVersion = 2;
    bad.mode = "sideways";
    delete bad.problems;
    (bad.server as Record<string, unknown>).version = "has spaces!";
    (bad.summary as Record<string, unknown>).toolCalls = "lots";
    const res = await h.post(bad);
    expect(res.status).toBe(422);
    const error = await errorOf(res);
    const paths = error.issues?.map((i) => i.path) ?? [];
    expect(paths).toEqual(
      expect.arrayContaining([
        "verdict",
        "schemaVersion",
        "mode",
        "problems",
        "server.version",
        "summary.toolCalls",
      ]),
    );
    expect(JSON.stringify(error)).not.toContain("MAYBE");
    expect(JSON.stringify(error)).not.toContain("has spaces");
  });

  it("rejects duplicate tools and duplicate scenarios", async () => {
    const h = harness();
    const dupTool = validReport();
    const [tool] = dupTool.tools;
    if (tool) dupTool.tools.push(structuredClone(tool));
    expect((await h.post(dupTool)).status).toBe(422);

    const dupScenario = validReport();
    dupScenario.tools[0]?.scenarios.push(scenario("A", "PASS"));
    expect((await h.post(dupScenario)).status).toBe(422);
  });

  it("rejects a verdict that contradicts the scenarios", async () => {
    const h = harness();
    const safeWithDuplicate = validReport();
    safeWithDuplicate.tools[0]?.scenarios.push(scenario("G", "FAIL", { duplicate: true }));
    expect((await h.post(safeWithDuplicate)).status).toBe(422);

    const dupWithoutDuplicate = validReport({ verdict: "DUPLICATES" });
    expect((await h.post(dupWithoutDuplicate)).status).toBe(422);

    const safeWithNothing = validReport({ tools: [] });
    expect((await h.post(safeWithNothing)).status).toBe(422);

    const untestableWithDuplicates = duplicatesReport();
    untestableWithDuplicates.verdict = "UNTESTABLE";
    expect((await h.post(untestableWithDuplicates)).status).toBe(422);
  });

  it("lets a scenario fail without a duplicate when the report says SAFE", async () => {
    // docs/report-format.md: a scenario can FAIL without making a duplicate (E and H).
    const report = validReport();
    report.tools[0]?.scenarios.push(scenario("E", "FAIL"));
    expect((await harness().post(report)).status).toBe(201);
  });

  it("rejects control characters in free text", async () => {
    const report = validReport();
    report.server.name = "Bad\u0000Name";
    expect((await harness().post(report)).status).toBe(422);
    const lines = validReport();
    lines.verdictReason = "one\ntwo";
    expect((await harness().post(lines)).status).toBe(422);
  });

  it("rejects an empty body and a non-object body", async () => {
    const h = harness();
    expect((await h.post("")).status).toBe(400);
    expect((await h.post("[]")).status).toBe(422);
    expect((await h.post("42")).status).toBe(422);
  });
});

describe("POST /v1/reports: size cap", () => {
  it("rejects bodies over 256 KB with 413 and stores nothing", async () => {
    const h = harness();
    const big = JSON.stringify({ pad: "x".repeat(MAX_REPORT_BYTES) });
    const res = await h.post(big);
    expect(res.status).toBe(413);
    expect((await errorOf(res)).code).toBe("payload_too_large");
    expect(count(h, "reports")).toBe(0);
  });

  it("rejects an oversized body even when content-length lies or is missing", async () => {
    const h = harness();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
        for (let i = 0; i < 6; i++) controller.enqueue(chunk);
        controller.close();
      },
    });
    const res = await h.call(
      new Request("https://store.test/v1/reports", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.9" },
        body: stream,
        duplex: "half",
      } as RequestInit),
    );
    expect(res.status).toBe(413);
  });

  it("accepts a report just under the cap", async () => {
    const h = harness();
    const tools = Array.from({ length: 100 }, (_, i) =>
      toolWith("SAFE", [scenario("A", "PASS")], { name: `tool-${i}` }),
    );
    const report = reportWith("Big MCP", "SAFE", tools);
    expect(JSON.stringify(report).length).toBeLessThan(MAX_REPORT_BYTES);
    expect((await h.post(report)).status).toBe(201);
  });
});

describe("POST /v1/reports: privacy boundary", () => {
  const SECRET_VALUES: Record<string, string> = {
    stripe: "sk_live_4eC39HqLyjWDarjtT1zdp7dc",
    stripeTest: "sk_test_FAKEfakeFAKEfake00000000",
    resend: "re_123456789012345678901234",
    aws: "AKIAIOSFODNN7EXAMPLE",
    github: "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456",
    bearer: "Bearer abcdef1234567890",
    assignment: "api_key=hunter2hunter2",
    privateKey: "-----BEGIN PRIVATE KEY-----",
    email: "someone@example.com",
    card: "4242 4242 4242 4242",
    opaque: "Zq9".repeat(20),
    json: '{"amount": 5000, "currency": "usd"}',
  };

  it("rejects secrets and personal data placed in allowed free-text fields", async () => {
    const h = harness();
    for (const [name, value] of Object.entries(SECRET_VALUES)) {
      const report = validReport();
      const s = report.tools[0]?.scenarios[0];
      if (s) s.summary = value;
      const res = await h.post(report);
      expect(res.status, name).toBe(422);
      const error = await errorOf(res);
      expect(error.code, name).toBe("privacy_violation");
      // The secret itself is never echoed back.
      expect(JSON.stringify(error), name).not.toContain(value);
    }
    expect(count(h, "reports")).toBe(0);
  });

  it("rejects a credential-shaped value in a field the store does not keep", async () => {
    const h = harness();
    for (const [name, value] of Object.entries(SECRET_VALUES)) {
      const report = validReport();
      const s = report.tools[0]?.scenarios[0];
      if (s?.notes) s.notes.push(value);
      report.server.command = value;
      const res = await h.post(report);
      expect(res.status, name).toBe(422);
      expect((await errorOf(res)).code, name).toBe("privacy_violation");
    }
    expect(count(h, "reports")).toBe(0);
  });

  it("rejects secrets in the server name, tool name and verdict reason", async () => {
    const h = harness();
    const a = validReport();
    a.server.name = SECRET_VALUES.stripe ?? "";
    const b = validReport();
    b.verdictReason = `The key ${SECRET_VALUES.stripe} was used`;
    const c = validReport();
    if (c.tools[0]) c.tools[0].name = `leak-${SECRET_VALUES.aws}`;
    for (const report of [a, b, c]) {
      const res = await h.post(report);
      expect(res.status).toBe(422);
      expect((await errorOf(res)).code).toBe("privacy_violation");
    }
  });

  it("rejects fields that carry raw arguments, responses, payloads or headers", async () => {
    const h = harness();
    for (const key of [
      "arguments",
      "args",
      "payload",
      "response",
      "raw_response",
      "request_body",
      "headers",
      "Authorization",
      "api-key",
      "tool_input",
      "toolResult",
      "env",
      "stdout",
    ]) {
      const report = validReport() as unknown as Record<string, unknown>;
      (report.tools as Record<string, unknown>[])[0] = {
        ...((report.tools as Record<string, unknown>[])[0] ?? {}),
        [key]: { amount: 5000 },
      };
      const res = await h.post(report);
      expect(res.status, key).toBe(422);
      const error = await errorOf(res);
      expect(error.code, key).toBe("privacy_violation");
    }
    expect(count(h, "reports")).toBe(0);
  });

  it("rejects a report that carries an args field at the top, on a tool, in a scenario or in a request", async () => {
    const h = harness();
    const places: Record<string, (r: ReturnType<typeof validReport>) => Record<string, unknown>> = {
      top: (r) => r,
      tool: (r) => r.tools[0] as unknown as Record<string, unknown>,
      scenario: (r) => r.tools[0]?.scenarios[0] as unknown as Record<string, unknown>,
      request: (r) => r.tools[0]?.scenarios[0]?.requests[0] as Record<string, unknown>,
    };
    for (const [name, pick] of Object.entries(places)) {
      const report = validReport();
      pick(report).args = { to: "a@b.co", subject: "hi" };
      const res = await h.post(report);
      expect(res.status, name).toBe(422);
      expect((await errorOf(res)).code, name).toBe("privacy_violation");
    }
    expect(count(h, "reports")).toBe(0);
  });

  it("accepts observation.writesPerAction as a whole number from 1, and refuses anything else", async () => {
    for (const value of [1, 2, 3]) {
      const report = validReport();
      (report.tools[0] as { observation: Record<string, unknown> }).observation.writesPerAction =
        value;
      expect((await harness().post(report)).status, String(value)).toBe(201);
    }
    for (const value of [0, -1, 1.5, "2", null, 5000]) {
      const report = validReport();
      (report.tools[0] as { observation: Record<string, unknown> }).observation.writesPerAction =
        value;
      const res = await harness().post(report);
      expect(res.status, String(value)).toBe(422);
      expect(JSON.stringify(await errorOf(res))).toContain("writesPerAction");
    }
  });

  // EVIDENCE-S1 (Lane C2, October 26): the evidence a DUPLICATES tool carries passes the privacy
  // scan and the schema; a malformed one, or one with a value where a field name goes, is refused.
  it("EVIDENCE-S1 accepts a tool's evidence of field names, and refuses a malformed one", async () => {
    const evidence = () => ({
      method: "POST",
      host: "api.stripe.com",
      path: "/v1/refunds",
      count: 2,
      scenarios: ["B", "D"],
      why: "listed",
      toolsAtPlace: 1,
      carriedContent: true,
      writeSignals: ["tool-name:refund", "annotation:destructiveHint-true"],
      bodyShape: { kind: "form", fields: ["amount", "charge", "metadata.order"] },
    });
    const withEvidence = (e: Record<string, unknown>) => {
      const report = validReport();
      (report.tools[0] as unknown as Record<string, unknown>).evidence = [e];
      return report;
    };
    expect((await harness().post(withEvidence(evidence()))).status).toBe(201);
    expect(
      (await harness().post(withEvidence({ ...evidence(), carriedContent: null }))).status,
    ).toBe(201);
    const bad: Array<[string, Record<string, unknown>]> = [
      ["why", { ...evidence(), why: "guess" }],
      ["count", { ...evidence(), count: 0 }],
      ["scenarios", { ...evidence(), scenarios: ["Z"] }],
      ["fields", { ...evidence(), bodyShape: { kind: "json", fields: ["has space"] } }],
      ["kind", { ...evidence(), bodyShape: { kind: "xml", fields: [] } }],
      ["extra", { ...evidence(), value: "x" }],
      ["signal", { ...evidence(), writeSignals: ["no colon"] }],
    ];
    for (const [name, e] of bad) {
      const res = await harness().post(withEvidence(e));
      expect(res.status, name).toBe(422);
    }
    // A value where a field name goes is refused by the privacy scan.
    const leak = await harness().post(
      withEvidence({ ...evidence(), bodyShape: { kind: "json", fields: ["a@example.com"] } }),
    );
    expect(leak.status).toBe(422);
  });

  it("rejects a synthetic report with an args field added", async () => {
    const example = syntheticReports().find((r) => r.file.startsWith("example"));
    const report = structuredClone(example?.report) as Record<string, unknown>;
    (report.tools as Record<string, unknown>[])[0] = {
      ...((report.tools as Record<string, unknown>[])[0] ?? {}),
      args: { title: "x" },
    };
    const res = await harness().post(report);
    expect(res.status).toBe(422);
    expect((await errorOf(res)).code).toBe("privacy_violation");
  });

  it("rejects a synthetic report with a credential-shaped value added", async () => {
    const example = syntheticReports().find((r) => r.file.startsWith("example"));
    const report = structuredClone(example?.report);
    expect(report).toBeDefined();
    if (report?.tools[0]) report.tools[0].verdictReason = SECRET_VALUES.stripe ?? "";
    const res = await harness().post(report);
    expect(res.status).toBe(422);
    const error = await errorOf(res);
    expect(error.code).toBe("privacy_violation");
    expect(JSON.stringify(error)).not.toContain("sk_live_");
  });

  it("rejects a secret used as a field name without echoing it", async () => {
    const h = harness();
    const report = validReport() as unknown as Record<string, unknown>;
    report[SECRET_VALUES.stripe ?? ""] = "x";
    const res = await h.post(report);
    expect(res.status).toBe(422);
    expect(await res.text()).not.toContain("sk_live_");
  });

  it("rejects deeply nested input", async () => {
    let nested: unknown = "x";
    for (let i = 0; i < 20; i++) nested = { a: nested };
    const res = await harness().post(nested);
    expect(res.status).toBe(422);
  });
});

describe("POST /v1/reports: anyone can upload, only signed uploads set the badge", () => {
  it("an anonymous report for an existing slug is stored and shown as unverified, and the badge does not change", async () => {
    // Replaces the old pin "an anonymous report for an existing slug becomes the latest page and
    // badge" (docs/limits.md, "The results store"). Anonymous uploads are still stored and shown,
    // but they no longer set the badge: only an upload signed by a GitHub Actions run in the
    // server's own repository does.
    const h = harness();
    const example = syntheticReports().find((r) => r.file.startsWith("example"));
    expect(example).toBeDefined();
    const first = await h.postVerified(
      example?.report,
      "acme/example-payments-server",
      {},
      {
        ip: "203.0.113.1",
      },
    );
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { id: string; verified: boolean };
    expect(firstBody.verified).toBe(true);
    expect(await (await h.get("/badge/example-payments-server.svg")).text()).toContain(
      "duplicates on lost response",
    );

    // A different, anonymous uploader names its report after the same server.
    const forged = reportWith("example-payments-server", "SAFE", [
      toolWith("SAFE", [scenario("A", "PASS"), scenario("B", "PASS")]),
    ]);
    const res = await h.post(forged, { ip: "198.51.100.77" });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      id: string;
      slug: string;
      verified: boolean;
      unverified_reason: string;
    };
    expect(body.slug).toBe("example-payments-server");
    expect(body.verified).toBe(false);
    expect(body.unverified_reason).toContain("No GitHub Actions identity token");

    // The badge and the page still show the verified result.
    expect(await (await h.get("/badge/example-payments-server.svg")).text()).toContain(
      "duplicates on lost response",
    );
    const page = await (await h.get("/report/example-payments-server")).text();
    expect(page).toContain("Repeats an action when the reply is lost");
    expect(page).not.toContain('class="verdict v-SAFE"');
    // The newer, unverified upload is shown as such.
    expect(page).toContain("A newer upload is unverified");
    expect(page).toContain("Unverified: anyone can upload a report under any name");
    expect(page).toContain(`/v1/reports/${body.id}`);

    // It is stored, and marked unverified.
    expect(count(h, "reports")).toBe(2);
    const server = h.db.raw
      .prepare("SELECT latest_report_id, latest_verified_report_id FROM servers")
      .get() as { latest_report_id: string; latest_verified_report_id: string };
    expect(server.latest_report_id).toBe(body.id);
    expect(server.latest_verified_report_id).toBe(firstBody.id);
    const stored = await (await h.get(`/v1/reports/${body.id}`)).json();
    expect(stored).toMatchObject({ verified: false });
  });

  it("a server with only anonymous uploads has a page marked unverified and a not-verified badge", async () => {
    const h = harness();
    expect((await h.post(validReport())).status).toBe(201);
    const page = await (await h.get("/report/example-mail-mcp")).text();
    expect(page).toContain("Safe when the reply is lost");
    expect(page).toContain("Unverified: anyone can upload a report under any name");
    expect(page).not.toContain("Verified.</strong>");
    expect(await (await h.get("/badge/example-mail-mcp.svg")).text()).toContain(
      "RetrySafe: not verified",
    );
  });
});

describe("POST /v1/reports: rate limit", () => {
  it("returns 429 with Retry-After after the limit, per client address", async () => {
    const h = harness({ RATE_LIMIT_MAX: "3", RATE_LIMIT_WINDOW_SECONDS: "600" });
    for (let i = 0; i < 3; i++) expect((await h.post(validReport())).status).toBe(201);
    const blocked = await h.post(validReport());
    expect(blocked.status).toBe(429);
    expect((await errorOf(blocked)).code).toBe("rate_limited");
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(blocked.headers.get("x-ratelimit-limit")).toBe("3");
    expect(blocked.headers.get("x-ratelimit-remaining")).toBe("0");

    // A different client address has its own allowance.
    expect((await h.post(validReport(), { ip: "203.0.113.99" })).status).toBe(201);
    expect(count(h, "reports")).toBe(4);
  });

  it("counts invalid requests too", async () => {
    const h = harness({ RATE_LIMIT_MAX: "2" });
    expect((await h.post("{bad")).status).toBe(400);
    expect((await h.post("{bad")).status).toBe(400);
    expect((await h.post(validReport())).status).toBe(429);
  });

  it("resets in the next window", async () => {
    const h = harness({ RATE_LIMIT_MAX: "1", RATE_LIMIT_WINDOW_SECONDS: "600" });
    expect((await h.post(validReport())).status).toBe(201);
    expect((await h.post(validReport())).status).toBe(429);
    h.clock.now += 600_000;
    expect((await h.post(validReport())).status).toBe(201);
  });

  it("stores a salted hash of the address, never the address", async () => {
    const h = harness();
    await h.post(validReport(), { ip: "203.0.113.7" });
    const rows = h.db.raw.prepare("SELECT key FROM rate_limits").all() as { key: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.key).toMatch(/^[a-f0-9]{32}$/);
    expect(JSON.stringify(rows)).not.toContain("203.0.113.7");
    // Not the plain, unsalted hash either: that one can be reversed by trying every address.
    const unsalted = createHash("sha256").update("|203.0.113.7").digest("hex").slice(0, 32);
    const plain = createHash("sha256").update("203.0.113.7").digest("hex").slice(0, 32);
    expect(rows[0]?.key).not.toBe(unsalted);
    expect(rows[0]?.key).not.toBe(plain);
  });

  it("stores nothing about the client address when no salt is configured", async () => {
    for (const salt of [undefined, ""]) {
      const h = harness({ IP_HASH_SALT: salt as string });
      const res = await h.post(validReport(), { ip: "203.0.113.7" });
      expect(res.status, String(salt)).toBe(201);
      expect(res.headers.get("x-ratelimit-limit")).toBeNull();
      expect(count(h, "rate_limits")).toBe(0);
      // Nothing else in the database holds the address or any hash of it either.
      const everything = JSON.stringify([
        h.db.raw.prepare("SELECT * FROM reports").all(),
        h.db.raw.prepare("SELECT * FROM servers").all(),
        h.db.raw.prepare("SELECT * FROM rate_limits").all(),
      ]);
      expect(everything).not.toContain("203.0.113.7");
      const hashes = ["|203.0.113.7", "203.0.113.7"].map((t) =>
        createHash("sha256").update(t).digest("hex").slice(0, 32),
      );
      for (const hash of hashes) expect(everything).not.toContain(hash);
    }
  });

  it("does not limit by address when no salt is configured", async () => {
    // The in-database limit needs a salted hash. Without a salt it is off, and the README says
    // to put a Cloudflare rate-limiting rule in front instead.
    const h = harness({ IP_HASH_SALT: undefined as unknown as string, RATE_LIMIT_MAX: "1" });
    for (let i = 0; i < 3; i++) expect((await h.post(validReport())).status).toBe(201);
  });

  it("drops old windows", async () => {
    const h = harness({ RATE_LIMIT_WINDOW_SECONDS: "600" });
    await h.post(validReport());
    h.clock.now += 3 * 600_000;
    await h.post(validReport());
    expect(count(h, "rate_limits")).toBe(1);
  });
});
