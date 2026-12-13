/**
 * Ingest for report.json, validated by hand (no schema library: the Worker must not generate
 * code at runtime, and a small explicit validator keeps the privacy boundary readable).
 *
 * What the store accepts is exactly what `retrysafe test` writes: format version 1,
 * docs/report.schema.json, produced by packages/tester/src/reporter.ts. The store does not keep a
 * second, private format. Unknown fields are refused at every level, so a report that carries
 * anything the reporter does not write (for example `args`) is refused with a 422.
 *
 * The store keeps a smaller record than it receives (see StoredReport). It drops the per-request
 * trace, the notes, the skipped-tool list and the program name: none of them is needed for a
 * public page or a badge, and each is one less place for something private to travel.
 * The one optional field the reporter does not write today is `harnessVersion`; if a report
 * carries it, the store keeps it. The optional `repository` (owner/name) is written by the
 * reporter when it runs in GitHub Actions; the store checks it against the signed identity token.
 */

export const SCENARIO_IDS = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"] as const;
export type ScenarioId = (typeof SCENARIO_IDS)[number];

export const SCENARIO_RESULTS = ["PASS", "FAIL", "NOT_APPLICABLE"] as const;
export type ScenarioResult = (typeof SCENARIO_RESULTS)[number];

export const VERDICTS = ["SAFE", "DUPLICATES", "UNTESTABLE"] as const;
export type Verdict = (typeof VERDICTS)[number];

export const MODES = ["direct", "through-runtime"] as const;
export type Mode = (typeof MODES)[number];

export const MAX_REPORT_BYTES = 256 * 1024;
const MAX_TOOLS = 100;
const MAX_SKIPPED = 2000;
const MAX_REQUESTS = 50;
const MAX_NOTES = 20;
const MAX_PROBLEMS = 20;
const MAX_DEPTH = 10;

/** What the store keeps for one scenario of one tool. */
export interface ScenarioRecord {
  id: ScenarioId;
  result: ScenarioResult;
  /** The reporter's one-sentence summary of what happened. */
  note?: string;
  /** More effects appeared than expected. */
  duplicate?: boolean;
}

/** What the store keeps for one tool. */
export interface ToolRecord {
  name: string;
  effect_class?: string;
  /** "tool_argument" or "none". */
  key_carrier?: string;
  /** The argument name that carries the key, when there is one. */
  key_name?: string;
  verdict?: Verdict;
  verdict_reason?: string;
  /** The plain cause of a repeat, one sentence from the harness, on a tool that repeated. */
  repeat_cause?: string;
  scenarios: ScenarioRecord[];
}

/** What the store keeps for one report. Not the same thing as the report the reporter writes. */
export interface StoredReport {
  /** The store's record version. Reports from `retrysafe test` are format version 1. */
  schema_version: 1;
  server: { slug: string; name: string; version: string; protocol_version?: string };
  harness?: { version: string };
  /**
   * The GitHub repository (owner/name) the reporter says this report is about. Written by the
   * reporter when it runs in GitHub Actions. It is a claim until a verified token backs it.
   */
  repository?: string;
  mode: Mode;
  result: Verdict;
  verdict_reason: string;
  generated_at: string;
  summary: {
    tools_tested: number;
    tools_skipped: number;
    tool_calls: number;
    scenarios: { PASS: number; FAIL: number; NOT_APPLICABLE: number };
    duplicates: number;
  };
  problems: string[];
  tools: ToolRecord[];
}

export interface Issue {
  path: string;
  message: string;
}

export type Validation = { ok: true; report: StoredReport } | { ok: false; issues: Issue[] };

const SLUG = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const KEY_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
/** owner/name on GitHub: owner up to 39 characters, repository up to 100. */
export const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;
const EFFECT_CLASS = /^[A-Za-z0-9_ /-]{1,60}$/;

export const SLUG_PATTERN = SLUG;

/**
 * The public page address for a server, taken from the name the server announces.
 * Returns null when no usable address can be made from it.
 */
export function slugFromName(name: string): string | null {
  let slug = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[^a-z0-9]+/, "");
  slug = slug.slice(0, 64).replace(/[^a-z0-9]+$/, "");
  if (slug === "" || slug === "unknown" || !SLUG.test(slug)) return null;
  return slug;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function at(path: string, key: string): string {
  return path === "$" ? key : `${path}.${key}`;
}

class Collector {
  readonly issues: Issue[] = [];
  add(path: string, message: string): void {
    if (this.issues.length < 25) this.issues.push({ path, message });
  }
}

type Rec = Record<string, unknown>;

function record(value: unknown, path: string, c: Collector): Rec | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Rec;
  c.add(path, "must be an object");
  return null;
}

function noUnknownKeys(rec: Rec, allowed: readonly string[], path: string, c: Collector): void {
  for (const key of Object.keys(rec)) {
    if (!allowed.includes(key)) c.add(at(path, key.slice(0, 40)), "unknown field");
  }
}

interface StringRules {
  max: number;
  min?: number;
  pattern?: RegExp;
  freeText?: boolean;
}

function checkString(
  value: unknown,
  where: string,
  c: Collector,
  rules: StringRules,
): string | undefined {
  if (typeof value !== "string") {
    c.add(where, "must be a string");
    return undefined;
  }
  if (value.length < (rules.min ?? 1)) {
    c.add(where, "is too short");
    return undefined;
  }
  if (value.length > rules.max) {
    c.add(where, `is too long (max ${rules.max} characters)`);
    return undefined;
  }
  if (hasControlChars(value)) {
    c.add(where, "must not contain control characters or line breaks");
    return undefined;
  }
  if (rules.pattern && !rules.pattern.test(value)) {
    c.add(where, "has an unexpected format");
    return undefined;
  }
  if (rules.freeText && value.trim() !== value) {
    c.add(where, "must not start or end with spaces");
    return undefined;
  }
  return value;
}

function readString(
  rec: Rec,
  key: string,
  path: string,
  c: Collector,
  rules: StringRules,
  required: boolean,
): string | undefined {
  const where = at(path, key);
  const value = rec[key];
  if (value === undefined) {
    if (required) c.add(where, "is required");
    return undefined;
  }
  return checkString(value, where, c, rules);
}

/** A string that may also be null. Returns undefined for null or a bad value. */
function readNullableString(
  rec: Rec,
  key: string,
  path: string,
  c: Collector,
  rules: StringRules,
): string | undefined {
  const where = at(path, key);
  const value = rec[key];
  if (value === undefined) {
    c.add(where, "is required");
    return undefined;
  }
  if (value === null) return undefined;
  return checkString(value, where, c, rules);
}

function readInt(
  rec: Rec,
  key: string,
  path: string,
  c: Collector,
  max: number,
  nullable = false,
): number | null | undefined {
  const where = at(path, key);
  const value = rec[key];
  if (value === undefined) {
    c.add(where, "is required");
    return undefined;
  }
  if (value === null && nullable) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    c.add(where, `must be a whole number from 0 to ${max}`);
    return undefined;
  }
  return value;
}

function readBool(rec: Rec, key: string, path: string, c: Collector): boolean | undefined {
  const value = rec[key];
  if (value === undefined) {
    c.add(at(path, key), "is required");
    return undefined;
  }
  if (typeof value !== "boolean") {
    c.add(at(path, key), "must be true or false");
    return undefined;
  }
  return value;
}

function oneOf<T extends string>(
  rec: Rec,
  key: string,
  path: string,
  c: Collector,
  allowed: readonly T[],
): T | undefined {
  const value = rec[key];
  if (value === undefined) {
    c.add(at(path, key), "is required");
    return undefined;
  }
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) {
    return value as T;
  }
  c.add(at(path, key), `must be one of ${allowed.join(", ")}`);
  return undefined;
}

function list(
  rec: Rec,
  key: string,
  path: string,
  c: Collector,
  max: number,
): { items: unknown[]; where: string } | null {
  const where = at(path, key);
  const value = rec[key];
  if (!Array.isArray(value)) {
    c.add(where, value === undefined ? "is required" : "must be a list");
    return null;
  }
  if (value.length > max) {
    c.add(where, `has too many entries (max ${max})`);
    return null;
  }
  return { items: value, where };
}

const FREE_TEXT_SHORT: StringRules = { max: 300, freeText: true };
const FREE_TEXT_LONG: StringRules = { max: 1000, freeText: true };

/** Checks the shape of one request in a scenario's trace. The trace itself is not kept. */
function checkRequest(raw: unknown, path: string, c: Collector): void {
  const rec = record(raw, path, c);
  if (!rec) return;
  noUnknownKeys(rec, ["n", "requestId", "method", "tool", "key", "keyIn", "outcome"], path, c);
  readInt(rec, "n", path, c, 1_000_000);
  const requestId = rec.requestId;
  if (typeof requestId !== "number" || !Number.isInteger(requestId)) {
    c.add(
      at(path, "requestId"),
      requestId === undefined ? "is required" : "must be a whole number",
    );
  }
  readString(rec, "method", path, c, { max: 64 }, true);
  readNullableString(rec, "tool", path, c, { max: 128 });
  readNullableString(rec, "key", path, c, { max: 128 });
  readString(rec, "outcome", path, c, { max: 200 }, true);
  const keyIn = list(rec, "keyIn", path, c, 2);
  if (keyIn) {
    keyIn.items.forEach((item, i) => {
      if (item !== "argument" && item !== "meta") {
        c.add(`${keyIn.where}[${i}]`, "must be argument or meta");
      }
    });
  }
}

function validateScenario(raw: unknown, path: string, c: Collector): ScenarioRecord | null {
  const rec = record(raw, path, c);
  if (!rec) return null;
  noUnknownKeys(
    rec,
    [
      "id",
      "name",
      "result",
      "summary",
      "detail",
      "duplicate",
      "effects",
      "requests",
      "notes",
      "keyAtProvider",
    ],
    path,
    c,
  );
  // Optional: whether a repeat's writes carried a repeat key at the provider. Checked, not kept.
  if (rec.keyAtProvider !== undefined)
    oneOf(rec, "keyAtProvider", path, c, ["all", "some", "none"]);
  const id = oneOf(rec, "id", path, c, SCENARIO_IDS);
  readString(rec, "name", path, c, { max: 80, freeText: true }, true);
  const result = oneOf(rec, "result", path, c, SCENARIO_RESULTS);
  const summary = readString(rec, "summary", path, c, FREE_TEXT_SHORT, true);
  readNullableString(rec, "detail", path, c, { max: 120, freeText: true });
  const duplicate = readBool(rec, "duplicate", path, c);

  const effects = record(rec.effects, at(path, "effects"), c);
  if (effects) {
    const where = at(path, "effects");
    noUnknownKeys(effects, ["observed", "expectedMin", "expectedMax"], where, c);
    readInt(effects, "observed", where, c, 100_000, true);
    readInt(effects, "expectedMin", where, c, 100_000);
    readInt(effects, "expectedMax", where, c, 100_000);
  }

  const requests = list(rec, "requests", path, c, MAX_REQUESTS);
  if (requests) {
    requests.items.forEach((item, i) => {
      checkRequest(item, `${requests.where}[${i}]`, c);
    });
  }

  const notes = list(rec, "notes", path, c, MAX_NOTES);
  if (notes) {
    notes.items.forEach((item, i) => {
      checkString(item, `${notes.where}[${i}]`, c, FREE_TEXT_SHORT);
    });
  }

  if (id === undefined || result === undefined || duplicate === undefined) return null;
  const out: ScenarioRecord = { id, result };
  if (summary !== undefined) out.note = summary;
  if (duplicate) out.duplicate = true;
  return out;
}

const MAX_EVIDENCE = 20;
const MAX_EVIDENCE_FIELDS = 30;
const EVIDENCE_WHY = ["listed", "own-path", "own-content"] as const;
const BODY_KINDS = ["json", "form", "graphql", "empty", "other", "unknown"] as const;
const FIELD_NAME = /^[A-Za-z_$][A-Za-z0-9_$.-]{0,39}$/;
const HTTP_METHOD = /^[A-Z]{1,10}$/;
const WRITE_SIGNAL = /^[a-z-]{1,20}:[A-Za-z0-9_$.-]{1,40}$/;

/**
 * A tool's optional `evidence` (docs/report.schema.json): for each repeated write behind a
 * DUPLICATES tool, where it went, how often, why it counted and the body's field names. The store
 * checks its shape and keeps none of it.
 */
function validateEvidence(rec: Rec, path: string, c: Collector): void {
  const entries = list(rec, "evidence", path, c, MAX_EVIDENCE);
  if (!entries) return;
  entries.items.forEach((item, i) => {
    const where = `${entries.where}[${i}]`;
    const e = record(item, where, c);
    if (!e) return;
    noUnknownKeys(
      e,
      [
        "method",
        "host",
        "path",
        "operations",
        "count",
        "scenarios",
        "why",
        "toolsAtPlace",
        "carriedContent",
        "writeSignals",
        "bodyShape",
      ],
      where,
      c,
    );
    readString(e, "method", where, c, { max: 10, pattern: HTTP_METHOD }, true);
    readString(e, "host", where, c, { max: 100 }, true);
    readString(e, "path", where, c, { max: 120 }, true);
    readString(e, "operations", where, c, { max: 200 }, false);
    const count = readInt(e, "count", where, c, 1000);
    if (count === 0) c.add(at(where, "count"), "must be a whole number from 1 to 1000");
    const ids = list(e, "scenarios", where, c, SCENARIO_IDS.length);
    ids?.items.forEach((id, j) => {
      if (typeof id !== "string" || !(SCENARIO_IDS as readonly string[]).includes(id)) {
        c.add(`${ids.where}[${j}]`, `must be one of ${SCENARIO_IDS.join(", ")}`);
      }
    });
    oneOf(e, "why", where, c, EVIDENCE_WHY);
    readInt(e, "toolsAtPlace", where, c, 1000);
    if (e.carriedContent !== null && typeof e.carriedContent !== "boolean") {
      c.add(at(where, "carriedContent"), "must be true, false or null");
    }
    const signals = list(e, "writeSignals", where, c, 10);
    signals?.items.forEach((sig, j) => {
      checkString(sig, `${signals.where}[${j}]`, c, { max: 61, pattern: WRITE_SIGNAL });
    });
    const body = record(e.bodyShape, at(where, "bodyShape"), c);
    if (!body) return;
    const bodyWhere = at(where, "bodyShape");
    noUnknownKeys(body, ["kind", "fields"], bodyWhere, c);
    oneOf(body, "kind", bodyWhere, c, BODY_KINDS);
    const fields = list(body, "fields", bodyWhere, c, MAX_EVIDENCE_FIELDS);
    fields?.items.forEach((f, j) => {
      checkString(f, `${fields.where}[${j}]`, c, { max: 40, pattern: FIELD_NAME });
    });
  });
}

function validateTool(raw: unknown, path: string, c: Collector): ToolRecord | null {
  const rec = record(raw, path, c);
  if (!rec) return null;
  noUnknownKeys(
    rec,
    [
      "name",
      "effectClassification",
      "keyCarrier",
      "claimedAnnotations",
      "observation",
      "verdict",
      "verdictReason",
      "repeatCause",
      "scenarios",
      "evidence",
    ],
    path,
    c,
  );
  // Optional: the plain cause of a repeat (one sentence), shown on the tool's row in the table.
  const repeatCause = readString(rec, "repeatCause", path, c, FREE_TEXT_SHORT, false);
  // Optional: the evidence behind a DUPLICATES tool (field names only). Checked for shape, not kept.
  if (rec.evidence !== undefined) validateEvidence(rec, path, c);
  const name = readString(rec, "name", path, c, { max: 128, pattern: TOOL_NAME }, true);
  const effectClass = readString(
    rec,
    "effectClassification",
    path,
    c,
    { max: 60, pattern: EFFECT_CLASS },
    true,
  );

  let keyCarrier: string | undefined;
  let keyName: string | undefined;
  const kc = record(rec.keyCarrier, at(path, "keyCarrier"), c);
  if (kc) {
    const where = at(path, "keyCarrier");
    noUnknownKeys(kc, ["kind", "name"], where, c);
    keyCarrier = oneOf(kc, "kind", where, c, ["tool_argument", "none"] as const);
    keyName = readNullableString(kc, "name", where, c, { max: 64, pattern: KEY_NAME });
  }

  // Annotations are what the server claims, and untrusted. Checked for shape, not kept.
  if (rec.claimedAnnotations !== null) {
    const ann = record(rec.claimedAnnotations, at(path, "claimedAnnotations"), c);
    if (ann) {
      const where = at(path, "claimedAnnotations");
      noUnknownKeys(
        ann,
        ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"],
        where,
        c,
      );
      for (const [k, v] of Object.entries(ann)) {
        if (typeof v !== "boolean") c.add(at(where, k.slice(0, 40)), "must be true or false");
      }
    }
  }

  const obs = record(rec.observation, at(path, "observation"), c);
  if (obs) {
    const where = at(path, "observation");
    noUnknownKeys(obs, ["ok", "detail", "writesPerAction"], where, c);
    readBool(obs, "ok", where, c);
    readString(obs, "detail", where, c, FREE_TEXT_SHORT, true);
    // Optional: only present when the calibration calls worked. Checked for shape, not kept.
    const writes = obs.writesPerAction;
    if (
      writes !== undefined &&
      (typeof writes !== "number" || !Number.isInteger(writes) || writes < 1 || writes > 1000)
    ) {
      c.add(at(where, "writesPerAction"), "must be a whole number from 1 to 1000");
    }
  }

  const verdict = oneOf(rec, "verdict", path, c, VERDICTS);
  const verdictReason = readString(rec, "verdictReason", path, c, FREE_TEXT_LONG, true);

  const scenarios: ScenarioRecord[] = [];
  const list_ = list(rec, "scenarios", path, c, SCENARIO_IDS.length);
  if (list_) {
    const seen = new Set<string>();
    list_.items.forEach((item, i) => {
      const s = validateScenario(item, `${list_.where}[${i}]`, c);
      if (!s) return;
      if (seen.has(s.id)) c.add(`${list_.where}[${i}].id`, "appears twice for this tool");
      seen.add(s.id);
      scenarios.push(s);
    });
  }

  if (name === undefined) return null;
  const out: ToolRecord = { name, scenarios };
  if (effectClass !== undefined) out.effect_class = effectClass;
  if (keyCarrier !== undefined) out.key_carrier = keyCarrier;
  if (keyName !== undefined) out.key_name = keyName;
  if (verdict !== undefined) out.verdict = verdict;
  if (verdictReason !== undefined) out.verdict_reason = verdictReason;
  if (repeatCause !== undefined && verdict === "DUPLICATES") out.repeat_cause = repeatCause;
  return out;
}

function hasDuplicate(tool: ToolRecord): boolean {
  return tool.scenarios.some((s) => s.duplicate === true);
}

/** A verdict the scenarios contradict would put a false badge on a public page. */
function checkVerdicts(result: Verdict, tools: ToolRecord[], c: Collector): void {
  for (const [i, tool] of tools.entries()) {
    if (tool.verdict === "SAFE" && hasDuplicate(tool)) {
      c.add(`tools[${i}].verdict`, "SAFE cannot be given to a tool with a duplicate effect");
    }
    if (tool.verdict === "DUPLICATES" && !hasDuplicate(tool)) {
      c.add(
        `tools[${i}].verdict`,
        "DUPLICATES needs at least one scenario with a duplicate effect",
      );
    }
  }
  const anyDuplicate = tools.some(hasDuplicate);
  const anyToolDuplicates = tools.some((t) => t.verdict === "DUPLICATES");
  const anyToolSafe = tools.some((t) => t.verdict === "SAFE");
  if (result === "SAFE" && (anyDuplicate || anyToolDuplicates || !anyToolSafe)) {
    c.add("verdict", "SAFE needs at least one SAFE tool and no duplicate effect in any scenario");
  }
  if (result === "DUPLICATES" && !(anyDuplicate && anyToolDuplicates)) {
    c.add("verdict", "DUPLICATES needs a DUPLICATES tool with a duplicate effect");
  }
  if (result === "UNTESTABLE" && anyToolDuplicates) {
    c.add("verdict", "UNTESTABLE cannot be given to a report with a DUPLICATES tool");
  }
}

/**
 * Validates a parsed report.json as `retrysafe test` writes it, and derives the record the store
 * keeps. Messages name the field and the rule, never the submitted value.
 */
export function validateReport(input: unknown): Validation {
  const c = new Collector();
  const root = record(input, "$", c);
  if (!root) return { ok: false, issues: c.issues };

  noUnknownKeys(
    root,
    [
      "schemaVersion",
      "generatedAt",
      "mode",
      "server",
      "verdict",
      "verdictReason",
      "summary",
      "tools",
      "skippedTools",
      "problems",
      "harnessVersion",
      "repository",
    ],
    "$",
    c,
  );

  if (root.schemaVersion !== 1) {
    c.add(
      "schemaVersion",
      "must be 1: the store reads report format version 1 from `retrysafe test`",
    );
  }

  const generatedAt = readString(root, "generatedAt", "$", c, { max: 40 }, true);
  if (generatedAt !== undefined && Number.isNaN(Date.parse(generatedAt))) {
    c.add("generatedAt", "must be an ISO 8601 date and time");
  }
  const mode = oneOf(root, "mode", "$", c, MODES);

  let server: StoredReport["server"] | undefined;
  const s = record(root.server, "server", c);
  if (s) {
    noUnknownKeys(s, ["name", "version", "protocolVersion", "command"], "server", c);
    const name = readString(s, "name", "server", c, { max: 100, freeText: true }, true);
    const version = readString(s, "version", "server", c, { max: 64, pattern: VERSION }, true);
    const protocolVersion = readString(
      s,
      "protocolVersion",
      "server",
      c,
      { max: 40, pattern: VERSION },
      true,
    );
    // The program name only. Checked and scanned for secrets, but not kept.
    readString(s, "command", "server", c, { max: 200, freeText: true }, true);
    if (name !== undefined && version !== undefined) {
      const slug = slugFromName(name);
      if (slug === null) {
        c.add(
          "server.name",
          "cannot be turned into a page address; the server did not announce a usable name",
        );
      } else {
        server = { slug, name, version };
        if (protocolVersion !== undefined && protocolVersion !== "unknown") {
          server.protocol_version = protocolVersion;
        }
      }
    }
  }

  const result = oneOf(root, "verdict", "$", c, VERDICTS);
  const verdictReason = readString(root, "verdictReason", "$", c, FREE_TEXT_LONG, true);

  let summary: StoredReport["summary"] | undefined;
  const sm = record(root.summary, "summary", c);
  if (sm) {
    noUnknownKeys(
      sm,
      ["toolsTested", "toolsSkipped", "toolCalls", "scenarios", "duplicates"],
      "summary",
      c,
    );
    const toolsTested = readInt(sm, "toolsTested", "summary", c, 100_000);
    const toolsSkipped = readInt(sm, "toolsSkipped", "summary", c, 100_000);
    const toolCalls = readInt(sm, "toolCalls", "summary", c, 100_000);
    const duplicates = readInt(sm, "duplicates", "summary", c, 100_000);
    const sc = record(sm.scenarios, "summary.scenarios", c);
    let counts: StoredReport["summary"]["scenarios"] | undefined;
    if (sc) {
      noUnknownKeys(sc, ["PASS", "FAIL", "NOT_APPLICABLE"], "summary.scenarios", c);
      const pass = readInt(sc, "PASS", "summary.scenarios", c, 100_000);
      const fail = readInt(sc, "FAIL", "summary.scenarios", c, 100_000);
      const na = readInt(sc, "NOT_APPLICABLE", "summary.scenarios", c, 100_000);
      if (typeof pass === "number" && typeof fail === "number" && typeof na === "number") {
        counts = { PASS: pass, FAIL: fail, NOT_APPLICABLE: na };
      }
    }
    if (
      typeof toolsTested === "number" &&
      typeof toolsSkipped === "number" &&
      typeof toolCalls === "number" &&
      typeof duplicates === "number" &&
      counts
    ) {
      summary = {
        tools_tested: toolsTested,
        tools_skipped: toolsSkipped,
        tool_calls: toolCalls,
        scenarios: counts,
        duplicates,
      };
    }
  }

  const tools: ToolRecord[] = [];
  const toolList = list(root, "tools", "$", c, MAX_TOOLS);
  if (toolList) {
    const names = new Set<string>();
    toolList.items.forEach((item, i) => {
      const t = validateTool(item, `tools[${i}]`, c);
      if (!t) return;
      if (names.has(t.name)) c.add(`tools[${i}].name`, "appears twice");
      names.add(t.name);
      tools.push(t);
    });
  }

  // Skipped tools are checked for shape and not kept; the count in the summary is.
  const skipped = list(root, "skippedTools", "$", c, MAX_SKIPPED);
  if (skipped) {
    skipped.items.forEach((item, i) => {
      const rec = record(item, `${skipped.where}[${i}]`, c);
      if (!rec) return;
      noUnknownKeys(rec, ["name", "reason"], `${skipped.where}[${i}]`, c);
      readString(rec, "name", `${skipped.where}[${i}]`, c, { max: 200 }, true);
      readString(rec, "reason", `${skipped.where}[${i}]`, c, { max: 500, freeText: true }, true);
    });
  }

  const problems: string[] = [];
  const problemList = list(root, "problems", "$", c, MAX_PROBLEMS);
  if (problemList) {
    problemList.items.forEach((item, i) => {
      const p = checkString(item, `${problemList.where}[${i}]`, c, FREE_TEXT_LONG);
      if (p !== undefined) problems.push(p);
    });
  }

  let harness: StoredReport["harness"] | undefined;
  if (root.harnessVersion !== undefined) {
    const v = checkString(root.harnessVersion, "harnessVersion", c, { max: 64, pattern: VERSION });
    if (v !== undefined) harness = { version: v };
  }

  let repository: string | undefined;
  if (root.repository !== undefined) {
    repository = checkString(root.repository, "repository", c, {
      max: 140,
      pattern: REPOSITORY_PATTERN,
    });
  }

  if (result !== undefined && c.issues.length === 0) checkVerdicts(result, tools, c);

  if (
    c.issues.length > 0 ||
    !server ||
    !summary ||
    result === undefined ||
    mode === undefined ||
    generatedAt === undefined ||
    verdictReason === undefined
  ) {
    return { ok: false, issues: c.issues };
  }
  const report: StoredReport = {
    schema_version: 1,
    server,
    mode,
    result,
    verdict_reason: verdictReason,
    generated_at: generatedAt,
    summary,
    problems,
    tools,
  };
  if (harness !== undefined) report.harness = harness;
  if (repository !== undefined) report.repository = repository;
  return { ok: true, report };
}

export const LIMITS = { maxDepth: MAX_DEPTH } as const;
