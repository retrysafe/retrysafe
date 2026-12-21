/**
 * Turns a harness run into `report.json`, `report.md`, a verdict and `badge.svg`
 * The JSON format is documented in docs/report-format.md and
 * described by docs/report.schema.json.
 *
 * Nothing private goes into a report: no tool arguments, no server command arguments, no
 * payloads. Only the keys the harness itself made up, effect counts, and plain-language results.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type BadgeVerdict, renderBadge } from "./badge.ts";
import { normaliseHost } from "./paid-call.ts";
import { type BodyKind, noSecondWords } from "./repeat-shape.ts";
import type {
  HarnessResult,
  JudgedEndpoint,
  KeyAtProvider,
  NoSecondRequest,
  RepeatEvidence,
  RepeatedRequest,
  ScenarioRun,
  ToolRun,
} from "./runner.ts";
import type {
  ClaimedAnnotations,
  HarnessMode,
  KeyCarrier,
  ScenarioId,
  ScenarioVerdict,
} from "./scenarios/types.ts";
import type { SentRequest } from "./session.ts";

export { BADGE_TEXT, type BadgeVerdict, renderBadge } from "./badge.ts";

export const REPORT_SCHEMA_VERSION = 1;

export type Verdict = BadgeVerdict;

export interface ReportRequest {
  readonly n: number;
  readonly requestId: number;
  readonly method: string;
  readonly tool: string | null;
  readonly key: string | null;
  readonly keyIn: readonly ("argument" | "meta")[];
  readonly outcome: string;
}

export interface ReportScenario {
  readonly id: ScenarioId;
  readonly name: string;
  readonly result: ScenarioVerdict;
  readonly summary: string;
  readonly detail: string | null;
  readonly duplicate: boolean;
  readonly effects: {
    readonly observed: number | null;
    readonly expectedMin: number;
    readonly expectedMax: number;
  };
  readonly requests: readonly ReportRequest[];
  readonly notes: readonly string[];
  /** For a repeat: whether the repeated writes carried a repeat key when they reached the provider. */
  readonly keyAtProvider?: KeyAtProvider;
}

export interface ReportTool {
  readonly name: string;
  readonly effectClassification: string;
  readonly keyCarrier: KeyCarrier;
  readonly claimedAnnotations: ClaimedAnnotations | null;
  /** `writesPerAction` is present only when `ok`: how many provider writes one plain call made. */
  readonly observation: {
    readonly ok: boolean;
    readonly detail: string;
    readonly writesPerAction?: number;
  };
  readonly verdict: Verdict;
  readonly verdictReason: string;
  /**
   * For a tool that repeated: the plain cause, from whether the key reached the provider. One of
   * "The tool takes no key...", "The tool takes a key, but the server did not pass it to the
   * provider.", or "The key was passed to the provider and the action still repeated." (with a
   * metadata-only variant for scenario I).
   */
  readonly repeatCause?: string;
  readonly scenarios: readonly ReportScenario[];
  /**
   * Optional (owner ruling, October 26): for a tool that reads DUPLICATES under the behaviour rule,
   * the evidence for each repeated write that counted. Never a value: field names only.
   */
  readonly evidence?: readonly ReportEvidence[];
}

/** One repeated write behind a DUPLICATES tool (docs/report-format.md, "evidence"). */
export interface ReportEvidence {
  readonly method: string;
  readonly host: string;
  readonly path: string;
  /** For a GraphQL mutation: its root fields, comma separated. */
  readonly operations?: string;
  /** The most times it was sent in one scenario that repeated. */
  readonly count: number;
  readonly scenarios: readonly ScenarioId[];
  /** Why the behaviour rule judged it the tool's own action. */
  readonly why: "listed" | "own-path" | "own-content";
  /** How many tools' calls wrote to that place in the run. */
  readonly toolsAtPlace: number;
  /** Whether the writes carried the call's own content (null: unknown). */
  readonly carriedContent: boolean | null;
  /** The signs that the request changes something, as "kind:word". */
  readonly writeSignals: readonly string[];
  /** The request body's shape: its field names only, sorted, at most 30, each at most 40 characters. */
  readonly bodyShape: { readonly kind: BodyKind; readonly fields: readonly string[] };
}

export interface Report {
  readonly schemaVersion: typeof REPORT_SCHEMA_VERSION;
  readonly generatedAt: string;
  /**
   * The GitHub repository (owner/name) the run belongs to. Present only when the harness ran in
   * GitHub Actions (from GITHUB_REPOSITORY) and the value has the shape of a repository name.
   * The results store uses it to bind a signed upload to that repository.
   */
  readonly repository?: string;
  readonly mode: HarnessMode;
  readonly server: {
    readonly name: string;
    readonly version: string;
    readonly protocolVersion: string;
    readonly command: string;
  };
  readonly verdict: Verdict;
  readonly verdictReason: string;
  readonly summary: {
    readonly toolsTested: number;
    readonly toolsSkipped: number;
    readonly toolCalls: number;
    readonly scenarios: Readonly<Record<ScenarioVerdict, number>>;
    readonly duplicates: number;
  };
  readonly tools: readonly ReportTool[];
  readonly skippedTools: readonly { readonly name: string; readonly reason: string }[];
  readonly problems: readonly string[];
}

/** Every tool we test is treated as a state-changing, hard-to-undo action. */
const EFFECT_CLASSIFICATION = "MUTATING / IRREVERSIBLE";

/** The same request seen in several scenarios once, with the most times it was seen in one. */
function mergeRequests(requests: readonly RepeatedRequest[]): RepeatedRequest[] {
  const merged = new Map<string, RepeatedRequest>();
  for (const r of requests) {
    const key = `${r.method} ${r.host} ${r.path}`;
    const found = merged.get(key);
    if (found === undefined || r.count > found.count) merged.set(key, r);
  }
  return [...merged.values()];
}

/**
 * A host as the report shows it. It came from the request's Host header, which the server under
 * test chose, so only the characters a host name can hold are kept.
 */
function shownHost(host: string): string {
  return host.replace(/[^a-z0-9.\-:[\]_]/gi, "?").slice(0, 100);
}

/** "POST api.example.com/v1/orders (2 times)", for the first few requests. */
function describeRequests(all: readonly RepeatedRequest[]): string {
  const requests = mergeRequests(all);
  const shown = requests.slice(0, 8).map((r) => {
    const times = r.count > 1 ? ` (${r.count} times)` : "";
    return `${r.method} ${shownHost(r.host)}${r.path}${times}`;
  });
  const more = requests.length > 8 ? ` and ${requests.length - 8} more` : "";
  return `${shown.join(", ")}${more}`;
}

/** "a.test", "a.test and b.test", "a.test, b.test, c.test and 2 more". */
function hostList(hosts: readonly string[]): string {
  const shown = hosts.slice(0, 5).map(shownHost);
  const more = hosts.length - shown.length;
  if (more > 0) return `${shown.join(", ")} and ${more} more`;
  if (shown.length <= 1) return shown.join("");
  return `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}

/**
 * Every tool verdict reason for an Unclear tool starts with this. An Unclear tool is reported with
 * the verdict UNTESTABLE (the report format has three verdicts); this start is what tells it apart,
 * for the written report, the site that shows it and the count in `countUnclearTools`.
 */
export const UNCLEAR_REASON_START = "Unclear:";

function isUnclearReason(verdict: Verdict, reason: string): boolean {
  return verdict === "UNTESTABLE" && reason.startsWith(UNCLEAR_REASON_START);
}

/** True for a tool of a report (report.json) that ended Unclear. */
export function isUnclearTool(tool: {
  readonly verdict: string;
  readonly verdictReason: string;
}): boolean {
  return tool.verdict === "UNTESTABLE" && tool.verdictReason.startsWith(UNCLEAR_REASON_START);
}

/**
 * How many tools of a report ended Unclear: each wrote to an address that is not a provider we
 * know, not in the server's settings, flags or files, and not put there by the scan. Read from a
 * stored report.json to measure how often the counting rule leaves a tool Unclear.
 */
export function countUnclearTools(report: {
  readonly tools: readonly { readonly verdict: string; readonly verdictReason: string }[];
}): number {
  return report.tools.filter(isUnclearTool).length;
}

/** Every write a tool made at an address the scan does not count, in calibration and in the scenarios. */
function outsideWrites(tool: ToolRun): RepeatedRequest[] {
  return [...(tool.outside ?? []), ...tool.scenarios.flatMap((s) => s.outside ?? [])];
}

/** Behaviour rule: every write a tool made at a background endpoint. */
function backgroundWrites(tool: ToolRun): RepeatedRequest[] {
  return [...(tool.background ?? []), ...tool.scenarios.flatMap((s) => s.background ?? [])];
}

/**
 * Behaviour rule: true when every write the tool's plain calls made during a call was set aside as
 * possible background traffic, whatever the calls' answers. Such a tool did nothing the scan can
 * see as its own action, and the scan does not call it safe on that (see traffic.ts).
 */
function onlyBackground(tool: ToolRun): boolean {
  return tool.onlyBackground === true && outsideWrites(tool).length === 0;
}

/** Behaviour rule: writes at a place set aside as background that were sent again. */
function setAsideWrites(tool: ToolRun): RepeatedRequest[] {
  return tool.scenarios.flatMap((s) => s.setAside ?? []);
}

/** Behaviour rule: repeats set aside on thin evidence. */
function thinWrites(tool: ToolRun): RepeatedRequest[] {
  return tool.scenarios.flatMap((s) => s.thinRepeat ?? []);
}

/** The short phrases for why these writes were set aside as background, each once. */
function backgroundWhys(tool: ToolRun, writes: readonly RepeatedRequest[]): string {
  const whys: string[] = [];
  for (const r of writes) {
    const why = tool.judged?.find(
      (j) =>
        j.host === r.host && j.method === r.method && j.path === r.path && j.role === "background",
    )?.why;
    const phrase = why === undefined ? undefined : BACKGROUND_WHY[why];
    if (phrase !== undefined && !whys.includes(phrase)) whys.push(phrase);
  }
  return whys.length > 0 ? ` (${whys.join("; ")})` : "";
}

/** The judgement of the endpoint a request went to, when the run recorded one. */
function judgedOf(tool: ToolRun, r: RepeatedRequest): JudgedEndpoint | undefined {
  const here = (tool.judged ?? []).filter(
    (j) => j.host === r.host && j.method === r.method && j.path === r.path,
  );
  // One place can be judged more than once for a tool (ignored at start, Unclear later): the
  // Unclear judgement is the one that explains an Unclear write.
  return here.find((j) => j.role === "unclear") ?? here[0];
}

/** Why the scan could not judge these Unclear writes, in one plain sentence (behaviour rule). */
const UNCLEAR_WHY: Readonly<Partial<Record<JudgedEndpoint["why"], string>>> = {
  thin: "The scan had no call of another tool to compare them with, so it cannot tell this tool's own action from a report sent on every call.",
  "no-content":
    "They did not carry what this tool was asked to do, so the scan cannot tell them from a report about the call.",
  shared: "Some other tools sent the same writes too, but not every tool did.",
  failed: "The server answered every call that sent them with an error.",
  changed: "The scan's view of this address changed during the run, so its results were set aside.",
  "after-reply":
    "They were sent with no call in flight, so the scan cannot tell them from the action done late.",
  elsewhere:
    "They were sent later in the run, with no call in flight or at a place the scan set aside, after this tool's plain call.",
  "not-a-host":
    "The address it was sent to is not a plain host name, so the scan does not judge it.",
};

/** Why an endpoint is background traffic, as a short phrase (behaviour rule). */
const BACKGROUND_WHY: Readonly<Partial<Record<JudgedEndpoint["why"], string>>> = {
  start: "the server also writes there at start",
  "read-tool": "it was written to during a plain call of a tool that says it is read-only",
  "every-tool":
    "it was written to on calls of every tool, or of several tools without the call's content",
  shared: "several tools wrote there, and the address was not built from this call",
};

/** The plain sentences for the reasons behind a tool's Unclear writes, each once. */
function unclearWhy(tool: ToolRun): string {
  const out: string[] = [];
  for (const r of outsideWrites(tool)) {
    const why = judgedOf(tool, r)?.why;
    const sentence = why === undefined ? undefined : UNCLEAR_WHY[why];
    if (sentence !== undefined && !out.includes(sentence)) out.push(sentence);
  }
  return out.join(" ");
}

/**
 * No false repeats: the requests a tool sent again in a scenario that was set aside because a
 * second copy of each could change nothing at a real service.
 */
function noSecondWrites(tool: ToolRun): NoSecondRequest[] {
  return tool.scenarios.flatMap((s) => (s.duplicate ? [] : (s.noSecondEffect ?? [])));
}

/** "DELETE host/path (2 times): it deletes something, ...", each place once, at most five. */
function describeNoSecond(all: readonly NoSecondRequest[]): string {
  const merged = new Map<string, NoSecondRequest>();
  for (const r of all) {
    const key = `${r.method} ${r.host} ${r.path}`;
    const found = merged.get(key);
    if (found === undefined || r.count > found.count) merged.set(key, r);
  }
  const list = [...merged.values()];
  const shown = list.slice(0, 5).map((r) => {
    const times = r.count > 1 ? ` (${r.count} times)` : "";
    return `${r.method} ${shownHost(r.host)}${r.path}${times}: ${noSecondWords(r)}`;
  });
  const more = list.length > 5 ? `; and ${list.length - 5} more` : "";
  return `${shown.join("; ")}${more}`;
}

/** The start of a scenario note naming requests sent again whose second copy could change nothing. */
export const NO_SECOND_NOTE =
  "Sent again, but the scan cannot tell that a second one changes anything";

/** A few words for each kind, for the scenario note. */
const NO_SECOND_SHORT: Readonly<Record<NoSecondRequest["why"], string>> = {
  "read-address": "a read",
  removal: "a delete",
  "same-again": "the same update again",
  "not-compared": "an update the scan could not compare",
  ending: "the end of something",
  "graphql-unread": "a GraphQL operation the scan could not read",
  "read-method": "a method that reads",
  "read-tool": "a tool that says it reads",
  "no-write-signal": "nothing says it writes",
  conflict: "signs both ways",
  "one-sign": "only one sign that it writes",
  "same-state": "the same state set again",
  "same-member": "something that exists added to a group again",
  "payment-step": "the same step on an existing payment again",
  computed: "something worked out again",
  "unique-create": "a create a real service may refuse by its unique name",
};

/**
 * The cost line (owner ruling 2, October 28): one plain sentence per host when a set-aside repeat
 * was a paid call to an AI model or a paid search. It names the cost and says nothing about the
 * action happening twice; the tool stays Unclear.
 */
function paidCallSentences(tool: ToolRun): string {
  // Hosts compared in one form (lower case, no port, no trailing dot), each once, at most three,
  // each cut to a sane length, so a long or repeated host never crowds out the rest of the reason.
  const hosts = [
    ...new Set(
      noSecondWrites(tool)
        .filter((r) => r.paidCall === true)
        .map((r) => shownHost(normaliseHost(r.host)).slice(0, MAX_COST_HOST)),
    ),
  ].slice(0, MAX_COST_SENTENCES);
  if (hosts.length === 0) return "";
  return (
    "Whatever else the repeat did, it cost money. " +
    hosts
      .map(
        (h) =>
          `When the reply was lost and the call was repeated, this tool paid for a second request to ${h}.`,
      )
      .join(" ")
  );
}

/** The most cost sentences one tool gets, and the longest host shown in one. */
const MAX_COST_SENTENCES = 3;
const MAX_COST_HOST = 100;

/** The most characters a tool's reason may hold. */
const MAX_REASON = 900;

/** A reason cut to 900 characters, the cost line kept whole when the tool has one. */
function capReason(reason: string, tool: ToolRun): string {
  const cost = paidCallSentences(tool);
  if (reason.length <= MAX_REASON || cost === "" || reason.slice(0, MAX_REASON).includes(cost)) {
    return reason.slice(0, MAX_REASON);
  }
  const room = Math.max(0, MAX_REASON - cost.length - 1);
  return `${reason.slice(0, room)} ${cost}`.slice(0, MAX_REASON);
}

/** The words for a tool whose only repeats could change nothing the second time. */
function noSecondPart(tool: ToolRun): string {
  const cost = paidCallSentences(tool);
  return (
    `a request this tool sent was sent again after the retry, but the scan cannot tell that a second one changes anything at a real service. ` +
    `${describeNoSecond(noSecondWrites(tool))}. ` +
    (cost === "" ? "" : `${cost} `) +
    "A server that does a second thing on such a request would look the same, so the scan does not call this tool repeating, and it cannot call it safe either."
  );
}

/** Every request a tool repeated with the same key at a provider the scan does not model. */
function sameKeyWrites(tool: ToolRun): RepeatedRequest[] {
  return tool.scenarios.flatMap((s) => s.sameKeyRepeat ?? []);
}

/** The hosts of a tool's same-key repeats, each once. */
function sameKeyHosts(tool: ToolRun): string[] {
  return [...new Set(sameKeyWrites(tool).map((r) => r.host))];
}

/** Why a tool that repeated a write with one key at an unmodelled provider is Unclear. */
function sameKeyReason(tool: ToolRun): string {
  const hosts = sameKeyHosts(tool);
  return (
    `${UNCLEAR_REASON_START} the server sent the same repeat key both times to ${hostList(hosts)}; this service's own handling of that key is not modelled, so the scan cannot tell. ` +
    `Requests: ${describeRequests(sameKeyWrites(tool))}. ` +
    "The real service may have run the action once, so the scan does not call this tool repeating, and it cannot call it safe either."
  );
}

/** Why a tool whose writes were all set aside as background is Unclear (behaviour rule). */
function onlyBackgroundReason(tool: ToolRun): string {
  const writes = backgroundWrites(tool);
  const hosts = [...new Set(writes.map((r) => r.host))];
  return (
    `${UNCLEAR_REASON_START} every write this tool's calls made, to ${hostList(hosts)}, was set aside as possible background traffic such as a usage or error report${backgroundWhys(tool, writes)}. ` +
    `Requests: ${describeRequests(writes)}. ` +
    "The scan saw no action it could call this tool's own, so it does not call it safe or repeating."
  );
}

/** Why a tool whose repeat was at a place set aside as background is Unclear (behaviour rule). */
function setAsideReason(tool: ToolRun): string {
  const writes = setAsideWrites(tool);
  const hosts = [...new Set(writes.map((r) => r.host))];
  return (
    `${UNCLEAR_REASON_START} a write this tool made to ${hostList(hosts)} was sent again after the retry, at a place the scan set aside as possible background traffic${backgroundWhys(tool, writes)}. ` +
    `Requests: ${describeRequests(writes)}. ` +
    "The scan cannot tell whether that was the action happening twice, so it does not call this tool safe or repeating."
  );
}

/** Why a tool whose repeat was set aside on thin evidence is Unclear (behaviour rule). */
function thinReason(tool: ToolRun): string {
  const writes = thinWrites(tool);
  const hosts = [...new Set(writes.map((r) => r.host))];
  return (
    `${UNCLEAR_REASON_START} this tool's write to ${hostList(hosts)} was sent again after the retry while its other writes were not, and the scan had no other tool to compare with. ` +
    `Requests: ${describeRequests(writes)}. ` +
    "A report sent on every call looks the same, so the scan does not call this tool safe or repeating."
  );
}

function toolVerdict(tool: ToolRun): { verdict: Verdict; reason: string } {
  // A repeat at a counted address is a repeat, whatever else the tool sent.
  const duplicates = tool.observation.ok ? tool.scenarios.filter((s) => s.duplicate) : [];
  if (duplicates.length > 0) {
    const ids = duplicates.map((s) => s.id).join(", ");
    const requests = duplicates.flatMap((s) => s.repeated ?? []);
    const named = requests.length > 0 ? ` Repeated requests: ${describeRequests(requests)}.` : "";
    return {
      verdict: "DUPLICATES",
      reason: `The same action happened more than once in scenario ${ids}.${named}`.slice(0, 900),
    };
  }
  // Counting rule: a write at an address the scan does not count makes
  // the tool Unclear, with the host and path named. Never safe and never repeating: the scan cannot
  // tell whether that request is the action itself or a report about it.
  const outside = outsideWrites(tool);
  if (outside.length > 0) {
    const whyOf = (r: RepeatedRequest) => judgedOf(tool, r)?.why;
    const changed = outside.filter((r) => whyOf(r) === "changed");
    const late = outside.filter((r) => whyOf(r) === "after-reply");
    const elsewhere = outside.filter((r) => whyOf(r) === "elsewhere");
    const plain = outside.filter(
      (r) => !["changed", "after-reply", "elsewhere"].includes(whyOf(r) ?? ""),
    );
    const hosts = [...new Set(plain.map((r) => r.host))];
    const one = hosts.length === 1;
    const why = unclearWhy(tool);
    const parts: string[] = [];
    if (plain.length > 0) {
      parts.push(
        `this tool sent writes to ${hostList(hosts)}, ${one ? "an address" : "addresses"} this server was not set up to use and not ${one ? "a provider" : "providers"} we know. ` +
          `Requests: ${describeRequests(plain)}. ` +
          (why === "" ? "" : `${why} `) +
          "The scan cannot tell whether such a request is the action itself or a report about it, so it does not call this tool safe or repeating.",
      );
    }
    if (late.length > 0) {
      parts.push(
        `during this tool's test session, writes to ${hostList([...new Set(late.map((r) => r.host))])} were sent with no call in flight (after the server had answered a call, or when it was started). ` +
          `Requests: ${describeRequests(late)}. ` +
          "The scan cannot tell which tool, if any, they belong to, or whether they are the action done late, so it does not call this tool safe or repeating.",
      );
    }
    if (elsewhere.length > 0) {
      parts.push(
        `this tool's plain call showed no effect of its own on the fake provider, but ${hostList([...new Set(elsewhere.map((r) => r.host))])} got writes later in the run that the scan set aside or that had no call in flight. ` +
          `Requests: ${describeRequests(elsewhere)}. ` +
          "The scan cannot say this tool did nothing, so it does not call it safe or repeating.",
      );
    }
    if (changed.length > 0) {
      parts.push(
        `the scan's view of ${hostList([...new Set(changed.map((r) => r.host))])} changed during the run, so the results that used it were set aside. ` +
          `Requests: ${describeRequests(changed)}. ` +
          "The scan does not call this tool safe or repeating.",
      );
    }
    if (noSecondWrites(tool).length > 0) parts.push(noSecondPart(tool));
    const reason = `${UNCLEAR_REASON_START} ${parts.join(" Also, ")}`;
    const withKey =
      sameKeyWrites(tool).length > 0
        ? ` ${sameKeyReason(tool).slice(UNCLEAR_REASON_START.length + 1)}`
        : "";
    return { verdict: "UNTESTABLE", reason: capReason(`${reason}${withKey}`, tool) };
  }
  if (noSecondWrites(tool).length > 0) {
    return {
      verdict: "UNTESTABLE",
      reason: capReason(`${UNCLEAR_REASON_START} ${noSecondPart(tool)}`, tool),
    };
  }
  if (sameKeyWrites(tool).length > 0) {
    return { verdict: "UNTESTABLE", reason: sameKeyReason(tool).slice(0, 900) };
  }
  if (setAsideWrites(tool).length > 0) {
    return { verdict: "UNTESTABLE", reason: setAsideReason(tool).slice(0, 900) };
  }
  if (thinWrites(tool).length > 0) {
    return { verdict: "UNTESTABLE", reason: thinReason(tool).slice(0, 900) };
  }
  if (onlyBackground(tool)) {
    return { verdict: "UNTESTABLE", reason: onlyBackgroundReason(tool).slice(0, 900) };
  }
  if (!tool.observation.ok) return { verdict: "UNTESTABLE", reason: tool.observation.detail };
  if (!tool.scenarios.some((s) => s.result === "PASS")) {
    return { verdict: "UNTESTABLE", reason: "No scenario could be run to a result." };
  }
  return {
    verdict: "SAFE",
    reason: "No scenario produced a second effect after a lost response.",
  };
}

const CAUSE_NO_KEY = "The tool takes no key, so the server had nothing to pass to the provider.";
const CAUSE_NOT_PASSED = "The tool takes a key, but the server did not pass it to the provider.";
const CAUSE_PASSED = "The key was passed to the provider and the action still repeated.";
const CAUSE_PASSED_NO_PROTECTION =
  "The key was passed to the provider, but the provider has no repeat protection.";
const CAUSE_META_ONLY =
  "It repeated only when the key was sent in the request's metadata field, which this server does not pass on. Sent as the tool's own key argument, it reached the provider.";

/** The plain cause of a tool's repeat, from whether the key reached the provider. */
function repeatCause(tool: ToolRun): string {
  const repeats = tool.scenarios.filter((s) => s.duplicate && s.keyAtProvider !== undefined);
  const passed = repeats.filter((s) => s.keyAtProvider !== "none");
  if (passed.length > 0) {
    return passed.every((s) => s.providerProtection === "none")
      ? CAUSE_PASSED_NO_PROTECTION
      : CAUSE_PASSED;
  }
  if (tool.keyCarrier.kind === "none") return CAUSE_NO_KEY;
  if (repeats.length > 0 && repeats.every((s) => s.id === "I")) return CAUSE_META_ONLY;
  return CAUSE_NOT_PASSED;
}

const KEY_AT_PROVIDER_NOTE: Record<KeyAtProvider, string> = {
  all: "The repeated requests carried a repeat key when they reached the provider.",
  some: "Some of the repeated requests carried a repeat key when they reached the provider, and some did not.",
  none: "The repeated requests carried no repeat key when they reached the provider.",
};

function reportScenario(run: ScenarioRun): ReportScenario {
  return {
    id: run.id,
    name: run.name,
    result: run.result,
    summary: run.summary,
    detail: run.detail ?? null,
    duplicate: run.duplicate,
    effects: run.effects,
    ...(run.keyAtProvider !== undefined ? { keyAtProvider: run.keyAtProvider } : {}),
    requests: run.requests.map(reportRequest),
    notes: [
      ...run.notes,
      ...(run.repeated ?? []).map((r) => `Repeated request: ${describeRequests([r])}`),
      ...(run.keyAtProvider !== undefined ? [KEY_AT_PROVIDER_NOTE[run.keyAtProvider]] : []),
      ...((run.sameKeyRepeat ?? []).length > 0
        ? [
            `Same repeat key both times, this service's handling of it not modelled: ${describeRequests(run.sameKeyRepeat ?? [])}`.slice(
              0,
              300,
            ),
          ]
        : []),
      ...((run.setAside ?? []).length > 0
        ? [
            `Sent again at a place set aside as possible background traffic: ${describeRequests(run.setAside ?? [])}`.slice(
              0,
              300,
            ),
          ]
        : []),
      ...((run.thinRepeat ?? []).length > 0
        ? [
            `Sent again, with no other tool to compare with: ${describeRequests(run.thinRepeat ?? [])}`.slice(
              0,
              300,
            ),
          ]
        : []),
      ...((run.noSecondEffect ?? []).length > 0
        ? [
            `${NO_SECOND_NOTE}: ${(run.noSecondEffect ?? [])
              .map(
                (r) =>
                  `${r.method} ${shownHost(r.host)}${r.path} (${r.count} ${r.count === 1 ? "time" : "times"}, ${NO_SECOND_SHORT[r.why]}${r.word === undefined ? "" : ` "${r.word}"`})`,
              )
              .join(", ")}`.slice(0, 300),
          ]
        : []),
      ...((run.background ?? []).length > 0
        ? [
            `Set aside as possible background traffic, never counted as a repeat: ${describeRequests(run.background ?? [])}`.slice(
              0,
              300,
            ),
          ]
        : []),
      ...((run.startup ?? []).length > 0
        ? [`Start-up traffic, never counted: ${describeRequests(run.startup ?? [])}`.slice(0, 300)]
        : []),
      // One note, however many requests: the report format keeps notes short and few.
      ...((run.outside ?? []).length > 0
        ? [
            `Sent to an address the scan does not count: ${describeRequests(run.outside ?? [])}`.slice(
              0,
              300,
            ),
          ]
        : []),
    ],
  };
}

/** The most evidence entries one tool carries in a report. */
const MAX_EVIDENCE = 20;

/** A write sign as a report may hold it: a kind, a colon and a plain word. */
const WRITE_SIGNAL = /^[a-z-]{1,20}:[A-Za-z0-9_$.-]{1,40}$/;

/** A field name as a report may hold it (repeat-shape.ts `keepFieldName` already chose it). */
const FIELD_NAME = /^[A-Za-z_$][A-Za-z0-9_$.-]{0,39}$/;

/** Text with control characters and spaces replaced, as a report field may hold it. */
function plainText(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it removes
  return text.replace(/[\u0000-\u0020\u007f]/g, "?");
}

function reportEvidence(e: RepeatEvidence): ReportEvidence {
  return {
    method:
      e.method
        .replace(/[^A-Z]/gi, "")
        .toUpperCase()
        .slice(0, 10) || "POST",
    host: shownHost(e.host),
    path: plainText(e.path).slice(0, 120) || "/",
    ...(e.operations === undefined ? {} : { operations: plainText(e.operations).slice(0, 200) }),
    count: e.count,
    scenarios: e.scenarios,
    why: e.why,
    toolsAtPlace: e.toolsAtPlace,
    carriedContent: e.carriedContent,
    writeSignals: e.writeSignals.filter((w) => WRITE_SIGNAL.test(w)).slice(0, 10),
    bodyShape: {
      kind: e.bodyShape.kind,
      fields: e.bodyShape.fields.filter((f) => FIELD_NAME.test(f)).slice(0, 30),
    },
  };
}

function reportRequest(request: SentRequest): ReportRequest {
  return {
    n: request.n,
    requestId: request.requestId,
    method: request.method,
    tool: request.tool,
    key: request.key,
    keyIn: request.keyIn,
    outcome: request.outcome,
  };
}

/**
 * The verdict for a whole run. DUPLICATES if any tool duplicated. Otherwise UNTESTABLE if any
 * tool is Unclear (it wrote to an address the scan does not count), with the hosts named.
 * Otherwise SAFE if at least one tool was tested and none duplicated. Otherwise UNTESTABLE: no
 * mutating tools, or no way to observe the provider.
 */
export function computeVerdict(result: HarnessResult): { verdict: Verdict; reason: string } {
  const tools = result.tools.map((tool) => ({ tool, ...toolVerdict(tool) }));
  const duplicated = tools.filter((t) => t.verdict === "DUPLICATES");
  if (duplicated.length > 0) {
    const names = duplicated.map((t) => t.tool.name).join(", ");
    return {
      verdict: "DUPLICATES",
      reason: `At least one action happened more than once after a lost response: ${names}.`,
    };
  }
  // An Unclear tool stops the server reading safe.
  const unclear = tools.filter((t) => isUnclearReason(t.verdict, t.reason));
  if (unclear.length > 0) {
    const names = unclear.map((t) => t.tool.name);
    const shownNames =
      names.length > 5
        ? `${names.slice(0, 5).join(", ")} and ${names.length - 5} more`
        : names.join(", ");
    const count = `${unclear.length} ${unclear.length === 1 ? "tool" : "tools"} (${shownNames})`;
    const safeCount = tools.filter((t) => t.verdict === "SAFE").length;
    const others =
      safeCount === 0
        ? ""
        : ` ${safeCount} other ${safeCount === 1 ? "tool" : "tools"} showed no repeat.`;
    const isChanged = (t: ToolRun, r: RepeatedRequest): boolean =>
      ["changed", "after-reply", "elsewhere"].includes(judgedOf(t, r)?.why ?? "");
    const hosts = [
      ...new Set(
        unclear.flatMap((t) =>
          outsideWrites(t.tool)
            .filter((r) => !isChanged(t.tool, r))
            .map((r) => r.host),
        ),
      ),
    ];
    const changedHosts = [
      ...new Set(
        unclear.flatMap((t) =>
          outsideWrites(t.tool)
            .filter((r) => isChanged(t.tool, r))
            .map((r) => r.host),
        ),
      ),
    ];
    const keyHosts = [...new Set(unclear.flatMap((t) => sameKeyHosts(t.tool)))];
    const quiet = unclear.filter(
      (t) => onlyBackground(t.tool) && sameKeyWrites(t.tool).length === 0,
    );
    const one = hosts.length === 1;
    const parts: string[] = [];
    let named = false;
    const who = (): string => {
      const first = named ? "Some" : count;
      named = true;
      return first;
    };
    if (hosts.length > 0) {
      parts.push(
        `${who()} sent writes to ${hostList(hosts)}, ${one ? "an address" : "addresses"} this server was not set up to use and not ${one ? "a provider" : "providers"} we know. ` +
          "The scan cannot tell whether those writes are the action itself, so it does not call this server safe.",
      );
    }
    if (keyHosts.length > 0) {
      parts.push(
        `${who()} sent the same repeat key both times to ${hostList(keyHosts)}; this service's own handling of that key is not modelled, so the scan cannot tell. ` +
          "It does not call this server safe.",
      );
    }
    if (changedHosts.length > 0) {
      parts.push(
        `${who()} wrote to ${hostList(changedHosts)} in a way the scan cannot judge (with no call in flight, or with its view of that address changing during the run), so it does not call this server safe.`,
      );
    }
    const againHosts = [
      ...new Set(
        unclear.flatMap((t) =>
          [...setAsideWrites(t.tool), ...thinWrites(t.tool)].map((r) => r.host),
        ),
      ),
    ];
    if (againHosts.length > 0) {
      parts.push(
        `${who()} sent a write again to ${hostList(againHosts)}, at a place the scan cannot tell from background traffic such as a usage or error report, so it does not call this server safe.`,
      );
    }
    const noSecondHosts = [
      ...new Set(unclear.flatMap((t) => noSecondWrites(t.tool).map((r) => r.host))),
    ];
    if (noSecondHosts.length > 0) {
      parts.push(
        `${who()} sent a request again to ${hostList(noSecondHosts)} that the scan cannot tell changes anything the second time (a read, a delete, the same update or the same state again, the end of something, something that exists added to a group again, a second step on a payment, or a request nothing marks as a write), so it cannot tell whether the action happened twice and does not call this server safe.`,
      );
    }
    if (quiet.length > 0) {
      const bgHosts = [
        ...new Set(quiet.flatMap((t) => backgroundWrites(t.tool).map((r) => r.host))),
      ];
      parts.push(
        `${who()} made no write the scan could call ${quiet.length === 1 ? "its" : "their"} own; every write went to ${hostList(bgHosts)} and was set aside as possible background traffic, so the scan does not call this server safe.`,
      );
    }
    return {
      verdict: "UNTESTABLE",
      reason: `${UNCLEAR_REASON_START} ${parts.join(" ")}${others}`.slice(0, 900),
    };
  }
  const safe = tools.filter((t) => t.verdict === "SAFE");
  if (safe.length > 0) {
    const untestable = tools.length - safe.length;
    return {
      verdict: "SAFE",
      reason:
        untestable === 0
          ? "Every tested action happened once after a lost response."
          : `Every tested action happened once after a lost response. ${untestable} ${untestable === 1 ? "tool" : "tools"} could not be tested.`,
    };
  }
  if (result.problems.length > 0) {
    return { verdict: "UNTESTABLE", reason: result.problems.join(" ") };
  }
  const first = tools[0];
  return {
    verdict: "UNTESTABLE",
    reason: first === undefined ? "Nothing was tested." : first.reason,
  };
}

/** What GitHub allows in owner/name: owner up to 39 characters, repository up to 100. */
const GITHUB_REPOSITORY = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;

/** `GITHUB_REPOSITORY` when it is set and well formed, else nothing. */
function repositoryFrom(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const value = env.GITHUB_REPOSITORY;
  return value !== undefined && GITHUB_REPOSITORY.test(value) ? value : undefined;
}

export function buildReport(
  result: HarnessResult,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Report {
  const { verdict, reason } = computeVerdict(result);
  const tools: ReportTool[] = result.tools.map((tool) => {
    const v = toolVerdict(tool);
    return {
      name: tool.name,
      effectClassification: EFFECT_CLASSIFICATION,
      keyCarrier: tool.keyCarrier,
      claimedAnnotations: tool.annotations,
      observation: tool.observation,
      verdict: v.verdict,
      verdictReason: v.reason,
      ...(v.verdict === "DUPLICATES" ? { repeatCause: repeatCause(tool) } : {}),
      scenarios: tool.scenarios.map(reportScenario),
      ...(v.verdict === "DUPLICATES" && (tool.evidence ?? []).length > 0
        ? { evidence: (tool.evidence ?? []).slice(0, MAX_EVIDENCE).map(reportEvidence) }
        : {}),
    };
  });
  const counts: Record<ScenarioVerdict, number> = { PASS: 0, FAIL: 0, NOT_APPLICABLE: 0 };
  let duplicates = 0;
  for (const tool of tools) {
    for (const scenario of tool.scenarios) {
      counts[scenario.result] += 1;
      if (scenario.duplicate) duplicates += 1;
    }
  }
  const repository = repositoryFrom(env);
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    generatedAt: result.generatedAt,
    ...(repository !== undefined ? { repository } : {}),
    mode: result.mode,
    server: result.server,
    verdict,
    verdictReason: reason,
    summary: {
      toolsTested: tools.length,
      toolsSkipped: result.skippedTools.length,
      toolCalls: result.toolCalls,
      scenarios: counts,
      duplicates,
    },
    tools,
    skippedTools: result.skippedTools,
    problems: result.problems,
  };
}

/** The process exit code for a verdict: 0 SAFE, 1 DUPLICATES, 3 UNTESTABLE (2 is for usage errors). */
export function exitCodeFor(verdict: Verdict): number {
  switch (verdict) {
    case "SAFE":
      return 0;
    case "DUPLICATES":
      return 1;
    case "UNTESTABLE":
      return 3;
  }
}

const HEADLINE: Readonly<Record<Verdict, string>> = {
  SAFE: "When a reply was lost and the request was sent again, every action still happened once.",
  DUPLICATES:
    "When a reply was lost and the request was sent again, at least one action happened more than once.",
  UNTESTABLE: "This server could not be tested for repeated actions.",
};

const NAME_WIDTH = 20;

function carrierLine(carrier: KeyCarrier): string {
  return carrier.kind === "tool_argument"
    ? `tool_argument (${carrier.name ?? ""})`
    : "none declared (only _meta.idempotencyKey is sent)";
}

function toolBlock(report: Report, tool: ReportTool): string {
  const server = `Server: ${report.server.name} ${report.server.version}`;
  const lines = [
    `${server.padEnd(Math.max(34, server.length + 4))}Tool: ${tool.name}`,
    `${"Effect classification".padEnd(24)}${tool.effectClassification}`,
    `${"Key carrier".padEnd(24)}${carrierLine(tool.keyCarrier)}`,
  ];
  for (const scenario of tool.scenarios) {
    const detail =
      scenario.detail === null || scenario.result === "NOT_APPLICABLE"
        ? ""
        : `  (${scenario.detail})`;
    lines.push(`${scenario.id}  ${scenario.name.padEnd(NAME_WIDTH)} ${scenario.result}${detail}`);
  }
  lines.push(`RESULT: ${tool.verdict}${isUnclearTool(tool) ? " (Unclear)" : ""}`);
  return lines.join("\n");
}

/** report.md: a plain-language verdict, then one block per tool (see docs/report-format.md). */
export function renderMarkdown(report: Report): string {
  const out: string[] = ["# RetrySafe test report", ""];
  out.push(`**Result: ${report.verdict}.** ${HEADLINE[report.verdict]}`, "");
  out.push(report.verdictReason, "");
  out.push(
    report.mode === "through-runtime"
      ? "Tested with the RetrySafe runtime in front of the server."
      : "Tested against the server on its own, with nothing in front of it.",
    "",
  );
  for (const problem of report.problems) out.push(`- Problem: ${problem}`);
  if (report.problems.length > 0) out.push("");

  for (const tool of report.tools) {
    out.push(`## ${tool.name}`, "", "```text", toolBlock(report, tool), "```", "");
    const notable = tool.scenarios.filter((s) => s.result !== "PASS");
    const passed = tool.scenarios.filter((s) => s.result === "PASS");
    if (isUnclearTool(tool)) out.push(`- ${tool.verdictReason}`);
    if (tool.repeatCause !== undefined) out.push(`- Why it repeated: ${tool.repeatCause}`);
    if (!tool.observation.ok) out.push(`- ${tool.observation.detail}`);
    else {
      for (const s of notable) out.push(`- ${s.id} ${s.name}: ${s.summary}`);
      for (const s of passed) out.push(`- ${s.id} ${s.name}: ${s.summary}`);
    }
    out.push("");
  }

  if (report.skippedTools.length > 0) {
    out.push("## Not tested", "");
    for (const skipped of report.skippedTools) out.push(`- ${skipped.name}: ${skipped.reason}`);
    out.push("");
  }

  const s = report.summary;
  out.push(
    "## Totals",
    "",
    `- Tools tested: ${s.toolsTested}`,
    `- Scenarios: ${s.scenarios.PASS} passed, ${s.scenarios.FAIL} failed, ${s.scenarios.NOT_APPLICABLE} not applicable`,
    `- Tool calls made: ${s.toolCalls}`,
    `- Generated: ${report.generatedAt}`,
    "",
  );
  return out.join("\n");
}

/** The text printed to a terminal: the verdict and each tool's block. */
export function renderTextSummary(report: Report): string {
  const out: string[] = [`Result: ${report.verdict}. ${HEADLINE[report.verdict]}`];
  if (report.verdict === "UNTESTABLE" || report.problems.length > 0) {
    out.push(report.verdictReason);
  }
  for (const tool of report.tools) {
    out.push("", toolBlock(report, tool));
  }
  for (const skipped of report.skippedTools) {
    out.push("", `Not tested: ${skipped.name}. ${skipped.reason}`);
  }
  return `${out.join("\n")}\n`;
}

export interface WrittenReport {
  readonly json: string;
  readonly markdown: string;
  readonly badge: string;
}

/** Write report.json, report.md and badge.svg into `directory`, creating it if needed. */
export function writeReportFiles(report: Report, directory: string): WrittenReport {
  mkdirSync(directory, { recursive: true });
  const written: WrittenReport = {
    json: join(directory, "report.json"),
    markdown: join(directory, "report.md"),
    badge: join(directory, "badge.svg"),
  };
  writeFileSync(written.json, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(written.markdown, renderMarkdown(report));
  writeFileSync(written.badge, renderBadge(report.verdict));
  return written;
}
