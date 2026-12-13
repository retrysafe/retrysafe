/**
 * ARTICLE-FEATURES: the designed report page. Figures come from the counts, call-outs quote
 * sentences that are already in the article, the share image is placed with alt text, the article's
 * own html is untouched, and the page keeps the store's CSP.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildFeatures, FINDING_ANCHORS, plainText } from "../scripts/article-features.mjs";
import { renderMarkdown } from "../scripts/markdown.mjs";
import { prepareArticle } from "../scripts/prepare-article.mjs";
import { renderArticlePage } from "../src/pages.ts";

const draft = fileURLToPath(new URL("../../../docs/report-v1-draft.md", import.meta.url));
const countsFile = fileURLToPath(new URL("../../../docs/report-v1-counts.json", import.meta.url));
const counts = JSON.parse(readFileSync(countsFile, "utf8"));
const built = renderMarkdown(prepareArticle(readFileSync(draft, "utf8")));

/** The text inside the page's <article>, tags removed. */
function articleText(page: string): string {
  const match = /<article>([\s\S]*?)<\/article>/.exec(page);
  return plainText(match?.[1] ?? "");
}

describe("ARTICLE-FEATURES the report page layout", () => {
  it("ARTICLE-FEATURES-1 the figures are the counts, as the counts file holds them", () => {
    const f = buildFeatures(built.html, counts);
    expect(f.figures.map((x) => [x.value, x.of])).toEqual([
      [String(counts.serversWithToolFailedScenarioB), String(counts.serversTested)],
      [String(counts.toolsFailedScenarioB.count), String(counts.toolsTested)],
      [String(counts.serversTested), String(counts.serversListed)],
      [String(counts.serversUntestable), undefined],
    ]);
  });

  it("ARTICLE-FEATURES-2 every call-out is a sentence that is in the article word for word", () => {
    const f = buildFeatures(built.html, counts);
    expect(f.findings).toHaveLength(FINDING_ANCHORS.length);
    const text = plainText(built.html);
    for (const quote of f.findings) expect(text, quote).toContain(quote);
  });

  it("ARTICLE-FEATURES-3 a missing count or an unmatched sentence stops the build", () => {
    expect(() => buildFeatures(built.html, { ...counts, serversTested: undefined })).toThrow(
      /serversTested/,
    );
    expect(() => buildFeatures("<p>Nothing to quote here.</p>", counts)).toThrow(/Expected one/);
  });

  it("ARTICLE-FEATURES-4 the page shows figures, call-outs, the share image with alt text and the way to /results; the article html is unchanged", () => {
    const features = buildFeatures(built.html, counts);
    const page = renderArticlePage(
      { title: built.title, description: built.description, html: built.html, features },
      { baseUrl: "https://store.test" },
    );
    expect(articleText(page)).toBe(plainText(built.html));
    expect(page).toMatch(
      /<img src="\/share\/report\.png" alt="[^"]{10,}" width="1200" height="630">/,
    );
    expect(page).toContain('class="rp-figs"');
    expect((page.match(/class="rp-call"/g) ?? []).length).toBe(3);
    expect(page).toContain('href="/results"');
    expect((page.match(/<h1[ >]/g) ?? []).length).toBe(1);
    expect(page).not.toMatch(/<script/i);
    expect(page).not.toMatch(/(?:src|srcset)="https?:|url\(\s*["']?https?:|@import/i);
  });

  it("ARTICLE-FEATURES-6 the designed body changes no word or number: its text is the article's text", () => {
    const slugs = [{ name: "Resend (official)", slug: "resend-official" }];
    for (const options of [{}, { slugs }]) {
      const f = buildFeatures(built.html, counts, options);
      expect(plainText(f.body)).toBe(plainText(built.html));
      const page = renderArticlePage(
        { title: built.title, description: built.description, html: built.html, features: f },
        { baseUrl: "https://store.test" },
      );
      expect(articleText(page)).toBe(plainText(built.html));
    }
  });

  it("ARTICLE-FEATURES-6b a server's link is pinned to its report id when the id is known", () => {
    const id = `rpt_${"b".repeat(24)}`;
    const pinned = [{ name: "Resend (official)", slug: "resend-official", reportId: id }];
    const f = buildFeatures(built.html, counts, { slugs: pinned });
    expect(f.body).toContain(`href="/report/resend-official?r=${id}"`);
    expect(f.body).not.toContain('href="/report/resend-official"');
    // Without an id the link is the plain page.
    const plain = buildFeatures(built.html, counts, {
      slugs: [{ name: "Resend (official)", slug: "resend-official" }],
    });
    expect(plain.body).toContain('href="/report/resend-official"');
  });

  it("ARTICLE-FEATURES-7 the three key findings are verbatim substrings of the article and read alone", () => {
    const f = buildFeatures(built.html, counts);
    expect(f.findings).toHaveLength(3);
    const text = plainText(built.html);
    for (const quote of f.findings) {
      expect(text.includes(quote), quote).toBe(true);
      expect(quote).toMatch(/^[A-Z0-9]/);
      expect(quote).toMatch(/[.?!]$/);
      // Nothing that points at something outside the quote.
      expect(quote).not.toMatch(/\b(those|these|this|below|above)\b/i);
    }
  });

  it("ARTICLE-FEATURES-8 each server gets a block with its verdict, linked to its results page; the contents list matches the headings", () => {
    const slugs = [{ name: "Resend (official)", slug: "resend-official" }];
    const f = buildFeatures(built.html, counts, { slugs });
    const blocks = f.body.match(/<div class="rp-srv" data-verdict="[a-z]+"/g) ?? [];
    expect(blocks.length).toBeGreaterThanOrEqual(20);
    expect(f.body).toContain('<a class="rp-srv-link" href="/report/resend-official">');
    expect(f.body).toMatch(/data-verdict="repeats"/);
    expect(f.body).toMatch(/data-verdict="safe"/);
    expect(f.contents.length).toBeGreaterThanOrEqual(5);
    for (const c of f.contents) expect(f.body).toContain(`<h2 id="${c.id}">`);
    const page = renderArticlePage({
      title: built.title,
      description: built.description,
      html: built.html,
      features: f,
    });
    expect(page).toContain('class="rp-toc"');
    expect(page).toContain('class="rp-toc-m"');
    for (const c of f.contents) expect(page).toContain(`href="#${c.id}"`);
    // Without a list of results pages, links go to the index.
    expect(buildFeatures(built.html, counts).body).toContain('href="/results"');
  });

  it("ARTICLE-FEATURES-5 an article with no features keeps the plain page", () => {
    const page = renderArticlePage({ title: "T", description: "D", html: "<p>Body.</p>" });
    expect(page).not.toContain("rp-figs");
    expect(page).toContain("<article>\n<h1>T</h1>\n<p>Body.</p>");
  });
});
