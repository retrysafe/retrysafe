/**
 * The behaviour rule (traffic.ts) applied to a stored report (report.json, or a scan outcome that
 * holds one), for reports written under the counting rule of October 22. Pure; reads nothing.
 *
 * A stored report holds less than a run records: no start-up traffic, no read-only tool's calls,
 * nothing about whether a write carried the call's content or how each call was answered, and the
 * counted requests only of scenarios that repeated. So the result is given twice:
 * - `heldVerdict`: the new rule using only what the report holds. Anything it needs and lacks is
 *   taken the careful way: an address on no list stays Unclear, a counted address stays counted.
 * - `favourableVerdict`: the same, if the missing evidence came out the way that lets the rule
 *   decide: a write seen on only one tool carried that call's content and was answered, and a
 *   write seen on two or more tools carried none.
 * Each tool's result says what the rule needed and the report lacked, in plain words. Where the
 * scenarios never ran for a tool (its only writes went where the old rule did not count), the new
 * verdict needs a new scan, and says so.
 *
 * A report already written under the behaviour rule gets only the checks that are new for it. When
 * the caller says a shipped build of the strict rule wrote it (`shippedRule`, Lane SR), that is the
 * scan-ready check of owner ruling 3 (October 29): a repeat that sets a state, adds an existing
 * thing to a group, or takes a second step on an existing payment reads Unclear.
 */
import {
  addressShape,
  type BodyKind,
  type BodyShape,
  type NoSecondShape,
  noSecondWords,
  readSignals,
  sameAgainShape,
  scanReadyShape,
  type ToolFacts,
  writeSignals,
} from "./repeat-shape.ts";
import { endpointKey, judgeTraffic, type TrafficJudgement, type TrafficWrite } from "./traffic.ts";

export type RescoredVerdict = "SAFE" | "DUPLICATES" | "UNCLEAR" | "UNTESTABLE" | "NEEDS_NEW_SCAN";

export interface RescoredTool {
  readonly name: string;
  /** The tool's stored verdict, "UNCLEAR" for an Unclear one. */
  readonly oldVerdict: string;
  readonly heldVerdict: RescoredVerdict;
  readonly favourableVerdict: RescoredVerdict;
  /** Endpoints the rule would treat as background traffic, held reading first. */
  readonly background: readonly string[];
  /** Plain sentences: what changed and why. */
  readonly notes: readonly string[];
}

export interface RescoredReport {
  readonly oldVerdict: string;
  readonly heldVerdict: RescoredVerdict;
  readonly favourableVerdict: RescoredVerdict;
  readonly tools: readonly RescoredTool[];
  /** What the new rule needs that this report does not hold, in plain words. */
  readonly missing: readonly string[];
  /** True when the report was already written under the behaviour rule. */
  readonly alreadyJudged: boolean;
  /**
   * True when the caller said the report was written by a shipped build of the strict rule (the
   * benchmark's, after Lane C2 and C2b): only the scan-ready check of owner ruling 3 is new for it.
   */
  readonly shippedRule: boolean;
}

/** One request as a report names it: "POST host/path (2 times)". */
export interface NamedRequest {
  readonly method: string;
  readonly host: string;
  readonly path: string;
  readonly count: number;
}

const REQUEST = /^([A-Z]{3,7}) ([^\s/]+)(\/\S*)?(?: \((\d+) times\))?$/;

/** The requests in a list the reporter wrote ("A, B (2 times) and 3 more"); a cut-off one is left out. */
export function parseRequestList(text: string): { requests: NamedRequest[]; cut: boolean } {
  let body = text.trim();
  let cut = false;
  const more = / and \d+ more\.?$/.exec(body);
  if (more !== null) {
    body = body.slice(0, more.index);
    cut = true;
  }
  const requests: NamedRequest[] = [];
  for (const part of body.split(", ")) {
    const m = REQUEST.exec(part.trim().replace(/\.$/, ""));
    if (m === null) {
      if (part.trim() !== "") cut = true;
      continue;
    }
    requests.push({
      method: m[1] ?? "POST",
      host: m[2] ?? "",
      path: m[3] ?? "/",
      count: Number(m[4] ?? "1"),
    });
  }
  return { requests, cut };
}

const REPEATED = "Repeated request: ";
const OUTSIDE = "Sent to an address the scan does not count: ";
const SAME_KEY = "Same repeat key both times";
const BACKGROUND_NOTE = "Background traffic, never counted as a repeat";
/** Notes that mark a report as written under the behaviour rule, by their start. */
const JUDGED_NOTES = [
  BACKGROUND_NOTE,
  "Sent again, but the scan cannot tell that a second one changes anything",
];

interface StoredScenario {
  readonly id: string;
  readonly result: string;
  readonly duplicate: boolean;
  readonly observed: number | null;
  readonly expectedMax: number;
  readonly repeated: NamedRequest[];
  readonly outside: NamedRequest[];
  readonly sameKey: boolean;
  readonly cut: boolean;
}

interface StoredTool {
  readonly name: string;
  readonly verdict: string;
  readonly reason: string;
  readonly ok: boolean;
  readonly writesPerAction: number;
  readonly scenarios: StoredScenario[];
  /** From the reason of an Unclear tool: every uncounted write, calibration included. */
  readonly reasonOutside: NamedRequest[];
  /** The tool's claimed annotations, as stored. */
  readonly annotations: NonNullable<ToolFacts["annotations"]> | null;
  /** The evidence of each repeat that counted, as a report written by the behaviour rule keeps it. */
  readonly evidence: readonly StoredEvidence[];
}

/** One stored repeat finding's evidence: where it went, its signs, its body's field names. */
interface StoredEvidence {
  readonly method: string;
  readonly host: string;
  readonly path: string;
  readonly operations?: string;
  readonly writeSignals: readonly string[];
  readonly bodyShape: BodyShape | undefined;
}

const BODY_KINDS: readonly BodyKind[] = ["json", "form", "graphql", "empty", "other", "unknown"];

function readEvidence(value: unknown): StoredEvidence | undefined {
  if (!isRecord(value) || typeof value.path !== "string") return undefined;
  const shape = isRecord(value.bodyShape) ? value.bodyShape : undefined;
  const kind = BODY_KINDS.find((k) => k === shape?.kind);
  const fields = shape !== undefined && Array.isArray(shape.fields) ? shape.fields.map(str) : [];
  return {
    method: str(value.method) || "POST",
    host: str(value.host),
    path: value.path,
    ...(typeof value.operations === "string" ? { operations: value.operations } : {}),
    writeSignals: (Array.isArray(value.writeSignals) ? value.writeSignals : []).map(str),
    bodyShape: kind === undefined ? undefined : { kind, fields },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The report inside a stored file: report.json itself, or a scan outcome's `report`. */
function reportOf(value: unknown): Record<string, unknown> | undefined {
  if (isRecord(value) && Array.isArray(value.tools)) return value;
  if (isRecord(value) && isRecord(value.report)) return reportOf(value.report);
  if (isRecord(value) && isRecord(value.outcome)) return reportOf(value.outcome);
  return undefined;
}

function readTool(value: unknown): StoredTool | undefined {
  if (!isRecord(value) || typeof value.name !== "string") return undefined;
  const observation = isRecord(value.observation) ? value.observation : {};
  const reason = str(value.verdictReason);
  const scenarios: StoredScenario[] = [];
  for (const s of Array.isArray(value.scenarios) ? value.scenarios : []) {
    if (!isRecord(s)) continue;
    const notes = (Array.isArray(s.notes) ? s.notes : []).map(str);
    const repeated: NamedRequest[] = [];
    const outside: NamedRequest[] = [];
    let cut = false;
    for (const note of notes) {
      if (note.startsWith(REPEATED)) {
        const parsed = parseRequestList(note.slice(REPEATED.length));
        repeated.push(...parsed.requests);
        cut ||= parsed.cut;
      } else if (note.startsWith(OUTSIDE)) {
        const parsed = parseRequestList(note.slice(OUTSIDE.length));
        outside.push(...parsed.requests);
        cut ||= parsed.cut || note.length >= 300;
      }
    }
    const effects = isRecord(s.effects) ? s.effects : {};
    scenarios.push({
      id: str(s.id),
      result: str(s.result),
      duplicate: s.duplicate === true,
      observed: typeof effects.observed === "number" ? effects.observed : null,
      expectedMax: typeof effects.expectedMax === "number" ? effects.expectedMax : 0,
      repeated,
      outside,
      sameKey: notes.some((n) => n.startsWith(SAME_KEY)),
      cut,
    });
  }
  const requests = /Requests: (.*?)\. (?:The scan|The real service|this service|$)/.exec(reason);
  return {
    name: value.name,
    annotations: isRecord(value.claimedAnnotations)
      ? (value.claimedAnnotations as NonNullable<ToolFacts["annotations"]>)
      : null,
    verdict: str(value.verdict),
    reason,
    ok: observation.ok === true,
    writesPerAction:
      typeof observation.writesPerAction === "number"
        ? Math.max(1, observation.writesPerAction)
        : 1,
    scenarios,
    reasonOutside:
      reason.startsWith("Unclear:") && requests !== null
        ? parseRequestList(requests[1] ?? "").requests
        : [],
    evidence: (Array.isArray(value.evidence) ? value.evidence : []).flatMap((e) => {
      const read = readEvidence(e);
      return read === undefined ? [] : [read];
    }),
  };
}

const keyOf = (r: NamedRequest): string => endpointKey(r);

/** The evidence a stored report holds, filled in the careful or the favourable way. */
function evidenceFrom(
  tools: readonly StoredTool[],
  favourable: boolean,
  isListed: (host: string) => boolean,
): TrafficJudgement {
  const seenOn = new Map<string, Set<string>>();
  const counted = new Map<string, boolean>();
  const note = (tool: string, r: NamedRequest, isCounted: boolean): void => {
    const key = keyOf(r);
    const set = seenOn.get(key) ?? new Set<string>();
    set.add(tool);
    seenOn.set(key, set);
    counted.set(key, (counted.get(key) ?? false) || isCounted);
  };
  for (const t of tools) {
    for (const s of t.scenarios) {
      for (const r of s.repeated) note(t.name, r, true);
      for (const r of s.outside) note(t.name, r, false);
    }
    for (const r of t.reasonOutside) note(t.name, r, false);
  }
  const writes: TrafficWrite[] = [];
  for (const [endpoint, on] of seenOn) {
    const [method = "POST", rest = ""] = endpoint.split(" ");
    const slash = rest.indexOf("/");
    const host = slash === -1 ? rest : rest.slice(0, slash);
    for (const tool of on) {
      const shared = on.size >= 2;
      writes.push({
        endpoint,
        method,
        host,
        path: slash === -1 ? "/" : rest.slice(slash),
        countedHost: counted.get(endpoint) === true,
        listedHost: isListed(host),
        during: {
          tool,
          kind: "write",
          // Careful: unknown. Favourable: a write seen on one tool only carried its call's content
          // and was answered. A write seen on several tools stays unknown in both readings, so a
          // place several tools share is never counted on a guess, and never made safe either.
          content: favourable && !shared ? true : null,
          addressContent: null,
          answer: favourable ? "ok" : null,
        },
      });
    }
  }
  return judgeTraffic({
    calledTools: tools.map((t) => ({ name: t.name, kind: "write" as const })),
    writes,
  });
}

function oldToolVerdict(t: StoredTool): string {
  return t.verdict === "UNTESTABLE" && t.reason.startsWith("Unclear:") ? "UNCLEAR" : t.verdict;
}

/**
 * The live rule's tool verdict, from what a stored report holds (see runner.ts and reporter.ts):
 * a repeat at the tool's own places is DUPLICATES; a repeat at a place set aside as background,
 * a thin-evidence repeat, a write at an Unclear place, or a tool whose writes were all set aside
 * is Unclear; otherwise as before. A place may take one write per action without having repeated.
 */
function rescoreTool(
  t: StoredTool,
  judgement: TrafficJudgement,
): { verdict: RescoredVerdict; background: string[]; notes: string[] } {
  const notes: string[] = [];
  const role = (r: NamedRequest) => judgement.roleFor(t.name, keyOf(r));
  const allRequests = [
    ...t.scenarios.flatMap((s) => [...s.repeated, ...s.outside]),
    ...t.reasonOutside,
  ];
  const ofRole = (wanted: string, list: readonly NamedRequest[] = allRequests) => [
    ...new Set(list.filter((r) => role(r).role === wanted).map(keyOf)),
  ];
  const background = ofRole("background");
  const unclear = ofRole("unclear");
  const ownUnlisted = ofRole("action", [
    ...t.scenarios.flatMap((s) => s.outside),
    ...t.reasonOutside,
  ]);
  if (background.length > 0) {
    notes.push(`Set aside as possible background traffic: ${background.join(", ")}.`);
  }
  if (!t.ok) {
    if (unclear.length > 0) {
      notes.push(`Still Unclear: ${unclear.join(", ")}.`);
      return { verdict: "UNCLEAR", background, notes };
    }
    if (ownUnlisted.length > 0) {
      notes.push(
        `Its scenarios never ran, because its writes went where the old rule did not count. The new rule would count ${ownUnlisted.join(", ")} as its own, so it needs a new scan.`,
      );
      return { verdict: "NEEDS_NEW_SCAN", background, notes };
    }
    if (background.length > 0) {
      notes.push("Every write it made was set aside, so it reads Unclear.");
      return { verdict: "UNCLEAR", background, notes };
    }
    return { verdict: "UNTESTABLE", background, notes };
  }
  // Writes per action, less one for each place set aside, plus one for each address on no list now
  // counted as its own: an estimate, since the report keeps no count per call.
  const wpa = Math.max(1, t.writesPerAction - background.length + ownUnlisted.length);
  const repeatedIn: string[] = [];
  const asideIn: string[] = [];
  const thinIn: string[] = [];
  const thin = judgement.thinFor(t.name);
  // A scenario that repeated only because of background traffic now passes, unless set aside.
  let passed = t.scenarios.some((s) => s.result === "PASS");
  for (const s of t.scenarios) {
    if (s.result === "NOT_APPLICABLE" && !s.duplicate) continue;
    const allowed = Math.max(1, s.expectedMax);
    const writes = [...s.repeated, ...s.outside];
    const at = (wanted: string) => writes.filter((r) => role(r).role === wanted);
    const added = s.outside
      .filter((r) => role(r).role === "action")
      .reduce((n, r) => n + r.count, 0);
    let actions: number;
    if (s.duplicate) {
      // Every counted request of a repeating scenario is listed: count the tool's own places.
      actions = Math.ceil(at("action").reduce((n, r) => n + r.count, 0) / wpa);
    } else if (added === 0) {
      // The old rule found no repeat at a counted place, and the new one counts no more there.
      actions = 0;
    } else {
      // The counted writes are not listed: take the actions the old rule saw, at the new size.
      const old = (s.observed ?? 0) * Math.max(1, wpa - ownUnlisted.length);
      actions = Math.ceil((old + added) / wpa);
    }
    const dup = actions > allowed && !s.sameKey;
    const calm = writes.some((r) => r.count <= allowed);
    if (dup && thin && calm) {
      thinIn.push(s.id);
      continue;
    }
    if (dup) {
      repeatedIn.push(s.id);
      continue;
    }
    if (at("background").some((r) => r.count > allowed)) {
      asideIn.push(s.id);
      continue;
    }
    if (s.duplicate) passed = true;
  }
  if (repeatedIn.length > 0) {
    if (t.verdict !== "DUPLICATES" || background.length > 0 || ownUnlisted.length > 0) {
      notes.push(
        `Repeats in scenario ${repeatedIn.join(", ")} (estimated from the stored counts).`,
      );
    }
    return { verdict: "DUPLICATES", background, notes };
  }
  if (thinIn.length > 0) {
    notes.push(
      `In scenario ${thinIn.join(", ")} one write repeated and another did not, with no other tool to compare with, so it reads Unclear.`,
    );
    return { verdict: "UNCLEAR", background, notes };
  }
  if (asideIn.length > 0) {
    notes.push(
      `In scenario ${asideIn.join(", ")} a write set aside as possible background traffic was sent again, so it reads Unclear.`,
    );
    return { verdict: "UNCLEAR", background, notes };
  }
  if (unclear.length > 0) {
    notes.push(`Still Unclear: ${unclear.join(", ")}.`);
    return { verdict: "UNCLEAR", background, notes };
  }
  if (t.scenarios.some((s) => s.sameKey)) return { verdict: "UNCLEAR", background, notes };
  if (!passed) return { verdict: "UNTESTABLE", background, notes };
  return { verdict: "SAFE", background, notes };
}

/**
 * The no-false-repeat check (repeat-shape.ts) of one stored request, from what a stored report
 * holds: its method and path, and the tool's name and labels. A DELETE reads Unclear. Everything
 * else that the live check could set aside needs a new scan, because a stored report cannot show
 * what the live check needs: whether a read or ending word in the address was a value the scan put
 * there (the review of October 27, finding 5), the bodies of a PUT or PATCH, a GraphQL operation,
 * a JSON-RPC method, or the tool's description. A repeat counts only with a write sign the stored
 * report shows (the tool's name, or its labels) and no read sign in its name; any other repeat
 * needs a new scan. The address's own words are not taken as a write sign here, since they too
 * may be the scan's values.
 */
function storedJudgement(
  t: StoredTool,
  r: NamedRequest,
): { kind: "repeat" | "unclear" | "needs-scan"; why: string } {
  const write = { method: r.method.toUpperCase(), path: r.path };
  const shape = addressShape(write);
  if (shape?.why === "removal") return { kind: "unclear", why: noSecondWords(shape) };
  if (shape !== undefined) {
    return {
      kind: "needs-scan",
      why: `${noSecondWords(shape)}; the stored report cannot show whether the scan itself put that word into the address`,
    };
  }
  if (sameAgainShape(write, [undefined, undefined]) !== undefined) {
    return { kind: "needs-scan", why: "the stored report does not hold the request bodies" };
  }
  // A write sign in the stored name or labels is not enough (the re-check of October 27, Must fix
  // 2): the live rule also reads the description and the body, either of which can carry a read
  // sign that turns the repeat Unclear. A stored report holds neither, so it cannot confirm a repeat.
  const tool: ToolFacts = { name: t.name, annotations: t.annotations };
  const signs = writeSignals(tool, { method: write.method, path: "/" }, undefined);
  if (signs.length > 0 && readSignals(tool).length === 0) {
    return {
      kind: "needs-scan",
      why: `the tool's name or labels say it writes (${signs.join(", ")}), but its description and request body are not stored, and either could say it reads`,
    };
  }
  return {
    kind: "needs-scan",
    why: "the stored report shows no sign that it changes anything (the tool's name and labels say nothing, and its description and request body are not stored)",
  };
}

/**
 * The no-false-repeat check on a tool the re-scored rule reads DUPLICATES: a scenario counts as a
 * repeat only when one of the requests that repeated in it (more times than it expected actions;
 * every request it lists when none did) is a repeat by `storedJudgement`. Otherwise the tool needs
 * a new scan to tell, or reads Unclear when its only repeats are deletes.
 */
function shapeCheck(
  t: StoredTool,
  verdict: RescoredVerdict | string,
): { verdict: RescoredVerdict; notes: string[] } {
  const as = verdict as RescoredVerdict;
  if (verdict !== "DUPLICATES") return { verdict: as, notes: [] };
  let repeat = false;
  let needsScan = false;
  let unclear = false;
  const notes: string[] = [];
  for (const s of t.scenarios) {
    if (!s.duplicate) continue;
    const candidates = s.repeated;
    if (candidates.length === 0 || s.cut) {
      repeat = true;
      continue;
    }
    const allowed = Math.max(1, s.expectedMax);
    const over = candidates.filter((r) => r.count > allowed);
    const places = over.length > 0 ? over : candidates;
    const judged = places.map((r) => ({ r, j: storedJudgement(t, r) }));
    if (judged.some(({ j }) => j.kind === "repeat")) {
      repeat = true;
      continue;
    }
    for (const { r, j } of judged) {
      const named = `${r.method} ${r.host}${r.path}`;
      const note =
        j.kind === "needs-scan"
          ? `${named} needs a new scan to tell whether a second one changes anything: ${j.why}.`
          : `${named} was sent again, but ${j.why}.`;
      if (!notes.includes(note)) notes.push(note);
    }
    if (judged.some(({ j }) => j.kind === "needs-scan")) needsScan = true;
    else unclear = true;
  }
  if (repeat) return { verdict: "DUPLICATES", notes: [] };
  if (needsScan) {
    return {
      verdict: "NEEDS_NEW_SCAN",
      notes: [
        ...notes,
        "The stored report cannot show that its repeats change anything, so it needs a new scan to tell whether it repeats.",
      ],
    };
  }
  if (unclear) {
    return {
      verdict: "UNCLEAR",
      notes: [...notes, "Its only repeats are deletes, so it reads Unclear, not DUPLICATES."],
    };
  }
  return { verdict: as, notes: [] };
}

/**
 * The scan-ready check (owner ruling 3, October 29) on a stored DUPLICATES tool of a report a
 * shipped build of the strict rule wrote: each stored repeat finding is judged by `sameStateShape`
 * from what its evidence keeps (the method, the path, the GraphQL operation, the body's field names,
 * the tool's name and labels, and the description's first word as its stored sign). When every
 * finding of the tool is a state set again, an existing thing added to a group again, or a second
 * step on an existing payment, the tool reads Unclear, naming each. One finding outside the class
 * keeps it DUPLICATES. The stored write signs are trusted here: that build's rule is the live one.
 *
 * Since the first review of Lane SR the check also holds what that review added to the live rule:
 * the class's other two kinds (`scanReadyShape`: a plan worked out, a create a real service keeps
 * unique by name); an update sent as a POST to an address ending in update or upsert, whose bodies
 * a stored report does not keep, so it reads "could not compare" as the live rule does without
 * them; and the new read words analyze, analyse and analysis at the end of the address.
 */
const NEW_READ_WORDS: readonly string[] = ["analyze", "analyse", "analysis"];

function scanReadyCheck(t: StoredTool): { verdict: RescoredVerdict; notes: string[] } {
  const old = oldToolVerdict(t) as RescoredVerdict;
  if (old !== "DUPLICATES" || t.evidence.length === 0) return { verdict: old, notes: [] };
  const judged = t.evidence.map((e) => {
    const sign = e.writeSignals.find((s) => s.startsWith("description:"));
    const write = { method: e.method, path: e.path, fields: e.operations };
    const read = addressShape(write);
    const shape: NoSecondShape | undefined =
      scanReadyShape({
        tool: { name: t.name, annotations: t.annotations },
        write,
        bodyShape: e.bodyShape,
        descriptionVerb: sign?.slice(sign.indexOf(":") + 1),
      }) ??
      (e.method.toUpperCase() === "POST" && e.operations === undefined
        ? sameAgainShape(write, [undefined, undefined])
        : undefined) ??
      (read?.why === "read-address" && NEW_READ_WORDS.includes(read.word ?? "") ? read : undefined);
    return { e, shape };
  });
  if (judged.some(({ shape }) => shape === undefined)) return { verdict: old, notes: [] };
  const notes = judged.map(({ e, shape }) => {
    const operations = e.operations === undefined ? "" : ` [${e.operations}]`;
    return `${e.method} ${e.host}${e.path}${operations} was sent again, but ${shape === undefined ? "" : noSecondWords(shape)}.`;
  });
  notes.push(
    "Each of its repeats may change nothing the second time, so it reads Unclear, not DUPLICATES.",
  );
  return { verdict: "UNCLEAR", notes };
}

function serverVerdict(verdicts: readonly RescoredVerdict[]): RescoredVerdict {
  if (verdicts.includes("DUPLICATES")) return "DUPLICATES";
  if (verdicts.includes("UNCLEAR")) return "UNCLEAR";
  if (verdicts.includes("NEEDS_NEW_SCAN")) return "NEEDS_NEW_SCAN";
  if (verdicts.includes("SAFE")) return "SAFE";
  return "UNTESTABLE";
}

/** The stored server verdict, "UNCLEAR" when an Unclear tool made it untestable. */
function oldServerVerdict(report: Record<string, unknown>): string {
  const verdict = str(report.verdict);
  return verdict === "UNTESTABLE" && str(report.verdictReason).startsWith("Unclear:")
    ? "UNCLEAR"
    : verdict;
}

/** Applies the behaviour rule to a stored report. Returns undefined when `value` holds no report. */
export function rescoreReport(
  value: unknown,
  options: {
    /** True for a known provider API host. Default: none is, which is the careful reading. */
    readonly isListed?: (host: string) => boolean;
    /**
     * True when the caller knows the report was written by a shipped build of the strict rule (the
     * benchmark of October 26 to 28 ran on main after Lane C2 and C2b). Such a report's DUPLICATES
     * findings passed the live no-false-repeat check with the description and the bodies in hand,
     * so only the scan-ready check (owner ruling 3, October 29) is applied, and a tool outside its
     * class keeps its verdict. Without it, a report written under the behaviour rule is taken to
     * come from a development build, whose stored signs are not trusted (NOFALSE-R8).
     */
    readonly shippedRule?: boolean;
  } = {},
): RescoredReport | undefined {
  const isListed = options.isListed ?? (() => false);
  const report = reportOf(value);
  if (report === undefined) return undefined;
  const tools = (report.tools as unknown[]).flatMap((t) => {
    const read = readTool(t);
    return read === undefined ? [] : [read];
  });
  const shippedRule = options.shippedRule === true;
  // A report the caller says a shipped build wrote was written under the behaviour rule, even when
  // nothing in it shows that (a server with no repeat and no set-aside write, such as Mailtrap's).
  const alreadyJudged =
    shippedRule ||
    (report.tools as unknown[]).some(
      (t) =>
        isRecord(t) &&
        (Array.isArray(t.evidence) ||
          (Array.isArray(t.scenarios) &&
            t.scenarios.some(
              (s) =>
                isRecord(s) &&
                Array.isArray(s.notes) &&
                s.notes.some((n) => JUDGED_NOTES.some((start) => str(n).startsWith(start))),
            ))),
    );
  const held = evidenceFrom(tools, false, isListed);
  const fav = evidenceFrom(tools, true, isListed);
  const rescored: RescoredTool[] = tools.map((t) => {
    if (alreadyJudged) {
      // Written under the behaviour rule: only the no-false-repeat check is new for it. Stored
      // write signs are not trusted (the third check of October 27): they come from this lane's
      // development builds, whose sign rules changed, so the check judges from what it can see.
      // A report the caller says a shipped build wrote gets only the scan-ready check (Lane SR).
      const s = shippedRule ? scanReadyCheck(t) : shapeCheck(t, oldToolVerdict(t));
      return {
        name: t.name,
        oldVerdict: oldToolVerdict(t),
        heldVerdict: s.verdict,
        favourableVerdict: s.verdict,
        background: [],
        notes: s.notes,
      };
    }
    const h0 = rescoreTool(t, held);
    const f0 = rescoreTool(t, fav);
    const hs = shapeCheck(t, h0.verdict);
    const fs = shapeCheck(t, f0.verdict);
    const notes = [...h0.notes, ...hs.notes];
    for (const n of [...f0.notes, ...fs.notes]) {
      if (!notes.includes(n)) notes.push(`If the missing evidence favours it: ${n}`);
    }
    return {
      name: t.name,
      oldVerdict: oldToolVerdict(t),
      heldVerdict: hs.verdict,
      favourableVerdict: fs.verdict,
      background: [...new Set([...h0.background, ...f0.background])],
      notes,
    };
  });
  const missing = [
    "No start-up traffic was recorded, so nothing sent at start can be told apart.",
    "Whether each write carried what the call was asked to do was not recorded.",
    "How the server answered each call that wrote somewhere was not recorded.",
  ];
  const skipped = Array.isArray(report.skippedTools) ? report.skippedTools : [];
  if (skipped.some((s) => isRecord(s) && /read-only/.test(str(s.reason)))) {
    missing.push(
      "The tools that say they are read-only were never called, so there are no plain read calls to compare against.",
    );
  }
  if (
    tools.some(
      (t) => t.ok && t.scenarios.some((s) => !s.duplicate && s.result !== "NOT_APPLICABLE"),
    )
  ) {
    missing.push(
      "Counted requests are listed only for scenarios that repeated, so writes shared by every tool are seen only where they repeated.",
    );
  }
  if (tools.some((t) => t.scenarios.some((s) => s.cut))) {
    missing.push("Some lists of requests were cut short in the stored notes.");
  }
  const never = tools.filter((t) => !t.ok && t.reasonOutside.length > 0).map((t) => t.name);
  if (never.length > 0) {
    missing.push(
      `The scenarios never ran for ${never.join(", ")}: their only writes went where the old rule did not count.`,
    );
  }
  if (alreadyJudged && shippedRule) {
    // Only a tool the scan-ready check moved can move the server: with none moved, the stored
    // verdict stands as the shipped rule gave it (a server's verdict also weighs things a stored
    // tool list does not show, such as problems found and skipped tools).
    const moved = rescored.some((t) => t.heldVerdict !== t.oldVerdict);
    const verdict = moved
      ? serverVerdict(rescored.map((t) => t.heldVerdict))
      : (oldServerVerdict(report) as RescoredVerdict);
    return {
      oldVerdict: oldServerVerdict(report),
      heldVerdict: verdict,
      favourableVerdict: verdict,
      tools: rescored,
      missing: [],
      alreadyJudged,
      shippedRule,
    };
  }
  return {
    oldVerdict: oldServerVerdict(report),
    heldVerdict: serverVerdict(rescored.map((t) => t.heldVerdict)),
    favourableVerdict: serverVerdict(rescored.map((t) => t.favourableVerdict)),
    tools: rescored,
    missing: alreadyJudged ? [] : missing,
    alreadyJudged,
    shippedRule: false,
  };
}
