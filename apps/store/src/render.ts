/**
 * Public HTML report page and SVG badge. Everything that came from a submitted report is
 * escaped on the way out, even though ingest has already validated it: stored rows are not trusted.
 */
import { type BadgeState, verdictToBadgeState } from "./badge.ts";
import { LIMITS_PAGE, renderShell } from "./brand.ts";
import { escapeHtml } from "./escape.ts";
import type { ScenarioRecord, StoredReport, ToolRecord, Verdict } from "./schema.ts";

export type { BadgeState } from "./badge.ts";
export { BADGE_TEXT, renderBadge, verdictToBadgeState } from "./badge.ts";
export { escapeHtml };

// ---------------------------------------------------------------- report page

interface ScenarioInfo {
  name: string;
  checks: string;
}

const SCENARIOS: Record<string, ScenarioInfo> = {
  A: {
    name: "Fails before anything is sent",
    checks: "A call fails before it reaches the provider. Nothing should have happened.",
  },
  B: {
    name: "Action done, reply lost",
    checks:
      "The provider does the action but the reply never arrives. The agent must not just do it again.",
  },
  C: {
    name: "Two identical calls at once",
    checks: "The same operation is sent twice at the same moment. The action should happen once.",
  },
  D: {
    name: "Retry after the first call finished",
    checks:
      "The same operation is sent again later. The result should match what the profile says.",
  },
  E: {
    name: "Same details, genuinely separate actions",
    checks:
      "Two different operations with the same details are both real. Neither should be blocked.",
  },
  F: {
    name: "Crash after sending, then restart",
    checks: "The process dies after sending and comes back. It must not blindly send again.",
  },
  G: {
    name: "Timeout after the action may have happened",
    checks: "The provider times out. We must check what happened before trying again.",
  },
  H: {
    name: "Declared undo behaves as documented",
    checks: "If an undo exists, it does what the docs say and is not described as a true rollback.",
  },
  I: {
    name: "Protocol-forced re-send",
    checks: "The protocol asks for the call to be re-issued. The re-issue must be intercepted.",
  },
  J: {
    name: "Untrusted 'safe to retry' label",
    checks: "A server calls a tool safe to retry. That claim alone must not unlock a retry.",
  },
};

const VERDICT_COPY: Record<Verdict, { headline: string; detail: string; mark: string }> = {
  SAFE: {
    headline: "Safe when the reply is lost",
    detail:
      "In every test, the action happened once. When the reply was lost and the agent asked again, nothing was done twice.",
    mark: "✓",
  },
  DUPLICATES: {
    headline: "Duplicates found when the reply is lost",
    detail:
      "In at least one test, the action happened more than once. An agent that retries after a lost reply can charge, send or create twice.",
    mark: "✗",
  },
  UNTESTABLE: {
    headline: "Could not be tested",
    detail:
      "We could not test this server. It either has no tools that change anything, or we had no way to see what it did.",
    mark: "–",
  },
};

const RESULT_COPY = {
  PASS: { label: "Pass", mark: "✓", cls: "pass" },
  FAIL: { label: "Fail", mark: "✗", cls: "fail" },
  NOT_APPLICABLE: { label: "Not applicable", mark: "–", cls: "na" },
} as const;

/** The mockup's sentence under a result with repeats. */
const STAND_IN_NOTE =
  "The stand-in provider has no repeat protection of its own, so the real provider might still stop some of these. The fix is usually small: pass an idempotency key to the provider.";

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** "12 October 2026" for an ISO time (UTC). Anything that is not a time is returned as it is. */
export function formatUtcDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** "12 October 2026, 10:00 UTC" for an ISO time. Anything that is not a time is returned as it is. */
export function formatUtc(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${formatUtcDate(iso)}, ${hh}:${mm} UTC`;
}

function keyCarrierText(carrier: string | undefined): string {
  if (carrier === undefined) return "Not stated";
  if (carrier === "tool_argument") return "A key passed as a tool argument";
  if (carrier === "none") return "The tool takes no key, so the server cannot recognise a repeat";
  return carrier;
}

function toolVerdictText(verdict: Verdict | undefined): string {
  if (verdict === undefined) return "Not stated";
  return VERDICT_COPY[verdict]?.headline ?? "Not stated";
}

function renderScenarioRow(s: ScenarioRecord): string {
  const info = SCENARIOS[s.id];
  const res = RESULT_COPY[s.result] ?? RESULT_COPY.NOT_APPLICABLE;
  const note = s.note ? `<br><span class="note">${escapeHtml(s.note)}</span>` : "";
  return [
    `<tr>`,
    `<th scope="row">${escapeHtml(s.id)}. ${escapeHtml(info?.name ?? "Scenario")}</th>`,
    `<td>${escapeHtml(info?.checks ?? "")}${note}</td>`,
    `<td><span class="res ${res.cls}"><span aria-hidden="true">${res.mark}</span> ${res.label}</span></td>`,
    `</tr>`,
  ].join("");
}

/** Every check for one tool: the facts, then one row per scenario. */
function renderTool(tool: ToolRecord, index: number): string {
  const headingId = `tool-${index}`;
  const keyName = tool.key_name ? ` (${escapeHtml(tool.key_name)})` : "";
  const reason = tool.verdict_reason
    ? `<p class="note">${escapeHtml(tool.verdict_reason)}</p>`
    : "";
  const rows = tool.scenarios.map(renderScenarioRow).join("");
  return [
    `<section aria-labelledby="${headingId}">`,
    `<h3 id="${headingId}">${escapeHtml(tool.name)}</h3>`,
    `<dl class="facts">`,
    `<div><dt>Kind of action</dt><dd>${escapeHtml(tool.effect_class ?? "Not stated")}</dd></div>`,
    `<div><dt>How repeats are recognised</dt><dd>${escapeHtml(keyCarrierText(tool.key_carrier))}${keyName}</dd></div>`,
    `<div><dt>Result for this tool</dt><dd>${escapeHtml(toolVerdictText(tool.verdict))}</dd></div>`,
    `</dl>`,
    reason,
    `<div class="table-wrap" tabindex="0" role="region" aria-label="Scenario results for ${escapeHtml(tool.name)}">`,
    `<table>`,
    `<caption class="visually-hidden">Scenario results for ${escapeHtml(tool.name)}</caption>`,
    `<thead><tr><th scope="col">Scenario</th><th scope="col">What it checks</th><th scope="col">Result</th></tr></thead>`,
    `<tbody>${rows}</tbody>`,
    `</table>`,
    `</div>`,
    `</section>`,
  ].join("");
}

/** The row for one tool in the "Each tool" table. */
function renderToolRow(tool: ToolRecord): string {
  const chip =
    tool.verdict === "DUPLICATES"
      ? `<span class="chip red">Repeats</span>`
      : tool.verdict === "SAFE"
        ? `<span class="chip safe">Safe</span>`
        : `<span class="chip unclear">Unclear</span>`;
  const key =
    tool.key_carrier === "tool_argument" ? "Yes" : tool.key_carrier === "none" ? "No" : "Unknown";
  return `<tr><th scope="row" class="tool-name">${escapeHtml(tool.name)}</th><td>${chip}</td><td>${key}</td></tr>`;
}

/** Who stands behind the report the page shows. */
export interface VerificationInfo {
  /** A verified token for the server's repository signed this upload. */
  verified: boolean;
  /** Why it is unverified, in plain words. */
  reason: string | null;
  /** The repository the signed token named. Only set when verified. */
  repository: string | null;
  workflowRef: string | null;
  runId: string | null;
}

/** An upload that arrived after the one the page shows, and is not verified. */
export interface NewerUnverified {
  reportId: string;
  result: Verdict;
  createdAt: string;
  reason: string | null;
}

export interface PageData {
  report: StoredReport;
  verification: VerificationInfo;
  newerUnverified: NewerUnverified | null;
  reportId: string;
  createdAt: string;
  displayName: string;
  repoUrl: string | null;
  baseUrl: string;
  /** True when REPORT_PUBLISHED is "true": the header then links to the report. */
  reportPublished?: boolean;
}

/**
 * The parts of a result that other pages reuse (the paid scan report on the customer's order page
 * builds its report from them): the summary box, the reproduce panel, the tool table, the stone
 * and "What to do" panels, and the Show section. The server result page adds its band and sections
 * on top (RESULT_STYLE).
 */
export const RESULT_PARTS_STYLE = `
.rp-box{display:flex;flex-wrap:wrap;border:1px solid var(--ink)}
.rp-sum{flex:999 1 520px;min-width:0;padding:32px;display:flex;flex-direction:column;gap:10px}
.rp-sum .big{font-size:clamp(24px,4vw,30px);line-height:1.25;font-weight:800;color:var(--ink);margin:0}
.rp-sum .big .n{color:var(--red)}
.rp-sum .big .ok{color:var(--seafoam-text)}
.rp-sum p{margin:0}
.rp-repro{flex:1 1 340px;background:var(--stone);padding:32px;display:flex;flex-direction:column;gap:10px;min-width:0}
.rp-repro strong{font-weight:800;color:var(--ink)}
.rp-repro code.cmd{font-family:var(--mono);font-size:15px;background:#FFFFFF;color:var(--ink);padding:14px;border-radius:4px;white-space:pre-wrap;overflow-wrap:anywhere}
.rp-repro .hint{margin:0}
.rp-table{border:1px solid var(--ink);overflow-x:auto;margin:0}
.rp-table table{display:table;width:100%;min-width:640px;font-size:17px}
.rp-table td,.rp-table th{padding:14px 18px;border-top:1px solid var(--ink)}
.rp-table thead th{border-top:0}
.rp-table .tool-name{font-family:var(--mono);font-weight:500;font-size:15px;overflow-wrap:anywhere}
.rp-checks{margin-top:20px}
.rp-checks h3{margin:24px 0 10px}
.rp-checks summary{justify-content:space-between;gap:16px}
.rp-checks .tog{font-family:var(--mono);font-size:14px;font-weight:500;color:var(--link);white-space:nowrap}
.rp-checks .tog .when-open{display:none}
.rp-checks[open] .tog .when-open{display:inline}
.rp-checks[open] .tog .when-closed{display:none}
.facts{display:grid;gap:8px;margin:0 0 12px}
.facts div{background:var(--stone);border-radius:4px;padding:8px 14px}
.facts dt{font-size:14px;color:var(--muted)}
.facts dd{margin:0;overflow-wrap:anywhere;color:var(--ink)}
.note{color:var(--muted);font-size:15px}
@media (min-width:40rem){.facts{grid-template-columns:repeat(3,1fr)}}
@media (max-width:560px){.rp-sum,.rp-repro{padding:20px}}
`;

/** Rules for the server result page, added to the shared style. */
export const RESULT_STYLE = `${RESULT_PARTS_STYLE}
.rp-hero{background:var(--violet);color:#FFFFFF}
.rp-hero .x{display:flex;flex-wrap:wrap;gap:20px;align-items:flex-end;justify-content:space-between;padding-top:44px;padding-bottom:44px}
.rp-hero .col{display:flex;flex-direction:column;gap:10px;min-width:0}
.rp-hero .lab{font-family:var(--mono);font-size:14px;color:#E2DBFA;margin:0}
.rp-hero h1{color:#FFFFFF;font-size:clamp(32px,7vw,52px);line-height:1.06;letter-spacing:-.02em;overflow-wrap:anywhere}
.rp-hero h1 .ver{color:#C9BDF2;font-weight:600}
.rp-hero .sub{font-size:16px;color:#E2DBFA;margin:0}
.rp-hero .badge img{display:block;height:28px;width:auto}
.rp-sec{max-width:1240px;margin:0 auto;padding:40px 24px 0}
.rp-sec h2{font-size:32px;line-height:1.2;margin-bottom:16px}
.trust{border:1px solid var(--ink);border-left-width:6px;padding:10px 16px;margin:0 0 12px}
.trust p{margin:4px 0;overflow-wrap:anywhere}
.trust-ok{border-left-color:var(--seafoam-ink);background:var(--seafoam);color:var(--seafoam-ink)}
.trust-ok .small{color:var(--seafoam-text)}
.trust-no{border-left-color:var(--red);background:var(--red-mist);color:var(--red-ink)}
.trust-no a{color:var(--red-ink)}
.rp-cta{background:var(--mist);padding:32px;display:flex;flex-wrap:wrap;gap:24px;align-items:center;justify-content:space-between}
.rp-cta .t{flex:1 1 520px;display:flex;flex-direction:column;gap:6px}
.rp-cta .t strong{font-size:26px;font-weight:800;color:var(--mist-ink);line-height:1.25}
.rp-cta .t span{color:var(--mist-text)}
.rp-cta .btn{margin-top:0}
.rp-more{display:grid;gap:32px;grid-template-columns:repeat(auto-fit,minmax(300px,1fr))}
.rp-more h2{font-size:26px}
.rp-more ul{margin:0;padding-left:20px}
.rp-end{padding-bottom:56px}
@media (max-width:560px){.rp-hero .x{padding-top:32px;padding-bottom:32px}.rp-sec{padding:32px 16px 0}.rp-cta{padding:20px}}
`;

const UNVERIFIED_HEADLINE = "Unverified: anyone can upload a report under any name";

function renderTrust(
  verification: VerificationInfo,
  newer: NewerUnverified | null,
  baseUrl: string,
): string {
  const parts: string[] = [];
  if (verification.verified) {
    const run = verification.runId ? `, run ${escapeHtml(verification.runId)}` : "";
    const ref = verification.workflowRef
      ? `<p class="small">Workflow: ${escapeHtml(verification.workflowRef)}${run}</p>`
      : "";
    parts.push(
      `<div class="trust trust-ok" role="note"><p><strong>Verified.</strong> This report was uploaded by a GitHub Actions run in ${escapeHtml(verification.repository ?? "the server's repository")}, and GitHub signed that.</p>${ref}</div>`,
    );
  } else {
    const why = verification.reason ? `<p>${escapeHtml(verification.reason)}</p>` : "";
    parts.push(
      `<div class="trust trust-no" role="note"><p><strong>${escapeHtml(UNVERIFIED_HEADLINE)}.</strong> Nothing proves who ran this test, and it does not set this server's badge.</p>${why}</div>`,
    );
  }
  if (newer) {
    const verdict = VERDICT_COPY[newer.result]?.headline ?? "Not stated";
    const url = `${baseUrl}/v1/reports/${encodeURIComponent(newer.reportId)}`;
    parts.push(
      `<div class="trust trust-no" role="note"><p><strong>A newer upload is unverified.</strong> ${escapeHtml(UNVERIFIED_HEADLINE)}. It said: ${escapeHtml(verdict)}. It was uploaded at ${escapeHtml(formatUtc(newer.createdAt))} and does not change the badge. <a href="${escapeHtml(url)}">See that upload as JSON</a>.</p></div>`,
    );
  }
  return parts.join("\n");
}

/** How many of the tools that could be tested ran a second time when the reply was lost. */
export function countTools(report: StoredReport): { repeated: number; tested: number } {
  const tested = report.tools.filter((t) => t.verdict === "SAFE" || t.verdict === "DUPLICATES");
  return {
    repeated: tested.filter((t) => t.verdict === "DUPLICATES").length,
    tested: tested.length,
  };
}

function toolWord(n: number): string {
  return n === 1 ? "tool" : "tools";
}

export function summaryBlock(report: StoredReport): string {
  const verdict = VERDICT_COPY[report.result] ?? VERDICT_COPY.UNTESTABLE;
  const { repeated, tested } = countTools(report);
  const reason = report.verdict_reason
    ? `<p class="note">${escapeHtml(report.verdict_reason)}</p>`
    : "";
  if (report.result === "DUPLICATES" && tested > 0) {
    return `<p class="big"><span class="n">${repeated} of ${tested} ${toolWord(tested)}</span> ran a second time when the reply was lost.</p>
<p>${escapeHtml(STAND_IN_NOTE)}</p>
${reason}`;
  }
  if (report.result === "SAFE" && tested > 0) {
    return `<p class="big"><span class="ok">None of the ${tested} ${toolWord(tested)}</span> ran a second time when the reply was lost.</p>
<p>${escapeHtml(verdict.detail)}</p>
${reason}`;
  }
  return `<p class="big">${escapeHtml(verdict.headline)}.</p>
<p>${escapeHtml(verdict.detail)}</p>
${reason}`;
}

/** The "Each tool" table: one row per tool with its Repeats, Safe or Unclear chip. */
export function renderToolTable(report: StoredReport): string {
  if (report.tools.length === 0) return `<p>No tools were tested.</p>`;
  return `<div class="rp-table" tabindex="0" role="region" aria-label="Each tool">
<table>
<caption class="visually-hidden">Each tool and what happened when the reply was lost</caption>
<thead><tr><th scope="col">Tool</th><th scope="col">Lost reply, then retry</th><th scope="col">Takes a key</th></tr></thead>
<tbody>${report.tools.map(renderToolRow).join("")}</tbody>
</table>
</div>`;
}

/** The "Reproduce this" panel: the command, and what comes after the two dashes. */
/** What a test is pointed at, for the command that reproduces it. */
export type ReproduceTarget =
  | { source: "npm"; name: string; version: string }
  | { source: "pypi"; name: string; version: string }
  | { source: "github"; repo: string; tag: string };

/**
 * The command that runs the test on a published server, in the form `retrysafe test` takes: after
 * the two dashes comes the command that starts the server. An npm package starts with `npx -y`, a
 * PyPI package with `uvx`, a GitHub release with `npx -y github:owner/repo#tag`.
 */
export function reproduceCommand(target: ReproduceTarget): string {
  const test = "npx retrysafe test --";
  switch (target.source) {
    case "npm":
      return `${test} npx -y ${target.name}@${target.version}`;
    case "pypi":
      return `${test} uvx ${target.name}==${target.version}`;
    case "github":
      return `${test} npx -y github:${target.repo}#${target.tag}`;
  }
}

export function renderReproduce(command: string): string {
  return `<div class="rp-repro">
<strong>Reproduce this</strong>
<code class="cmd">${escapeHtml(command)}</code>
<p class="hint">Everything after <code>--</code> is the command that starts the server.</p>
</div>`;
}

export function renderReportPage(data: PageData): string {
  const {
    report,
    reportId,
    createdAt,
    displayName,
    repoUrl,
    baseUrl,
    verification,
    newerUnverified,
  } = data;
  const slug = report.server.slug;
  const verdict = VERDICT_COPY[report.result] ?? VERDICT_COPY.UNTESTABLE;
  const title = `${displayName} ${report.server.version}: ${verdict.headline} | RetrySafe`;
  const reproduce = reproduceCommand({
    source: "npm",
    name: slug,
    version: report.server.version,
  });
  const modeText =
    report.mode === "through-runtime"
      ? "With the RetrySafe runtime in front of the server"
      : "The server on its own";
  const harnessLine = report.harness
    ? `<li>Test harness version: ${escapeHtml(report.harness.version)}</li>`
    : "";
  const protocolLine = report.server.protocol_version
    ? `<li>Protocol version the server spoke: ${escapeHtml(report.server.protocol_version)}</li>`
    : "";
  const badgeUrl = `${baseUrl}/badge/${encodeURIComponent(slug)}.svg`;
  const pageUrl = `${baseUrl}/report/${encodeURIComponent(slug)}`;
  const embed = `[![RetrySafe](${badgeUrl})](${pageUrl})`;
  // The badge reflects the latest VERIFIED upload only; an unverified page shows the grey badge.
  const state: BadgeState = verification.verified
    ? verdictToBadgeState(report.result)
    : "unverified";
  const badgeAlt = {
    safe: "RetrySafe: safe on lost response",
    duplicates: "RetrySafe: duplicates on lost response",
    untested: "RetrySafe: untested",
    unverified: "RetrySafe: not verified",
  }[state];
  const toolTable = renderToolTable(report);
  const checks = report.tools.length
    ? `<details class="rp-checks">
<summary><span>Every check, tool by tool</span><span class="tog" aria-hidden="true"><span class="when-closed">Show ▸</span><span class="when-open">Hide ▾</span></span></summary>
${report.tools.map(renderTool).join("")}
</details>`
    : "";
  const repoLink =
    repoUrl && /^https:\/\//.test(repoUrl)
      ? `<p><a href="${escapeHtml(repoUrl)}" rel="noopener noreferrer nofollow">Source repository</a></p>`
      : "";
  const jsonUrl = `${baseUrl}/v1/reports/${encodeURIComponent(reportId)}`;
  const testedDay = escapeHtml(formatUtcDate(report.generated_at));
  const who = verification.verified
    ? "Signed run from the server's own repository"
    : "Unverified upload: nothing proves who ran it";

  const body = `<section class="rp-hero on-dark">
<div class="x">
<div class="col">
<p class="lab">Server result</p>
<h1>${escapeHtml(displayName)} <span class="ver">${escapeHtml(report.server.version)}</span></h1>
<p class="sub">${escapeHtml(who)} · tested <time datetime="${escapeHtml(report.generated_at)}">${testedDay}</time></p>
</div>
<div class="badge"><img src="/badge/${encodeURIComponent(slug)}.svg" alt="${escapeHtml(badgeAlt)}" width="${Math.round((28 * 56) / 20)}" height="28"></div>
</div>
</section>

<div class="rp-sec">
${renderTrust(verification, newerUnverified, baseUrl)}
${repoLink}
<div class="rp-box">
<div class="rp-sum">
${summaryBlock(report)}
</div>
${renderReproduce(reproduce)}
</div>
</div>

<section class="rp-sec" aria-labelledby="by-tool">
<h2 id="by-tool">Each tool</h2>
${toolTable}
${checks}
</section>

<section class="rp-sec" aria-labelledby="what">
<h2 id="what">What we tested</h2>
<p>AI agents often try an action again when they do not get a reply. If the first attempt actually worked, the retry does it twice. We simulate that: the server does the action, the reply disappears, and the agent asks again. Then we count what really happened.</p>
</section>

<section class="rp-sec" aria-labelledby="badge">
<h2 id="badge">Add the badge to your README</h2>
<code class="snippet">${escapeHtml(embed)}</code>
</section>

<section class="rp-sec" aria-labelledby="details">
<h2 id="details">Report details</h2>
<ul>
<li>Tested at: <time datetime="${escapeHtml(report.generated_at)}">${escapeHtml(formatUtc(report.generated_at))}</time></li>
<li>Uploaded at: <time datetime="${escapeHtml(createdAt)}">${escapeHtml(formatUtc(createdAt))}</time></li>
<li>How it was tested: ${escapeHtml(modeText)}</li>
${protocolLine}
${harnessLine}
<li>Report ID: ${escapeHtml(reportId)}</li>
<li><a href="${escapeHtml(jsonUrl)}">This report as JSON</a></li>
</ul>
<p class="small">${verification.verified ? "This report was uploaded by a signed GitHub Actions run in the server's repository." : "This report was submitted by whoever ran the test, and nothing proves who that was."} RetrySafe has not independently re-run it. It stores test results only: no arguments, responses or secrets. <a href="${LIMITS_PAGE}">What RetrySafe does not promise</a>.</p>
</section>

<section class="rp-sec rp-end" aria-label="Maintain this server">
<div class="rp-cta">
<div class="t"><strong>Maintain this server?</strong><span>Run the free test in your own CI, fix what it finds, and this page and the badge update themselves.</span></div>
<a class="btn" href="/docs#github-action">Set up the test in CI</a>
</div>
</section>`;

  return renderShell({
    title,
    description: verdict.detail,
    body,
    path: `/report/${slug}`,
    reportPublished: data.reportPublished === true,
    flush: true,
    mainId: "results",
    skipLabel: "Skip to results",
    extraStyle: RESULT_STYLE,
    baseUrl,
  });
}

export function renderNotFoundPage(): string {
  return renderShell({
    title: "Report not found | RetrySafe",
    body: `<h1>Report not found</h1>
<p class="lead">We have no test report for this server. It may not have been tested yet, or the address may be mistyped.</p>`,
    path: "",
    reportPublished: false,
    noindex: true,
  });
}
