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
    headline: "Repeats an action when the reply is lost",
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

/** The sentence about the provider the test ran against, under a result with repeats. */
export const STAND_IN_NOTE =
  "The stand-in provider has no repeat protection of its own, so the real provider might still stop some of these.";

/** The three causes the test tool writes on a tool that repeated (packages/tester reporter). */
export const CAUSE_NO_KEY =
  "The tool takes no key, so the server had nothing to pass to the provider.";
export const CAUSE_NOT_PASSED =
  "The tool takes a key, but the server did not pass it to the provider.";
export const CAUSE_PASSED = "The key was passed to the provider and the action still repeated.";

export const CAUSE_PASSED_NO_PROTECTION =
  "The key was passed to the provider, but the provider has no repeat protection.";

const KEEP_IN_SERVER =
  "keep the answer in the server: store the key with the result, and return the stored result on a repeat.";

/** What to change, by why the tool repeated. */
export const CAUSE_ADVICE: Readonly<Record<string, string>> = {
  [CAUSE_NO_KEY]: `The tool takes no key. Add a key argument, and pass it to the provider if the provider documents one. If it does not, ${KEEP_IN_SERVER}`,
  [CAUSE_NOT_PASSED]:
    "The tool takes a key, but the server did not pass it on. Pass the key the tool already takes on to the provider.",
  [CAUSE_PASSED]:
    "The key was passed and the action still repeated, even though the provider has repeat protection. So the key did not arrive under the name the provider documents. Check that the server sends the key under that name.",
  [CAUSE_PASSED_NO_PROTECTION]: `The key reached the provider, but the provider has no repeat protection, so it cannot stop a repeat. The fix is to ${KEEP_IN_SERVER}`,
};

/** Advice for a repeat whose cause the report does not record (a report from before causes were written). */
export const ADVICE_UNKNOWN_CAUSE = `Give the provider a key it documents, so it can see that a second request is a repeat. If the provider documents none, ${KEEP_IN_SERVER}`;

/** One short line for the summary, by cause; the full steps are in What to do. */
const CAUSE_SUMMARY: Readonly<Record<string, string>> = {
  [CAUSE_NO_KEY]: "The tools that repeat take no key, so the fix starts with one.",
  [CAUSE_NOT_PASSED]:
    "The tools that repeat take a key, but the server does not pass it on to the provider. The fix is usually small: pass it on.",
  [CAUSE_PASSED]:
    "The key reaches the provider and the action still repeats, so the key is not arriving under the name the provider documents. The fix is to send it under that name.",
  [CAUSE_PASSED_NO_PROTECTION]:
    "The key reaches the provider, but the provider has no repeat protection, so the fix is to keep the answer in the server: store the key with the result, and return the stored result on a repeat.",
};

/** The tools that repeated, grouped by cause, in table order. `cause` is undefined when the report records none. */
export function repeatGroups(
  report: StoredReport | null,
): { cause: string | undefined; tools: string[] }[] {
  const groups: { cause: string | undefined; tools: string[] }[] = [];
  for (const t of report?.tools ?? []) {
    if (t.verdict !== "DUPLICATES") continue;
    const cause =
      t.repeat_cause !== undefined && t.repeat_cause in CAUSE_ADVICE ? t.repeat_cause : undefined;
    const g = groups.find((x) => x.cause === cause);
    if (g === undefined) groups.push({ cause, tools: [t.name] });
    else g.tools.push(t.name);
  }
  return groups;
}

/** The advice for one group of repeating tools. */
export function adviceFor(cause: string | undefined): string {
  return cause === undefined ? ADVICE_UNKNOWN_CAUSE : (CAUSE_ADVICE[cause] ?? ADVICE_UNKNOWN_CAUSE);
}

function codeList(names: readonly string[]): string {
  const c = names.map((n) => `<code>${escapeHtml(n)}</code>`);
  return c.length <= 1 ? c.join("") : `${c.slice(0, -1).join(", ")} and ${c[c.length - 1]}`;
}

/** The advice as paragraphs, one per cause, naming the tools when there is more than one cause. */
function adviceParagraphs(
  groups: { cause: string | undefined; tools: string[] }[],
  short: boolean,
): string {
  if (short && groups.length > 1) {
    return "<p>The tools repeated for different reasons, so the fix differs. Each row in the table says why; What to do takes them one by one.</p>";
  }
  return groups
    .map((g) => {
      const text =
        short && g.cause !== undefined
          ? (CAUSE_SUMMARY[g.cause] ?? adviceFor(g.cause))
          : adviceFor(g.cause);
      const lead = groups.length > 1 ? `For ${codeList(g.tools)}: ` : "";
      return `<p>${lead}${escapeHtml(text)}</p>`;
    })
    .join("\n");
}

/** The "What to do" steps for repeating tools, one list item per cause. */
export function repeatAdviceItems(report: StoredReport | null): string {
  return repeatGroups(report)
    .map((g) => `<li>For ${codeList(g.tools)}: ${escapeHtml(adviceFor(g.cause))}</li>`)
    .join("\n");
}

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

/** The kind of action, in plain words. The harness's own label is never shown. */
export function effectWords(raw: string | undefined): string {
  if (raw === undefined) return "Not stated";
  const text = raw.toUpperCase();
  const changes = text.includes("MUTATING");
  const final = text.includes("IRREVERSIBLE");
  if (changes && final) return "Changes something, and the change cannot be taken back";
  if (changes) return "Changes something";
  if (text.includes("READ")) return "Only reads";
  return "Not stated";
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

/** The plain name of a check (scenario A to J), or "A check" for one this version does not know. */
export function scenarioName(id: string): string {
  return SCENARIOS[id]?.name ?? "A check";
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
    `<div><dt>Kind of action</dt><dd>${escapeHtml(effectWords(tool.effect_class))}</dd></div>`,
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
        : toolKind(tool) === "could-not"
          ? `<span class="chip unclear">Could not test</span>`
          : `<span class="chip unclear">Unclear</span>`;
  const key =
    tool.key_carrier === "tool_argument" ? "Yes" : tool.key_carrier === "none" ? "No" : "Unknown";
  // A tool that repeated says why on its own row, so the cause shows without opening anything.
  const cause =
    tool.verdict === "DUPLICATES" && tool.repeat_cause
      ? `<span class="cause">${escapeHtml(tool.repeat_cause)}</span>`
      : "";
  return `<tr><th scope="row" class="tool-name">${escapeHtml(tool.name)}${cause}</th><td>${chip}</td><td>${key}</td></tr>`;
}

/** Who stands behind the report the page shows. */
export interface VerificationInfo {
  /** A verified token for the server's repository signed this upload. */
  verified: boolean;
  /** RetrySafe ran this test itself and uploaded it with its own report key. Not a GitHub verification. */
  runByRetrySafe?: boolean;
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

/** The server's other current run: RetrySafe's, when the page shows the signed one, or the reverse. */
export interface OtherRun {
  kind: "retrysafe" | "signed";
  reportId: string;
  result: Verdict;
  createdAt: string;
}

export interface PageData {
  report: StoredReport;
  verification: VerificationInfo;
  newerUnverified: NewerUnverified | null;
  /** Set when the server has both a RetrySafe run and a signed run and the page shows one. */
  otherRun?: OtherRun | null;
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
.rp-table .tool-name .cause{display:block;font-family:var(--sans);font-weight:400;font-size:15px;margin-top:6px;overflow-wrap:normal}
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
@media (max-width:560px){.rp-sum,.rp-repro{padding:20px}.rp-table table{min-width:0;font-size:15px}.rp-table td,.rp-table th{padding:10px 8px}.rp-table thead th{overflow-wrap:anywhere;hyphens:auto}.rp-table .tool-name{font-size:12px}}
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
  other: OtherRun | null = null,
  slug = "",
): string {
  const parts: string[] = [];
  if (verification.runByRetrySafe) {
    parts.push(
      `<div class="trust trust-ok" role="note"><p><strong>Run by RetrySafe.</strong> RetrySafe ran this test itself and uploaded the result with its own key. The people who make this server did not run it or sign it.</p><p class="small">This page shows the newer of RetrySafe's run and the server's own GitHub-signed run. The badge follows the signed run.</p></div>`,
    );
  } else if (verification.verified) {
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
  if (other) {
    const verdict = VERDICT_COPY[other.result]?.headline ?? "Not stated";
    const url = `${baseUrl}/report/${encodeURIComponent(slug)}?r=${encodeURIComponent(other.reportId)}`;
    const what =
      other.kind === "signed"
        ? "A run signed by the server's own GitHub repository"
        : "A run by RetrySafe";
    parts.push(
      `<div class="trust trust-ok" role="note"><p><strong>${escapeHtml(what)} is also on file.</strong> It said: ${escapeHtml(verdict)}. It was uploaded at ${escapeHtml(formatUtc(other.createdAt))}. <a href="${escapeHtml(url)}">See that run</a>.</p></div>`,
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

/** What happened to one tool, in the four ways a report can say it. */
export type ToolKind = "repeats" | "safe" | "unclear" | "could-not";

/**
 * An Unclear tool is one the scan could not judge because it could not count what a second request
 * did; its reason starts with "Unclear:" (packages/tester reporter.ts). Any other untestable tool
 * could not be tested at all, for example because no arguments the tool accepted could be made.
 */
export function toolKind(tool: Pick<ToolRecord, "verdict" | "verdict_reason">): ToolKind {
  if (tool.verdict === "DUPLICATES") return "repeats";
  if (tool.verdict === "SAFE") return "safe";
  return (tool.verdict_reason ?? "").startsWith("Unclear:") ? "unclear" : "could-not";
}

export interface ToolCounts {
  /** Tools that ran a second time. */
  repeated: number;
  /** Tools that could be tested: safe or repeating. */
  tested: number;
  safe: number;
  unclear: number;
  couldNot: number;
  /** Every tool the scan tried. */
  total: number;
}

/** How many of the tools the scan tried ran a second time when the reply was lost, and the rest. */
export function countTools(report: StoredReport): ToolCounts {
  const kinds = report.tools.map(toolKind);
  const n = (k: ToolKind) => kinds.filter((x) => x === k).length;
  const repeated = n("repeats");
  const safe = n("safe");
  return {
    repeated,
    tested: repeated + safe,
    safe,
    unclear: n("unclear"),
    couldNot: n("could-not"),
    total: kinds.length,
  };
}

function toolWord(n: number): string {
  return n === 1 ? "tool" : "tools";
}

/** "4 were unclear, and 1 could not be tested": the tools that did not repeat, said once, zeros left out. */
function restClause(c: ToolCounts): string {
  const parts: string[] = [];
  if (c.safe > 0) parts.push(`${c.safe} ${c.safe === 1 ? "was" : "were"} safe`);
  if (c.unclear > 0) parts.push(`${c.unclear} ${c.unclear === 1 ? "was" : "were"} unclear`);
  if (c.couldNot > 0) parts.push(`${c.couldNot} could not be tested`);
  if (parts.length === 0) return "";
  const last = parts[parts.length - 1];
  const joined = parts.length === 1 ? last : `${parts.slice(0, -1).join(", ")}, and ${last}`;
  return `${joined}.`;
}

/** `cliName: false` leaves out the line that names the command-line tool's own label (a scan buyer has no use for it). */
/**
 * `providerNote` replaces the sentence about the stand-in provider (the sample runs against the demo
 * server's own provider). `advice: "short"` gives one line per cause, for a page whose What to do has the steps.
 */
export function summaryBlock(
  report: StoredReport,
  opts: { cliName?: boolean; providerNote?: string | undefined; advice?: "full" | "short" } = {},
): string {
  const cli =
    opts.cliName === false
      ? ""
      : `<p class="small">In the command-line tool this result is called ${escapeHtml(report.result)}.</p>`;
  const verdict = VERDICT_COPY[report.result] ?? VERDICT_COPY.UNTESTABLE;
  const counts = countTools(report);
  const { repeated, tested, total } = counts;
  const reason = report.verdict_reason
    ? `<p class="note">${escapeHtml(report.verdict_reason)}</p>`
    : "";
  if (report.result === "DUPLICATES" && repeated > 0) {
    const lead = `<span class="n">${repeated} of the ${total} ${toolWord(total)} tested</span> ran a second time when the reply was lost.`;
    const rest = restClause(counts);
    return `<p class="big">${lead}${rest === "" ? "" : ` ${escapeHtml(rest)}`}</p>
<p>${escapeHtml(opts.providerNote ?? STAND_IN_NOTE)}</p>
${adviceParagraphs(repeatGroups(report), opts.advice === "short")}
${reason}
${cli}`;
  }
  if (report.result === "SAFE" && tested > 0) {
    const rest = tested === total ? "" : restClause({ ...counts, safe: 0 });
    const lead = tested === total ? tested : total;
    return `<p class="big"><span class="ok">None of the ${lead} ${toolWord(lead)}</span> ${tested === total ? "" : "tested "}ran a second time when the reply was lost.${rest === "" ? "" : ` ${escapeHtml(rest)}`}</p>
<p>${escapeHtml(verdict.detail)}</p>
${reason}
${cli}`;
  }
  return `<p class="big">${escapeHtml(verdict.headline)}.</p>
<p>${escapeHtml(verdict.detail)}</p>
${reason}
${cli}`;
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

/** The start of every reproduce command: after the two dashes comes the server's start command. */
export const REPRODUCE_TEST = "npx -y @retrysafe/cli test --";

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
  const test = REPRODUCE_TEST;
  switch (target.source) {
    case "npm":
      return `${test} npx -y ${target.name}@${target.version}`;
    case "pypi":
      return `${test} uvx ${target.name}==${target.version}`;
    case "github":
      return `${test} npx -y github:${target.repo}#${target.tag}`;
  }
}

/**
 * A signed run from a repository: the repository its signed token named, when this page is one.
 * A Run by RetrySafe page and an unverified upload give null.
 */
export function signedRunRepository(verification: VerificationInfo): string | null {
  if (verification.runByRetrySafe === true || !verification.verified) return null;
  const repo = verification.repository;
  return repo && GITHUB_REPO.test(repo) ? repo : null;
}

const GITHUB_REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

/**
 * The hint under a signed run's command. The run keeps only the program's name, never its
 * arguments, so the page cannot rebuild the start command, and it never guesses a package name
 * from the repository's name: it points at a checkout of the repository instead.
 */
export function signedRunReproduceHint(repo: string): string {
  const safe = escapeHtml(repo);
  return `Run it from a checkout of <a href="https://github.com/${safe}" rel="noopener noreferrer nofollow">${safe}</a>, with that repository's own start command after <code>--</code>. The signed run does not record the full command, so this page does not guess one.`;
}

export const REPRODUCE_HINT_HTML =
  "Everything after <code>--</code> is the command that starts the server.";

/** `hintHtml` is trusted markup written in code, never stored text. */
export function renderReproduce(command: string, hintHtml: string = REPRODUCE_HINT_HTML): string {
  return `<div class="rp-repro">
<strong>Reproduce this</strong>
<code class="cmd">${escapeHtml(command)}</code>
<p class="hint">${hintHtml}</p>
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
    otherRun,
  } = data;
  const slug = report.server.slug;
  const verdict = VERDICT_COPY[report.result] ?? VERDICT_COPY.UNTESTABLE;
  const title = `${displayName} ${report.server.version}: ${verdict.headline} | RetrySafe`;
  const signedRepo = signedRunRepository(verification);
  const reproduce = signedRepo
    ? `${REPRODUCE_TEST} <the repository's start command>`
    : reproduceCommand({
        source: "npm",
        name: slug,
        version: report.server.version,
      });
  const reproduceHint = signedRepo ? signedRunReproduceHint(signedRepo) : REPRODUCE_HINT_HTML;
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
  const runByRetrySafe = verification.runByRetrySafe === true;
  const who = runByRetrySafe
    ? "Run by RetrySafe"
    : verification.verified
      ? "Signed run from the server's own repository"
      : "Unverified upload: nothing proves who ran it";
  // A Run by RetrySafe page has no badge: the badge is the server's own, set by its own signed run.
  const heroBadge = runByRetrySafe
    ? ""
    : `<div class="badge"><img src="/badge/${encodeURIComponent(slug)}.svg" alt="${escapeHtml(badgeAlt)}" width="${Math.round((28 * 56) / 20)}" height="28"></div>`;
  const badgeSection = runByRetrySafe
    ? ""
    : `<section class="rp-sec" aria-labelledby="badge">
<h2 id="badge">Add the badge to your README</h2>
<code class="snippet">${escapeHtml(embed)}</code>
</section>
`;
  const closing = runByRetrySafe
    ? "RetrySafe ran this test itself with the harness version above."
    : `${verification.verified ? "This report was uploaded by a signed GitHub Actions run in the server's repository." : "This report was submitted by whoever ran the test, and nothing proves who that was."} RetrySafe has not independently re-run it.`;

  const body = `<section class="rp-hero on-dark">
<div class="x">
<div class="col">
<p class="lab">Server result</p>
<h1>${escapeHtml(displayName)} <span class="ver">${escapeHtml(report.server.version)}</span></h1>
<p class="sub">${escapeHtml(who)} · tested <time datetime="${escapeHtml(report.generated_at)}">${testedDay}</time></p>
</div>
${heroBadge}
</div>
</section>

<div class="rp-sec">
${renderTrust(verification, newerUnverified, baseUrl, otherRun ?? null, slug)}
${repoLink}
<div class="rp-box">
<div class="rp-sum">
${summaryBlock(report)}
</div>
${renderReproduce(reproduce, reproduceHint)}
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

${badgeSection}<section class="rp-sec" aria-labelledby="details">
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
<p class="small">${closing} It stores test results only: no arguments, responses or secrets. <a href="${LIMITS_PAGE}">What RetrySafe does not promise</a>.</p>
</section>

<section class="rp-sec rp-end" aria-label="Maintain this server">
<div class="rp-cta">
<div class="t"><strong>Maintain this server?</strong><span>${runByRetrySafe ? "Run the free test in your own CI, fix what it finds, and get a badge for your README." : "Run the free test in your own CI, fix what it finds, and this page and the badge update themselves."}</span></div>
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
