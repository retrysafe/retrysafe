/**
 * The public pages that are not about one server: the home page, the report article and the
 * index of server result pages. They are built from the shared frame in brand.ts. No scripts, no
 * images from other sites, no cookies and no tracking.
 */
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
}

export const GITHUB_URL = "https://github.com/retrysafe/retrysafe";
export const LIMITS_URL = "https://github.com/retrysafe/retrysafe/blob/main/docs/limits.md";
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
export const NPX_LINE = "npx retrysafe test -- <your server command>";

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

/** One row of the results index: the page for a server shows this server's latest report. */
export interface ResultRow {
  slug: string;
  displayName: string;
  version: string;
  result: Verdict | null;
  verified: boolean;
  createdAt: string;
}

const RESULT_LABEL: Record<Verdict, { text: string; cls: string }> = {
  SAFE: { text: "Safe when the reply is lost", cls: "safe" },
  DUPLICATES: { text: "Duplicates found", cls: "red" },
  UNTESTABLE: { text: "Could not be tested", cls: "unclear" },
};

export function renderResultsIndex(rows: ResultRow[], ctx: PageContext = {}): string {
  const body = rows.length
    ? `<div class="table-wrap">
<table>
<caption class="cap">Latest result for each server</caption>
<thead><tr><th scope="col">Server</th><th scope="col">Version</th><th scope="col">Result</th><th scope="col">Checked</th><th scope="col">Tested</th></tr></thead>
<tbody>
${rows.map(renderResultRow).join("\n")}
</tbody>
</table>
</div>
<p class="small">"Verified" means a GitHub Actions run in the server's own repository uploaded the report and GitHub signed it. "Unverified" means anyone could have uploaded it under that name.</p>`
    : `<p>No server results have been published yet.</p>`;
  return renderShell({
    title: "Results by server | RetrySafe",
    description: "The latest RetrySafe test result for each server.",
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
  const checked = row.verified ? "Verified" : "Unverified";
  const day = row.createdAt.slice(0, 10);
  return `<tr><th scope="row"><a href="/report/${encodeURIComponent(row.slug)}">${escapeHtml(row.displayName)}</a></th><td>${escapeHtml(row.version)}</td><td>${result}</td><td>${checked}</td><td><time datetime="${escapeHtml(row.createdAt)}">${escapeHtml(day)}</time></td></tr>`;
}
