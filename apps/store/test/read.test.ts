import { describe, expect, it } from "vitest";
import { BADGE_CELL, BADGE_SIZE, BADGE_TEXT, GLYPH_R, GLYPH_S, renderBadge } from "../src/badge.ts";
import { slugFromName } from "../src/schema.ts";
import {
  duplicatesReport,
  reportWith,
  scenario,
  toolWith,
  untestableReport,
  validReport,
} from "./fixtures.ts";
import { harness } from "./helpers.ts";

async function ingestId(h: ReturnType<typeof harness>, report: unknown): Promise<string> {
  const res = await h.post(report);
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

/** An upload signed by a GitHub Actions run in the repository `acme/<slug>`. Sets the badge. */
async function ingestVerified(
  h: ReturnType<typeof harness>,
  report: { server: { name: string } },
): Promise<string> {
  const slug = slugFromName(report.server.name);
  const res = await h.postVerified(report, `acme/${slug}`);
  expect(res.status).toBe(201);
  const body = (await res.json()) as { id: string; verified: boolean };
  expect(body.verified).toBe(true);
  return body.id;
}

describe("GET /badge/<slug>.svg", () => {
  it("serves the three verdict states with the spec's exact texts", async () => {
    const h = harness();
    await ingestVerified(h, validReport());
    await ingestVerified(h, duplicatesReport());
    await ingestVerified(h, untestableReport());

    const cases: [string, string][] = [
      ["example-mail-mcp", "RetrySafe: safe on lost response"],
      ["dupe-mcp", "RetrySafe: duplicates on lost response"],
      ["read-only-mcp", "RetrySafe: untested"],
    ];
    for (const [slug, text] of cases) {
      const res = await h.get(`/badge/${slug}.svg`);
      expect(res.status, slug).toBe(200);
      expect(res.headers.get("content-type")).toContain("image/svg+xml");
      const svg = await res.text();
      expect(svg.startsWith("<svg"), slug).toBe(true);
      expect(svg).toContain(`aria-label="${text}"`);
      expect(svg).toContain(`<title>${text}</title>`);
      // The visible badge carries no words.
      expect(svg).not.toContain("<text");
    }
    expect(BADGE_TEXT).toEqual({
      safe: "RetrySafe: safe on lost response",
      duplicates: "RetrySafe: duplicates on lost response",
      untested: "RetrySafe: untested",
      unverified: "RetrySafe: not verified",
    });
  });

  it("says not verified, in neutral grey, for a server with only unsigned uploads", async () => {
    const h = harness();
    await ingestId(h, validReport());
    const res = await h.get("/badge/example-mail-mcp.svg");
    expect(res.status).toBe(200);
    const svg = await res.text();
    expect(svg).toContain('aria-label="RetrySafe: not verified"');
    expect(svg).toContain("<title>RetrySafe: not verified</title>");
    expect(svg).not.toContain("safe on lost response");
    expect(svg).toContain(BADGE_CELL.unverified.fill); // stone grey
    expect(svg).not.toContain(BADGE_CELL.safe.fill);
    expect(svg).not.toContain(BADGE_CELL.duplicates.fill);
    // A different look from the plain "untested" badge, which is for a server nobody uploaded for.
    expect(renderBadge("unverified")).not.toBe(renderBadge("untested"));
  });

  it("sends cache headers and honours If-None-Match", async () => {
    const h = harness();
    await ingestVerified(h, validReport());
    const res = await h.get("/badge/example-mail-mcp.svg");
    expect(res.headers.get("cache-control")).toBe(
      "public, max-age=300, s-maxage=300, stale-while-revalidate=600",
    );
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const etag = res.headers.get("etag");
    expect(etag).toBeTruthy();
    const again = await h.get("/badge/example-mail-mcp.svg", { "if-none-match": etag ?? "" });
    expect(again.status).toBe(304);
  });

  it("shows untested, with a short cache, for a server nobody has tested", async () => {
    const h = harness();
    const res = await h.get("/badge/never-tested.svg");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("RetrySafe: untested");
    expect(res.headers.get("cache-control")).toBe("public, max-age=60, s-maxage=60");
  });

  it("follows the newest verified report", async () => {
    const h = harness();
    await ingestVerified(h, validReport());
    expect(await (await h.get("/badge/example-mail-mcp.svg")).text()).toContain(
      "safe on lost response",
    );
    const worse = reportWith("Example Mail MCP", "DUPLICATES", [
      toolWith("DUPLICATES", [scenario("A", "PASS"), scenario("G", "FAIL", { duplicate: true })]),
    ]);
    await ingestVerified(h, worse);
    expect(await (await h.get("/badge/example-mail-mcp.svg")).text()).toContain(
      "duplicates on lost response",
    );
  });

  it("returns 404 for a malformed slug and 405 for other methods", async () => {
    const h = harness();
    expect((await h.get("/badge/Bad%20Slug.svg")).status).toBe(404);
    expect((await h.get("/badge/%E0%A4%A.svg")).status).toBe(404);
    const post = await h.call(new Request("https://store.test/badge/x.svg", { method: "POST" }));
    expect(post.status).toBe(405);
  });

  it("BADGE-STATES draws R, S and one symbol per state, 20 high, with the mockup colours and no font text", () => {
    const expected = {
      safe: { fill: "#CFEDE3", symbol: "#0F2F28", mark: "M3 8.5l3.2 3.2L13 4.5" },
      duplicates: { fill: "#A8203F", symbol: "#FFFFFF", mark: "M4 4l8 8M12 4l-8 8" },
      untested: { fill: "#E6EAF5", symbol: "#24439A", mark: "M5.5 6a2.5 2.5 0 1 1 3.4 2.3" },
      unverified: { fill: "#E4E5E7", symbol: "#111014", mark: '<circle cx="8" cy="8" r="1.6"' },
    } as const;
    expect(BADGE_SIZE.height).toBe(20);
    for (const state of ["safe", "duplicates", "untested", "unverified"] as const) {
      const svg = renderBadge(state);
      const e = expected[state];
      expect(svg, state).toContain(`height="20"`);
      expect(svg, state).toContain(`fill="${e.fill}"`);
      expect(svg, state).toContain(e.mark);
      expect(svg, state).toContain(e.symbol);
      // R and S are paths, so GitHub (which loads no fonts) draws them the same as the site.
      expect(svg, state).toContain(GLYPH_R);
      expect(svg, state).toContain(GLYPH_S);
      expect(svg, state).not.toMatch(/<text|font-family|font-size/);
      // The 1.5 px ink border and the divider before the symbol.
      expect(svg, state).toContain('stroke="#111014" stroke-width="1.5"');
      expect(svg, state).toContain('<rect x="33.5" width="1.5"');
      // R is ink on white, S is white on the violet of the logo.
      expect(svg, state).toContain('fill="#4B2BB3"');
    }
    expect(
      new Set(["safe", "duplicates", "untested", "unverified"].map((s) => renderBadge(s as never)))
        .size,
    ).toBe(4);
  });

  it("is valid standalone SVG with no scripts", () => {
    for (const state of ["safe", "duplicates", "untested", "unverified"] as const) {
      const svg = renderBadge(state);
      expect(svg).not.toMatch(/<script|onload|javascript:/i);
    }
  });
});

describe("GET /report/<slug>", () => {
  it("lists every scenario, how repeats are recognised and a reproduce command", async () => {
    const h = harness();
    await ingestId(h, validReport());
    const res = await h.get("/report/example-mail-mcp");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(res.headers.get("cache-control")).toContain("public");
    const page = await res.text();
    expect(page).toContain('<html lang="en">');
    expect(page).toContain("Example Mail MCP");
    expect(page).toContain("Safe when the reply is lost");
    expect(page).toContain("send-email");
    for (const name of [
      "A. Fails before anything is sent",
      "B. Action done, reply lost",
      "C. Two identical calls at once",
      "H. Declared undo behaves as documented",
    ]) {
      expect(page).toContain(name);
    }
    expect(page).toContain("How repeats are recognised");
    expect(page).toContain("A key passed as a tool argument (idempotencyKey)");
    expect(page).toContain("Result for this tool");
    expect(page).toContain("The server acted once and the repeat did not act again.");
    expect(page).toContain("Reproduce this");
    expect(page).toContain("npx -y @retrysafe/cli test -- npx -y example-mail-mcp@");
    expect(page).toContain("The server on its own");
    expect(page).toContain("Protocol version the server spoke: 2025-11-25");
    expect(page).toContain("Not applicable");
    expect(page).toContain('<th scope="col">Result</th>');
    expect(page).toContain("https://store.test/badge/example-mail-mcp.svg");
    expect(page).not.toContain("<script");
  });

  it("explains a duplicates verdict in plain language", async () => {
    const h = harness();
    await ingestId(h, duplicatesReport());
    const page = await (await h.get("/report/dupe-mcp")).text();
    expect(page).toContain("Repeats an action when the reply is lost");
    expect(page).toContain("Fail");
    expect(page).toContain("npx -y @retrysafe/cli test -- npx -y dupe-mcp@");
  });

  it("shows a message for a server with no tested tools", async () => {
    const h = harness();
    await ingestId(h, untestableReport());
    const page = await (await h.get("/report/read-only-mcp")).text();
    expect(page).toContain("Could not be tested");
    expect(page).toContain("No tools were tested.");
  });

  it("escapes everything submitted by the reporter", async () => {
    const h = harness();
    const report = validReport();
    const evil = '<script>alert("xss")</script>';
    report.server.name = evil;
    report.verdictReason = "<b>bold</b> reason";
    report.tools[0]?.scenarios.splice(
      0,
      1,
      scenario("A", "PASS", { summary: "<img src=x onerror=alert(1)> \"quoted\" & 'single'" }),
    );
    if (report.tools[0]) {
      report.tools[0].name = "tool<b>";
    }
    const res = await h.post(report);
    // The tool name pattern is strict, so hostile tool names never get in at all.
    expect(res.status).toBe(422);

    if (report.tools[0]) report.tools[0].name = "send-email";
    const ok = await h.post(report);
    expect(ok.status).toBe(201);
    const { slug } = (await ok.json()) as { slug: string };
    const page = await (await h.get(`/report/${slug}`)).text();
    expect(page).not.toContain("<script>alert");
    expect(page).not.toContain("<img src=x");
    expect(page).not.toContain("<b>bold</b>");
    expect(page).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(page).toContain("&lt;b&gt;bold&lt;/b&gt; reason");
    expect(page).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(page).toContain("&quot;quoted&quot; &amp; &#39;single&#39;");
  });

  it("escapes hostile values even when they are already in the database", async () => {
    const h = harness();
    const id = await ingestId(h, validReport({ harnessVersion: "0.1.0" }));
    const row = h.db.raw.prepare("SELECT scenarios_json FROM reports WHERE id = ?").get(id) as {
      scenarios_json: string;
    };
    const stored = JSON.parse(row.scenarios_json);
    stored.server.name = "</title><script>alert(1)</script>";
    stored.server.version = "1.0<script>";
    stored.server.protocol_version = "<u>x</u>";
    stored.harness.version = "<s>1</s>";
    stored.verdict_reason = "<script>alert(2)</script>";
    stored.generated_at = "<i>when</i>";
    stored.mode = "<em>mode</em>";
    stored.tools[0].name = "<svg onload=alert(3)>";
    stored.tools[0].key_carrier = "<b>x</b>";
    stored.tools[0].key_name = "<b>y</b>";
    stored.tools[0].verdict_reason = "<script>alert(6)</script>";
    stored.tools[0].scenarios = [{ id: "A", result: "PASS", note: "<iframe src=//evil>" }];
    h.db.raw
      .prepare("UPDATE reports SET scenarios_json = ? WHERE id = ?")
      .run(JSON.stringify(stored), id);
    h.db.raw
      .prepare("UPDATE servers SET display_name = ?, repo_url = ?")
      .run("<script>alert(4)</script>", 'https://x.example/"onmouseover="alert(5)');
    const page = await (await h.get("/report/example-mail-mcp")).text();
    expect(page).not.toMatch(/<script|<svg onload|<iframe|<b>x<\/b>|<u>x|<s>1|<em>|<i>when/);
    expect(page).not.toContain('"onmouseover="');
    expect(page).toContain("&lt;script&gt;alert(4)&lt;/script&gt;");
  });

  it("does not render a non-https repo link", async () => {
    const h = harness();
    await ingestId(h, validReport());
    h.db.raw.prepare("UPDATE servers SET repo_url = ?").run("javascript:alert(1)");
    const page = await (await h.get("/report/example-mail-mcp")).text();
    expect(page).not.toContain("javascript:");
    expect(page).not.toContain("Source repository");
  });

  it("returns an HTML 404 for unknown and malformed slugs", async () => {
    const h = harness();
    for (const path of [
      "/report/unknown-server",
      "/report/Bad%20Slug",
      "/report/%E0%A4%A",
      "/report/",
    ]) {
      const res = await h.get(path);
      expect(res.status, path).toBe(404);
    }
    const res = await h.get("/report/unknown-server");
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("Report not found");
  });
});

describe("GET /v1/reports/<id>", () => {
  it("returns the stored report as JSON", async () => {
    const h = harness();
    const id = await ingestId(h, validReport());
    const res = await h.get(`/v1/reports/${id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      id,
      server_slug: "example-mail-mcp",
      server_version: "1.4.0",
      result: "SAFE",
      created_at: "2026-10-12T10:00:00.000Z",
      report: {
        schema_version: 1,
        server: { slug: "example-mail-mcp", name: "Example Mail MCP", version: "1.4.0" },
        result: "SAFE",
      },
    });
  });

  it("supports HEAD without a body", async () => {
    const h = harness();
    const id = await ingestId(h, validReport());
    const res = await h.call(
      new Request(`https://store.test/v1/reports/${id}`, { method: "HEAD" }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
  });

  it("returns JSON 404s for unknown, malformed and injection-style ids", async () => {
    const h = harness();
    for (const id of ["rpt_000000000000000000000000", "nope", "rpt_1' OR '1'='1", "%E0%A4%A"]) {
      const res = await h.get(`/v1/reports/${id}`);
      expect(res.status, id).toBe(404);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("not_found");
    }
  });
});

describe("routing", () => {
  it("returns 404 for unknown paths", async () => {
    const h = harness();
    for (const path of ["/v1", "/v1/operations", "/reports/x", "/badge/x.png", "/admin"]) {
      expect((await h.get(path)).status, path).toBe(404);
    }
  });

  it("returns 405 with an Allow header for the wrong method", async () => {
    const h = harness();
    const get = await h.get("/v1/reports");
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
    const del = await h.call(new Request("https://store.test/report/x", { method: "DELETE" }));
    expect(del.status).toBe(405);
  });

  it("returns a generic 500 without leaking internals when the database fails", async () => {
    const h = harness();
    h.db.raw.exec("DROP TABLE reports");
    const res = await h.post(validReport());
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toMatch(/sqlite|SQLITE|no such table|reports/);
    expect(text).toContain("internal_error");
  });
});
