import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../scripts/markdown.mjs";
import { BRAND_STYLE } from "../src/brand.ts";
import { handleRequest } from "../src/handler.ts";
import {
  ARTICLE_PATH,
  GITHUB_URL,
  LIMITS_URL,
  NPX_LINE,
  RESULTS_PATH,
  WHAT_IT_IS,
} from "../src/pages.ts";
import { PLACEHOLDER_ARTICLE } from "../src/report-article.placeholder.ts";
import { createWorker } from "../src/worker.ts";
import { duplicatesReport, validReport } from "./fixtures.ts";
import { BASE, harness, REPORT_KEY } from "./helpers.ts";

const STORE_DIR = fileURLToPath(new URL("..", import.meta.url));
const escaped = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function sameAsUnknownPath(h: ReturnType<typeof harness>, path: string): Promise<void> {
  const unknown = await h.get("/definitely-not-a-page");
  const res = await h.get(path);
  expect(res.status, path).toBe(unknown.status);
  expect(res.headers.get("content-type"), path).toBe(unknown.headers.get("content-type"));
  expect(await res.text(), path).toBe(await unknown.text());
}

describe("home page", () => {
  it("serves GET / with the two sentences, the npx line and both links", async () => {
    const h = harness();
    const res = await h.get("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const page = await res.text();
    expect(WHAT_IT_IS).toHaveLength(2);
    for (const sentence of WHAT_IT_IS)
      expect(page).toContain(escaped(sentence).replace(/'/g, "&#39;"));
    expect(NPX_LINE).toBe("npx @retrysafe/cli test -- <your server command>");
    expect(page).toContain(`<code>${escaped(NPX_LINE)}</code>`);
    expect(page).toContain(`href="${GITHUB_URL}"`);
    expect(page).toContain(`href="${LIMITS_URL}"`);
    expect(GITHUB_URL).toBe("https://github.com/retrysafe/retrysafe");
    expect(LIMITS_URL).toBe("/limits");
    expect(page).toContain("hello@retrysafe.com");
  });

  it("sends the same security headers as the report pages and loads nothing external", async () => {
    const h = harness();
    const res = await h.get("/");
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toContain("script-src");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("set-cookie")).toBeNull();
    const page = await res.text();
    expect(page).not.toMatch(/<script/i);
    expect(page).not.toMatch(/<img/i);
    expect(page).not.toMatch(/(src|href)="\/\//);
    expect(page.toLowerCase()).not.toContain("vibes");
  });

  it("answers HEAD / with the headers and no body, and refuses other methods", async () => {
    const h = harness();
    const head = await h.call(new Request(`${BASE}/`, { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toContain("text/html");
    expect(await head.text()).toBe("");
    const post = await h.call(new Request(`${BASE}/`, { method: "POST", body: "x" }));
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
  });

  it("HOME-BRAND is built from the shared brand style: light only, own fonts, share and icon tags", async () => {
    const h = harness();
    const page = await (await h.get("/")).text();
    expect(page).toContain(BRAND_STYLE);
    expect(page).not.toContain("prefers-color-scheme");
    expect(page).toContain("font-display:swap");
    expect(page).toContain(`<meta property="og:image" content="${BASE}/share/site.png">`);
    expect(page).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(page).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml">');
    expect(page).not.toMatch(/https?:\/\/(fonts\.googleapis|fonts\.gstatic)/);
    expect(page).not.toMatch(/<script/i);
    expect(page).toContain("© 2026 RetrySafe");
  });
});

describe("report pages are off until REPORT_PUBLISHED is exactly true", () => {
  for (const [label, env] of [
    ["unset", {}],
    ["false", { REPORT_PUBLISHED: "false" }],
    ["empty", { REPORT_PUBLISHED: "" }],
    ["True", { REPORT_PUBLISHED: "True" }],
    ["1", { REPORT_PUBLISHED: "1" }],
  ] as const) {
    it(`answers like an unknown path, and the home page has no report link (${label})`, async () => {
      const h = harness(env);
      await h.post(validReport());
      for (const path of [ARTICLE_PATH, RESULTS_PATH]) {
        await sameAsUnknownPath(h, path);
        const head = await h.call(new Request(`${BASE}${path}`, { method: "HEAD" }));
        expect(head.status).toBe(404);
        const post = await h.call(new Request(`${BASE}${path}`, { method: "POST", body: "x" }));
        expect(post.status).toBe(404);
      }
      const page = await (await h.get("/")).text();
      expect(page).not.toContain(ARTICLE_PATH);
      expect(page).not.toContain(RESULTS_PATH);
      expect(page).not.toContain("Read the report");
    });
  }
});

describe("report pages when REPORT_PUBLISHED is true", () => {
  it("serves the placeholder article at the article path", async () => {
    const h = harness({ REPORT_PUBLISHED: "true" });
    const res = await h.get(ARTICLE_PATH);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    const page = await res.text();
    expect(page).toContain("Example report. This is placeholder text.");
    expect(page).toContain(`<h1>${PLACEHOLDER_ARTICLE.title}</h1>`);
    expect(page).not.toMatch(/<script/i);
    const head = await h.call(new Request(`${BASE}${ARTICLE_PATH}`, { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it("serves a built article when the Worker is given one", async () => {
    const h = harness({ REPORT_PUBLISHED: "true" });
    const res = await handleRequest(new Request(`${BASE}${ARTICLE_PATH}`), h.env, {
      article: { title: "A <b>title</b>", description: "Short.", html: "<p>Body.</p>" },
    });
    const page = await res.text();
    expect(page).toContain("<h1>A &lt;b&gt;title&lt;/b&gt;</h1>");
    expect(page).toContain("<p>Body.</p>");
    const worker = createWorker(() => {}, {
      title: "Built",
      description: "d",
      html: "<p>From the worker.</p>",
    });
    const viaWorker = await worker.fetch(new Request(`${BASE}${ARTICLE_PATH}`), h.env);
    expect(await viaWorker.text()).toContain("<p>From the worker.</p>");
  });

  it("lists the server result pages from the store, each linking to its page", async () => {
    const h = harness({ REPORT_PUBLISHED: "true" });
    expect(await (await h.get(RESULTS_PATH)).text()).toContain(
      "No server results have been published yet.",
    );
    const a = (await (await h.postWithKey(validReport(), REPORT_KEY)).json()) as { id: string };
    const b = (await (await h.postWithKey(duplicatesReport(), REPORT_KEY)).json()) as {
      id: string;
    };
    const res = await h.get(RESULTS_PATH);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const page = await res.text();
    // Each row links to its exact report, by id.
    expect(page).toContain(`href="/report/example-mail-mcp?r=${a.id}"`);
    expect(page).toContain(`href="/report/dupe-mcp?r=${b.id}"`);
    expect(page).toContain("Example Mail MCP");
    expect(page).toContain("Dupe MCP");
    expect(page).toContain("Safe when the reply is lost");
    expect(page).toContain("Repeats");
    expect(page).toContain("Run by RetrySafe");
    expect(page).not.toContain("Unverified");
    // Sorted by name: Dupe before Example Mail.
    expect(page.indexOf("Dupe MCP")).toBeLessThan(page.indexOf("Example Mail MCP"));
  });

  it("escapes server names in the index", async () => {
    const h = harness({ REPORT_PUBLISHED: "true" });
    h.db.raw.exec(
      `INSERT INTO reports (id, server_slug, server_version, result, scenarios_json, created_at, run_by_retrysafe)
       VALUES ('rpt_aaaaaaaaaaaaaaaaaaaaaaaa', 'x', '1', 'SAFE', '{}', '2026-10-12T10:00:00.000Z', 1);
       INSERT INTO servers (slug, display_name, latest_report_id, latest_retrysafe_report_id)
       VALUES ('x', '<script>alert(1)</script>', 'rpt_aaaaaaaaaaaaaaaaaaaaaaaa', 'rpt_aaaaaaaaaaaaaaaaaaaaaaaa');`,
    );
    const page = await (await h.get(RESULTS_PATH)).text();
    expect(page).not.toContain("<script>");
    expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("links to the article and the index from the home page", async () => {
    const h = harness({ REPORT_PUBLISHED: "true" });
    const page = await (await h.get("/")).text();
    expect(page).toContain(`href="${ARTICLE_PATH}"`);
    expect(page).toContain(`href="${RESULTS_PATH}"`);
    // The rest of the page is the same as before.
    expect(page).toContain(`href="${GITHUB_URL}"`);
  });

  it("refuses other methods with 405 and keeps the old routes working", async () => {
    const h = harness({ REPORT_PUBLISHED: "true" });
    for (const path of [ARTICLE_PATH, RESULTS_PATH]) {
      const post = await h.call(new Request(`${BASE}${path}`, { method: "POST", body: "x" }));
      expect(post.status, path).toBe(405);
    }
    await sameAsUnknownPath(h, `${ARTICLE_PATH}/`);
    await sameAsUnknownPath(h, `${RESULTS_PATH}/x`);
    expect((await h.get("/report/nope")).status).toBe(404);
  });
});

describe("the article is built at deploy time from Markdown", () => {
  it("renders headings, paragraphs, lists, code, emphasis and safe links, and escapes everything else", () => {
    const { html, title, description } = renderMarkdown(
      [
        "# Title *here*",
        "",
        "First paragraph with **bold**, *italic*, `code <b>` and a [link](https://example.test/a?b=1&c=2).",
        "",
        "## Section",
        "",
        "- one",
        "- two",
        "",
        "1. first",
        "2. second",
        "",
        "```",
        "<script>alert(1)</script>",
        "```",
        "",
        "<img src=x onerror=alert(1)>",
        "",
        "[bad](javascript:alert(1)) and [worse](data:text/html,x) and [rel](/results)",
      ].join("\n"),
    );
    expect(title).toBe("Title here");
    expect(description).toBe("First paragraph with bold, italic, code <b> and a link.");
    expect(html).not.toContain("<h1>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<em>italic</em>");
    expect(html).toContain("<code>code &lt;b&gt;</code>");
    expect(html).toContain(
      '<a href="https://example.test/a?b=1&amp;c=2" rel="noopener noreferrer">link</a>',
    );
    expect(html).toContain("<h2>Section</h2>");
    expect(html).toContain("<ul><li>one</li><li>two</li></ul>");
    expect(html).toContain("<ol><li>first</li><li>second</li></ol>");
    expect(html).toContain("<pre><code>&lt;script&gt;alert(1)&lt;/script&gt;</code></pre>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toMatch(/<img|<script|href="javascript|href="data/i);
    expect(html).toContain('<a href="/results" rel="noopener noreferrer">rel</a>');
  });

  it("writes gitignored modules from a Markdown file, and the output passes through the Worker", () => {
    const dir = mkdtempSync(join(tmpdir(), "retrysafe-article-"));
    const source = join(dir, "article.md");
    writeFileSync(source, "# Built title\n\nBuilt body, `x`.\n");
    const out = join(dir, "generated");
    execFileSync("node", [join(STORE_DIR, "scripts", "build-article.mjs"), source, "--out", out], {
      stdio: "pipe",
    });
    const article = readFileSync(join(out, "report-article.ts"), "utf8");
    expect(article).toContain('"title": "Built title"');
    expect(article).toContain("<p>Built body, <code>x</code>.</p>");
    expect(readFileSync(join(out, "worker.ts"), "utf8")).toContain(
      "createWorker(undefined, ARTICLE)",
    );
    // A file with no title is refused.
    writeFileSync(source, "No heading here.\n");
    expect(() =>
      execFileSync(
        "node",
        [join(STORE_DIR, "scripts", "build-article.mjs"), source, "--out", out],
        {
          stdio: "pipe",
        },
      ),
    ).toThrow();
  });

  it("keeps the generated folder out of git, and the committed placeholder neutral", () => {
    const ignore = readFileSync(join(STORE_DIR, "..", "..", ".gitignore"), "utf8");
    expect(ignore.split("\n")).toContain("apps/store/src/generated/");
    expect(PLACEHOLDER_ARTICLE.html).toContain("Example report. This is placeholder text.");
  });
});
