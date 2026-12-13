/**
 * The public pages that are not about one server: the home page, the report article and the
 * index of server result pages. They are built from the shared frame in brand.ts. No scripts, no
 * images from other sites, no cookies and no tracking.
 */
import { ARTICLE_STYLE } from "./article-style.ts";
import { renderShell } from "./brand.ts";
import { escapeHtml } from "./escape.ts";
import type { Verdict } from "./schema.ts";

/** The report article, ready to serve. `html` is built at deploy time from escaped Markdown. */
export interface ReportArticle {
  title: string;
  /** One plain-text line for the page description. */
  description: string;
  /** A safe HTML fragment. Built by scripts/build-article.mjs; never written by hand at runtime. */
  html: string;
  /**
   * Optional extras that give the page its designed layout. They sit around the article and never
   * change its text. Built from the report's own counts by scripts/article-features.mjs.
   */
  features?: ArticleFeatures;
}

/** A headline number: the value, an optional "of N" and a plain label. */
export interface ArticleFigure {
  value: string;
  of?: string;
  label: string;
}

export interface ArticleFeatures {
  figures: ArticleFigure[];
  /** Sentences quoted word for word from the article. */
  findings: string[];
  /** The share image placed in the page. It is served by the deployment, never by this store. */
  image?: { src: string; alt: string; width: number; height: number };
  /**
   * The article's html with markup added and no word changed: heading ids and a block per server.
   * Built by designArticle in scripts/article-features.mjs. When absent the page uses `html`.
   */
  body?: string;
  /** The second-level headings, for the contents list. */
  contents?: { id: string; label: string }[];
}

export const GITHUB_URL = "https://github.com/retrysafe/retrysafe";
export const LIMITS_URL = "/limits";
export const CONTACT = "hello@retrysafe.com";
/** Where the article lives. Only served when REPORT_PUBLISHED is "true". */
export const ARTICLE_PATH = "/report-v1";
/** The index of server result pages. Only served when REPORT_PUBLISHED is "true". */
export const RESULTS_PATH = "/results";

export const TAGLINE =
  "Never blindly retry a state-changing agent action. Know whether it happened first.";
export const WHAT_IT_IS = [
  "When a tool call from an AI agent times out, the agent usually tries again, and if the first attempt had already gone through, the customer is refunded or charged twice.",
  "RetrySafe loses replies on purpose to show you whether your server does the action twice, and its runtime sits in front of your server and checks with the provider before anything runs again.",
] as const;
export const NPX_LINE = "npx @retrysafe/cli test -- <your server command>";

/** What the pages need from the request. */
export interface PageContext {
  /** The site origin, for the share-image tags. */
  baseUrl?: string | undefined;
}

export interface HomeOptions extends PageContext {
  /** True when REPORT_PUBLISHED is "true". Only then does the page link to the report. */
  reportPublished: boolean;
}

export function renderHomePage({ reportPublished, baseUrl }: HomeOptions): string {
  const reportLinks = reportPublished
    ? `<li><a href="${ARTICLE_PATH}">Read the report</a></li>
<li><a href="${RESULTS_PATH}">Results for each server we tested</a></li>
`
    : "";
  return renderShell({
    title: "RetrySafe",
    description: TAGLINE,
    path: "/",
    reportPublished,
    baseUrl,
    body: `<p class="eyebrow">RetrySafe</p>
<h1>${escapeHtml(TAGLINE)}</h1>
<p class="lead">${escapeHtml(WHAT_IT_IS[0])} ${escapeHtml(WHAT_IT_IS[1])}</p>
<h2>Try it on your server</h2>
<pre><code>${escapeHtml(NPX_LINE)}</code></pre>
<p>Everything after <code>--</code> is the command that starts your MCP server. RetrySafe starts it, loses replies on purpose, and tells you whether it did the action twice.</p>
<h2>More</h2>
<ul class="links">
${reportLinks}<li><a href="${GITHUB_URL}">RetrySafe on GitHub</a>: the code, the install steps and the full README</li>
<li><a href="${LIMITS_URL}">What RetrySafe does not promise</a>: the cases it does not cover, in plain words</li>
</ul>
<p class="small">Contact: <a href="mailto:${CONTACT}">${CONTACT}</a>. This site sets no cookies and has no tracking.</p>`,
  });
}

export function renderArticlePage(article: ReportArticle, ctx: PageContext = {}): string {
  const features = article.features;
  if (features === undefined) {
    return renderShell({
      title: `${article.title} | RetrySafe`,
      description: article.description,
      path: ARTICLE_PATH,
      reportPublished: true,
      baseUrl: ctx.baseUrl,
      share: "report",
      body: `<p class="eyebrow">The RetrySafe report</p>
<article>
<h1>${escapeHtml(article.title)}</h1>
${article.html}
</article>
<p><a href="${RESULTS_PATH}">Results for each server we tested</a></p>`,
    });
  }
  const image =
    features.image === undefined
      ? ""
      : `<figure class="rp-shot"><img src="${escapeHtml(features.image.src)}" alt="${escapeHtml(features.image.alt)}" width="${features.image.width}" height="${features.image.height}"></figure>`;
  const figures = features.figures
    .map(
      (f) =>
        `<li><span class="big">${escapeHtml(f.value)}${f.of === undefined ? "" : `<small>of ${escapeHtml(f.of)}</small>`}</span><span class="lbl">${escapeHtml(f.label)}</span></li>`,
    )
    .join("\n");
  const findings = features.findings
    .map((q) => `<figure class="rp-call"><blockquote><p>${escapeHtml(q)}</p></blockquote></figure>`)
    .join("\n");
  const toc = features.contents ?? [];
  const tocItems = toc
    .map((c) => `<li><a href="#${escapeHtml(c.id)}">${escapeHtml(c.label)}</a></li>`)
    .join("");
  // Two copies of the list: a side list that stays in view on a wide screen, and a folding one on a
  // phone. The style shows one of them. Neither needs a script.
  const contentsList =
    toc.length === 0
      ? ""
      : `<nav class="rp-toc" aria-label="Contents"><p class="rp-toc-h">Contents</p><ol>${tocItems}</ol></nav>
<nav class="rp-toc-m" aria-label="Contents"><details><summary>Contents</summary><ol>${tocItems}</ol></details></nav>`;
  return renderShell({
    title: `${article.title} | RetrySafe`,
    description: article.description,
    path: ARTICLE_PATH,
    reportPublished: true,
    baseUrl: ctx.baseUrl,
    share: "report",
    flush: true,
    extraStyle: ARTICLE_STYLE,
    body: `<section class="rp-hero"><div class="x">
<div class="t">
<p class="eyebrow">The RetrySafe report</p>
<h1>${escapeHtml(article.title)}</h1>
<div class="rp-actions"><a class="btn" href="${RESULTS_PATH}">See the result for each server</a><a class="btn ghost" href="#report-text">Read the report</a></div>
</div>
${image}
</div></section>
<section class="rp-figs" aria-label="The numbers"><ul>
${figures}
</ul></section>
<section class="rp-found" aria-labelledby="rp-found"><div class="x">
<h2 id="rp-found">Key findings</h2>
<div class="cards">
${findings}
</div>
</div></section>
<div class="rp-body" id="report-text">
${contentsList}
<article>
${features.body ?? article.html}
</article>
</div>
<section class="rp-end" aria-labelledby="rp-end"><div class="x">
<div><h2 id="rp-end">Every server has its own page</h2><p>Open any server's result to see each tool, what it did when the reply was lost, and how to reproduce it.</p></div>
<a class="btn" href="${RESULTS_PATH}">Results for each server we tested</a>
</div></section>`,
  });
}

/** One row of the results index: the page for a server shows this server's latest report. */
export interface ResultRow {
  slug: string;
  displayName: string;
  version: string;
  result: Verdict | null;
  verified: boolean;
  /** RetrySafe ran this test itself (uploaded with its own report key). */
  runByRetrySafe?: boolean;
  /** The exact report the row shows. Links carry it, so a later upload cannot change the target. */
  reportId?: string;
  createdAt: string;
}

const RESULT_LABEL: Record<Verdict, { text: string; cls: string }> = {
  SAFE: { text: "Safe when the reply is lost", cls: "safe" },
  DUPLICATES: { text: "Repeats", cls: "red" },
  UNTESTABLE: { text: "Could not be tested", cls: "unclear" },
};

export function renderResultsIndex(rows: ResultRow[], ctx: PageContext = {}): string {
  const body = rows.length
    ? `<div class="table-wrap stack">
<table>
<caption class="cap">The result for each server in the report</caption>
<thead><tr><th scope="col">Server</th><th scope="col">Version</th><th scope="col">Result</th><th scope="col">Who ran it</th><th scope="col">Tested</th></tr></thead>
<tbody>
${rows.map(renderResultRow).join("\n")}
</tbody>
</table>
</div>
<p class="small">"Run by RetrySafe" means RetrySafe ran the test itself and uploaded the result with its own key. These are the results the report counts. Other uploads are not listed here. A run from a server's own GitHub repository is checked against GitHub's signature, and the server's own page shows it. Anyone can also upload a result for a server under any name, and nobody has checked those.</p>`
    : `<p>No server results have been published yet.</p>`;
  return renderShell({
    title: "Results by server | RetrySafe",
    description: "The result of RetrySafe's own test for each server in the report.",
    path: RESULTS_PATH,
    reportPublished: true,
    baseUrl: ctx.baseUrl,
    share: "report",
    body: `<p class="eyebrow">The RetrySafe report</p>
<h1>Results by server</h1>
<p class="lead">Each server below was tested by losing a reply on purpose and counting what really happened. Open a server to see every tool and every check.</p>
${body}
<p><a href="${ARTICLE_PATH}">Read the report</a></p>`,
  });
}

function renderResultRow(row: ResultRow): string {
  const label = row.result ? RESULT_LABEL[row.result] : undefined;
  const result = label
    ? `<span class="chip ${label.cls}">${escapeHtml(label.text)}</span>`
    : "Not stated";
  const checked = row.runByRetrySafe
    ? "Run by RetrySafe"
    : row.verified
      ? "Verified: signed by GitHub"
      : "Unverified: anyone could have uploaded it";
  const day = row.createdAt.slice(0, 10);
  const pin = row.reportId === undefined ? "" : `?r=${encodeURIComponent(row.reportId)}`;
  return `<tr><th scope="row"><a href="/report/${encodeURIComponent(row.slug)}${pin}">${escapeHtml(row.displayName)}</a></th><td>${escapeHtml(row.version)}</td><td>${result}</td><td>${checked}</td><td><time datetime="${escapeHtml(row.createdAt)}">${escapeHtml(day)}</time></td></tr>`;
}
