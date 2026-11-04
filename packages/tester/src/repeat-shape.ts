/**
 * No false repeats (Lane C2, October 26). A repeated write at a tool's own place counts as the
 * action happening again only when a second one could have a second effect at a real service.
 * The shapes below are writes whose second copy changes nothing at an honest service:
 * - a read sent as a POST (its address names a check or a lookup: compile, validate, search...);
 * - a removal (DELETE);
 * - the same thing set to the same value again (a PUT or PATCH with the same address and body);
 * - the end of an object (a POST whose last word is cancel, decline, archive...).
 * Since the review of October 27 (the lead's design call), any other repeat counts only with a
 * positive sign that the request changes something (`writeSignals`) and no sign that the tool reads
 * (`readSignals`); see `judgeRepeat`. Since owner ruling 3 of October 29 (Lane SR), a repeat that
 * passes those signs still reads Unclear when the tool sets a state, adds an existing thing to a
 * group, or takes a second step on an existing payment (`sameStateShape`). A repeat made only of places that do not count reads Unclear,
 * naming the place and the reason. It never reads SAFE (runner.ts sets the scenario aside;
 * reporter.ts makes the tool Unclear). A place that counts still counts, beside it or on another
 * tool.
 *
 * Also here: the shape of a request body (field names only, never a value), for the evidence a
 * DUPLICATES finding carries (owner ruling, October 26).
 *
 * Pure functions only. The word lists, and why each word is in or out, are explained in
 * apps/site/notes/E12-C2.md.
 */

/** Why a repeated write could change nothing the second time. */
export type NoSecondWhy =
  /** A POST whose address names a check or a lookup (compile, validate, search, preview...). */
  | "read-address"
  /** A DELETE. */
  | "removal"
  /** A PUT or PATCH (or a GraphQL update) sent again with the same address and the same body. */
  | "same-again"
  /** A PUT or PATCH sent again whose bodies the scan could not compare. */
  | "not-compared"
  /** A POST (or a GraphQL mutation) that ends or removes an object (cancel, decline, archive...). */
  | "ending"
  /** A write to a GraphQL address whose operation the scan could not read. */
  | "graphql-unread"
  /** A JSON-RPC request whose every method reads (eth_call, getBalance, list..., count...). */
  | "read-method"
  /** A tool whose name or description starts with a read verb, with no sign that it writes. */
  | "read-tool"
  /** Nothing about the tool or the request says it changes anything (the review of October 27). */
  | "no-write-signal"
  /** Something says it writes and something else says it reads. */
  | "conflict"
  /** Only one source (name, description, annotations, request) says it writes: two must agree. */
  | "one-sign"
  /**
   * A tool that sets something to a state (activate, archive, publish, move, set...): the same
   * state set again may change nothing (owner ruling 3, October 29; `sameStateShape`).
   */
  | "same-state"
  /** A tool that adds an existing thing to a group (a member, a tag, a watcher, a suppression...). */
  | "same-member"
  /** A capture of an existing payment, or a code submitted for one. */
  | "payment-step"
  /** A POST that works something out (a plan) and, by its labels or description, stores nothing. */
  | "computed"
  /** A create a real service keeps unique by a name, a code or an email (the first review of Lane SR). */
  | "unique-create";

export interface NoSecondShape {
  readonly why: NoSecondWhy;
  /** The word of the address (or of the GraphQL field) that gave the shape, when one did. */
  readonly word?: string;
}

/**
 * Words that make a POST read-shaped when one is in the last meaningful segment of its address.
 * "query", "queries" and "sql" read only when the body is not SQL that writes (Supabase's
 * /database/query can write). "chat" is left out (Slack's chat.postMessage sends a message). "dry
 * run" (two words) counts as "dryrun". "count", "tokens", "mget", "msearch", "browse" and the rest
 * close the review's shapes (Elasticsearch _count, _mget, _msearch; Anthropic's count_tokens;
 * Algolia's queries and browse). "completions" and "embeddings" are model calls: an answer, billed,
 * that changes nothing (the same choice as paid search; apps/site/notes/E12-C2.md). "analyze",
 * "analyse" and "analysis" (the first review of Lane SR, the lead's call): an analysis works
 * something out and stores nothing (Todoist's .../health/analyze).
 */
export const READ_WORDS: readonly string[] = [
  "search",
  "compile",
  "validate",
  "validation",
  "lint",
  "metrics",
  "preview",
  "estimate",
  "explain",
  "dryrun",
  "lookup",
  "query",
  "queries",
  "sql",
  "count",
  "tokens",
  "mget",
  "msearch",
  "browse",
  "suggest",
  "autocomplete",
  "completions",
  "embeddings",
  "analyze",
  "analyse",
  "analysis",
];

/** Read words that are SQL addresses: a read only when the body is not SQL that writes. */
const SQL_WORDS: readonly string[] = ["query", "queries", "sql"];

/**
 * Verbs that say a tool or a request changes something, matched only at the verb position (the
 * first word of a tool's name or the second after a prefix, the first word of its description, the
 * verb of a method name, the last word of an address). "call", "request" and "generate" are left
 * out (a "call service" tool, a model call); "open", "log", "track", "like" and "star" are left out
 * (open_file, log_viewer and track_shipment read). Verbs that are as often nouns (order, record,
 * comment, issue...) count only when no noun tail follows them (`NOUN_VERBS`, `NOUN_TAILS`).
 */
export const WRITE_VERBS: readonly string[] = [
  "create",
  "add",
  "insert",
  "send",
  "post",
  "publish",
  "update",
  "set",
  "put",
  "patch",
  "edit",
  "modify",
  "save",
  "write",
  "upload",
  "delete",
  "remove",
  "destroy",
  "drop",
  "cancel",
  "book",
  "reserve",
  "schedule",
  "invite",
  "pay",
  "charge",
  "refund",
  "capture",
  "transfer",
  "payout",
  "withdraw",
  "deposit",
  "buy",
  "sell",
  "purchase",
  "subscribe",
  "unsubscribe",
  "trigger",
  "run",
  "execute",
  "exec",
  "invoke",
  "restart",
  "start",
  "stop",
  "deploy",
  "launch",
  "provision",
  "assign",
  "move",
  "copy",
  "reply",
  "merge",
  "approve",
  "reject",
  "decline",
  "close",
  "archive",
  "register",
  "submit",
  "mint",
  "notify",
  "apply",
  "import",
  "push",
  "commit",
  "rename",
  "replace",
  "upsert",
  "increment",
  "enqueue",
  "queue",
  "mark",
  "enable",
  "disable",
  "grant",
  "revoke",
  "attach",
  "detach",
  "ban",
  "follow",
  "vote",
  "transition",
  "complete",
  "void",
  "terminate",
  "suspend",
  "pause",
  "resume",
  "retry",
  "rerun",
  "reopen",
  "restore",
  "activate",
  "deactivate",
  "abort",
  "expire",
  "unpublish",
  "share",
  "forward",
  "reboot",
  "scale",
  "resize",
  "kill",
  "truncate",
  "purge",
  "clear",
  "reset",
  "rollback",
  "revert",
  "sync",
  "accept",
  "confirm",
  "fork",
  "transact",
  "place",
  "order",
  "checkout",
  "process",
  "comment",
  "email",
  "record",
  "tag",
  "label",
  "link",
  "unlink",
  "block",
  "unblock",
  "pin",
  "change",
  "issue",
  "trade",
  "note",
];

/** Verbs that say a tool only reads, when a tool's name or description starts with one. */
export const READ_VERBS: readonly string[] = [
  "get",
  "list",
  "search",
  "find",
  "query",
  "count",
  "fetch",
  "read",
  "lookup",
  "check",
  "validate",
  "estimate",
  "preview",
  "explain",
  "describe",
  "show",
  "ask",
  "view",
  "retrieve",
  "inspect",
  "resolve",
  "analyze",
  "analyse",
];

/**
 * Words that end, stop or remove an object, as the last word of a POST's address (or the first or
 * last word of a GraphQL mutation's root field): a real service refuses or ignores a second one.
 */
export const ENDING_WORDS: readonly string[] = [
  "cancel",
  "decline",
  "reject",
  "abort",
  "deactivate",
  "disable",
  "archive",
  "close",
  "stop",
  "void",
  "revoke",
  "expire",
  "suspend",
  "pause",
  "terminate",
  "detach",
  "unpublish",
  "unsubscribe",
  "delete",
  "remove",
];

/**
 * Words that mean a second effect, or a new one. An address whose last meaningful segment holds
 * one (or a GraphQL field that holds one) never gets the ending shape, never the read shape (except
 * "create": Stripe's create_preview reads), and a PUT or PATCH holding one never gets the
 * same-again shape (an update that adds to a list, such as appending children, adds again).
 */
export const SECOND_EFFECT_WORDS: readonly string[] = [
  "refund",
  "capture",
  "send",
  "publish",
  "pay",
  "payout",
  "charge",
  "create",
  "approve",
  "merge",
  "retry",
  "rerun",
  "transfer",
  "deploy",
  "execute",
  "run",
  "trigger",
  "start",
  "restart",
  "resume",
  "enable",
  "activate",
  "restore",
  "reopen",
  "submit",
  "renew",
  "append",
  "add",
  "insert",
  "push",
  "increment",
  "children",
];

/** The words that make a GraphQL mutation's root field an update, for the same-again shape. */
const UPDATE_WORDS: readonly string[] = ["update", "set", "edit", "rename", "replace"];

/** The last words of a POST address that make it an update (HubSpot's .../batch/update). */
const POST_UPDATE_WORDS: readonly string[] = ["update", "upsert"];

/**
 * The update word of a POST sent to an address whose last part ends in update or upsert, with no
 * word in that part that means a second effect (create, send, add...), and no GraphQL operation.
 * Undefined otherwise. A word that is a value the scan put into the call never counts.
 */
function postUpdateWord(write: ShapedWrite, values: readonly string[] = []): string | undefined {
  if (write.method.toUpperCase() !== "POST" || rootFields(write.fields).length > 0)
    return undefined;
  const segments = meaningfulSegments(write.path, values);
  const last = segments[segments.length - 1];
  if (last === undefined) return undefined;
  const words = wordsOf(last.slice(last.lastIndexOf(".") + 1));
  const end = words[words.length - 1];
  if (end === undefined || !POST_UPDATE_WORDS.includes(end)) return undefined;
  if (hasAny(words, SECOND_EFFECT_WORDS)) return undefined;
  return end;
}

/** The shortest value of a call that counts as content inside a longer text. */
const MIN_VALUE = 4;

/** Words an address segment or a field name is split into: on / - _ . : ~ and camelCase. */
export function wordsOf(segment: string): string[] {
  return segment
    .replace(/([a-z0-9])([A-Z])/g, (_m, a: string, b: string) => `${a} ${b}`)
    .replace(/([A-Z]+)([A-Z][a-z])/g, (_m, a: string, b: string) => `${a} ${b}`)
    .split(/[\s/\-_.:~]+/)
    .map((w) => w.toLowerCase())
    .filter((w) => w !== "");
}

/** True when a segment of an address looks like an id, a number or a value, not a word. */
function idLike(segment: string): boolean {
  if (/\d/.test(segment)) return true;
  if (/[@%=,;'"\s]/.test(segment)) return true;
  return segment.length > 60;
}

/**
 * The segments of a path the scan reads as words: the query is dropped, each segment decoded, a
 * format extension (".json", ".xml") dropped, and a segment left out when it holds a value the scan
 * put into the call (`values`, lower case: equal to one, or holding one of four characters or
 * more), the word "retrysafe" (a made-up setting), or a digit (an id, a number, a version, a
 * made-up id such as obj_000001).
 */
export function meaningfulSegments(path: string, values: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of (path.split("?")[0] ?? "").split("/")) {
    if (raw === "") continue;
    let segment = raw;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      // kept as sent
    }
    segment = segment.replace(/\.(json|xml)$/i, "");
    const lower = segment.toLowerCase();
    if (lower === "" || lower.includes("retrysafe") || idLike(segment)) continue;
    if (values.some((v) => v === lower || (v.length >= MIN_VALUE && lower.includes(v)))) continue;
    out.push(segment);
  }
  return out;
}

const hasAny = (
  words: readonly string[],
  list: readonly string[],
  skip: ReadonlySet<number> = new Set(),
): boolean => words.some((w, i) => !skip.has(i) && list.includes(w));

/** The read word among a segment's words ("dry run" read as one word), with where it is. */
function readWordOf(words: readonly string[]): { word: string; at: Set<number> } | undefined {
  for (let i = 0; i < words.length; i += 1) {
    if (words[i] === "dry" && words[i + 1] === "run")
      return { word: "dry-run", at: new Set([i, i + 1]) };
    const w = words[i] ?? "";
    if (READ_WORDS.includes(w)) return { word: w, at: new Set([i]) };
  }
  return undefined;
}

/** The ending word of a segment's or field's words: the last word, or (`firstToo`) the first. */
function endingWordOf(words: readonly string[], firstToo: boolean): string | undefined {
  const last = words[words.length - 1];
  const beforeLast = words[words.length - 2];
  if (last === "off" && beforeLast === "turn") return "turn off";
  if (last !== undefined && ENDING_WORDS.includes(last) && beforeLast !== "un") return last;
  const first = words[0];
  if (firstToo && first !== undefined && ENDING_WORDS.includes(first)) return first;
  return undefined;
}

/** The root fields of a GraphQL write, from its `fields` (comma separated). */
function rootFields(fields: string | undefined): string[] {
  return (fields ?? "")
    .split(",")
    .map((f) => f.trim())
    .filter((f) => f !== "");
}

export interface ShapedWrite {
  readonly method: string;
  readonly path: string;
  /** For a GraphQL mutation: its root fields, comma separated. */
  readonly fields?: string | undefined;
}

/**
 * The shape of one write that could change nothing the second time, judged from its method, its
 * address and (for GraphQL) its root fields. `values` are the values the scan put into the call
 * (lower case, see `argumentValues`); a word inside one never counts. A PUT or PATCH, or a GraphQL
 * update, needs the bodies (see `sameAgainShape`), so this returns `undefined` for it.
 */
export function addressShape(
  write: ShapedWrite,
  values: readonly string[] = [],
  body?: BodyFacts,
): NoSecondShape | undefined {
  const method = write.method.toUpperCase();
  if (method === "DELETE") return { why: "removal" };
  if (method !== "POST") return undefined;
  // A JSON-RPC body: its method names decide when every one reads.
  const rpc = body?.rpcMethods ?? [];
  if (rpc.length > 0 && rpc.every((m) => rpcMethodKind(m) === "read")) {
    return { why: "read-method", word: rpc[0] ?? "" };
  }
  const fields = rootFields(write.fields);
  if (fields.length > 0) {
    // A GraphQL mutation: every root field must end or remove an object.
    let word: string | undefined;
    for (const field of fields) {
      const words = wordsOf(field);
      if (hasAny(words, SECOND_EFFECT_WORDS)) return undefined;
      const found = endingWordOf(words, true);
      if (found === undefined) return undefined;
      word ??= found;
    }
    return word === undefined ? undefined : { why: "ending", word };
  }
  const segments = meaningfulSegments(write.path, values);
  if (segments.some((s) => wordsOf(s).includes("graphql"))) return { why: "graphql-unread" };
  const last = segments[segments.length - 1];
  if (last === undefined) return undefined;
  const words = wordsOf(last);
  const found = readWordOf(words);
  // An SQL address reads unless its body is SQL that writes.
  const read =
    found !== undefined && SQL_WORDS.includes(found.word) && body?.sql === "write"
      ? undefined
      : found;
  if (read !== undefined) {
    const veto = SECOND_EFFECT_WORDS.filter((w) => w !== "create");
    if (!hasAny(words, veto, read.at)) return { why: "read-address", word: read.word };
  }
  if (hasAny(words, SECOND_EFFECT_WORDS)) return undefined;
  const ending = endingWordOf(words, false);
  return ending === undefined ? undefined : { why: "ending", word: ending };
}

/**
 * The same-again shape: a PUT or PATCH (or a GraphQL mutation whose every root field updates or
 * sets something) whose writes at one place all carried the same address and body. `digests` are
 * those writes' request digests (address and body, see `requestDigest`). When one is unknown the
 * bodies cannot be compared: the shape is `not-compared`, which the caller also reads as Unclear.
 * A changed body (a new time in it) is no shape: the repeat stands.
 */
export function sameAgainShape(
  write: ShapedWrite,
  digests: readonly (string | undefined)[],
  values: readonly string[] = [],
): NoSecondShape | undefined {
  const method = write.method.toUpperCase();
  const fields = rootFields(write.fields);
  let word: string | undefined;
  if (method === "POST" && fields.length > 0) {
    for (const field of fields) {
      const words = wordsOf(field);
      if (hasAny(words, SECOND_EFFECT_WORDS)) return undefined;
      const first = words[0] ?? "";
      const last = words[words.length - 1] ?? "";
      const found = UPDATE_WORDS.includes(first)
        ? first
        : UPDATE_WORDS.includes(last)
          ? last
          : undefined;
      if (found === undefined) return undefined;
      word ??= found;
    }
  } else if (method === "PUT" || method === "PATCH") {
    const segments = meaningfulSegments(write.path, values);
    const last = segments[segments.length - 1];
    if (last !== undefined && hasAny(wordsOf(last), SECOND_EFFECT_WORDS)) return undefined;
  } else if (method === "POST") {
    // An update sent as a POST (the first review of Lane SR, Must fix 1): an address whose last
    // part ends in update or upsert (HubSpot's .../batch/update, bulkUpdate), with nothing in that
    // part that means a second effect, is the same update again when the bodies are the same.
    const word = postUpdateWord(write, values);
    if (word === undefined) return undefined;
    if (digests.length < 2) return undefined;
    if (digests.some((d) => d === undefined)) return { why: "not-compared", word };
    return digests.every((d) => d === digests[0]) ? { why: "same-again", word } : undefined;
  } else {
    return undefined;
  }
  if (digests.length < 2) return undefined;
  const extra = word === undefined ? {} : { word };
  if (digests.some((d) => d === undefined)) return { why: "not-compared", ...extra };
  return digests.every((d) => d === digests[0]) ? { why: "same-again", ...extra } : undefined;
}

/**
 * What a request body says about the request, worked out where the body is kept (the observer):
 * the JSON-RPC method names it calls, and whether an SQL statement in it writes or reads. A method
 * or a statement that is a value the scan put into the call is left out. Never a value otherwise.
 */
export interface BodyFacts {
  readonly rpcMethods: readonly string[];
  readonly sql?: "read" | "write";
  /**
   * True for a call to an AI model: a JSON body naming a `model` with a prompt or its settings
   * beside it (messages, prompt, input, contents, max_tokens...). Such a POST asks for an answer, it
   * does not add to a collection (Lane C2b). Only the field names are read, never a value.
   */
  readonly modelCall?: true;
  /**
   * True when the scan could not read the body: it is neither JSON that parses nor a URL-encoded
   * form (JSON cut at the 32 KiB the scan keeps, a multipart upload, gzip, plain text), or no text
   * was kept at all. What it is cannot be told, so its address is never a collection (Lane C2b).
   */
  readonly unread?: true;
}

/** SQL words that change data wherever they stand (outside quotes): the statement writes. */
const SQL_WRITE =
  /\b(insert|update|delete|create|drop|alter|truncate|merge|upsert|grant|revoke)\b/i;
/** SQL words that change data or may, when a statement starts with one. */
const SQL_WRITE_START =
  /^\s*(copy|call|exec|execute|vacuum|refresh|comment|lock|set|replace|do)\b/i;
/** SQL that starts like a statement at all. */
const SQL_START =
  /^\s*(\(|select|with|show|explain|describe|desc|values|table|insert|update|delete|create|drop|alter|truncate|merge|upsert|grant|revoke|copy|call|exec|execute|vacuum|refresh|comment|lock|set|replace|do|begin)\b/i;

/** "write" or "read" for an SQL statement, or undefined when the text is not SQL. */
export function sqlKind(statement: string): "read" | "write" | undefined {
  // Comments first (-- to the end of a line, /* ... */), then quoted text: neither is SQL.
  const uncommented = statement
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .trim();
  if (!SQL_START.test(uncommented)) return undefined;
  const bare = uncommented.replace(/'(?:''|[^'])*'/g, "''").replace(/"(?:""|[^"])*"/g, '""');
  return SQL_WRITE.test(bare) || SQL_WRITE_START.test(bare) ? "write" : "read";
}

/**
 * The facts of a request body (see `BodyFacts`). JSON-RPC: a `jsonrpc` object (or a batch of
 * them) with a string `method`. SQL: a top-level `query`, `sql` or `statement` string (JSON or
 * form). `values` are the call's values, lower case.
 */
export function bodyFactsOf(body: string, values: readonly string[]): BodyFacts {
  const scanMade = (text: string): boolean => {
    const lower = text.trim().toLowerCase();
    return values.some((v) => v === lower || (lower.length >= MIN_VALUE && v.includes(lower)));
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = undefined;
  }
  const rpcMethods: string[] = [];
  const items = Array.isArray(parsed) ? parsed : [parsed];
  for (const item of items.slice(0, 50)) {
    if (isObj(item) && "jsonrpc" in item && typeof item.method === "string") {
      if (!scanMade(item.method)) rpcMethods.push(item.method.slice(0, 80));
    }
  }
  let statement: string | undefined;
  if (isObj(parsed)) {
    for (const key of ["query", "sql", "statement"]) {
      const v = parsed[key];
      if (typeof v === "string") statement = v;
    }
  } else if (parsed === undefined && /^[^=&\s]+=/.test(body.trim())) {
    try {
      const form = new URLSearchParams(body.trim());
      statement = form.get("query") ?? form.get("sql") ?? form.get("statement") ?? undefined;
    } catch {
      statement = undefined;
    }
  }
  const sql = statement === undefined || scanMade(statement) ? undefined : sqlKind(statement);
  const modelCall =
    isObj(parsed) &&
    typeof parsed.model === "string" &&
    MODEL_FIELDS.some((k) => Object.hasOwn(parsed, k));
  // A body the scan cannot read: one that starts like JSON but does not parse (cut short at the
  // 32 KiB the scan keeps, or malformed: a long model call, the first review of Lane C2b), and any
  // other body that is neither JSON nor a URL-encoded form (a multipart image edit sent to a model,
  // gzip, plain text: the re-check of Lane C2b). What it is cannot be told.
  const trimmed = body.trim();
  const unread = parsed === undefined && trimmed !== "" && !FORM_BODY.test(trimmed);
  return {
    rpcMethods,
    ...(sql === undefined ? {} : { sql }),
    ...(modelCall ? { modelCall: true as const } : {}),
    ...(unread ? { unread: true as const } : {}),
  };
}

/** A URL-encoded form body: name=value pairs joined by &. */
const FORM_BODY = /^[^=&\s]+=[^&\s]*(&[^=&\s]+=[^&\s]*)*$/;

/** The fields that, beside a `model` name, make a JSON body a call to an AI model. */
const MODEL_FIELDS: readonly string[] = [
  "messages",
  "prompt",
  "input",
  "contents",
  "max_tokens",
  "max_output_tokens",
  "max_completion_tokens",
  "temperature",
  "system",
];

/**
 * The forms of a description's first word to compare with a verb list: as is, and as a verb in the
 * third person (-s, -es, -ies). A description starts with its verb ("Creates", "Pushes"), so that
 * is the only place a word is stemmed. Tool names, method names and addresses are matched exactly:
 * a plural noun there ("transfers", "charges", "posts") is never a verb.
 */
function thirdPerson(word: string): string[] {
  const w = word.toLowerCase();
  const out = [w];
  if (w.endsWith("ies")) out.push(`${w.slice(0, -3)}y`);
  if (w.endsWith("es")) out.push(w.slice(0, -2));
  if (w.endsWith("s")) out.push(w.slice(0, -1));
  return out;
}

const isWriteVerb = (w: string | undefined): boolean => w !== undefined && WRITE_VERBS.includes(w);
const isReadVerbWord = (w: string | undefined): boolean =>
  w !== undefined && READ_VERBS.includes(w);
const isVerb = (w: string | undefined): boolean => isWriteVerb(w) || isReadVerbWord(w);

/**
 * Objects that make "run", "execute", "process" and the like a read: running a report, a query, a
 * search or an analysis changes nothing ("run_report", "Runs a report", "execute_query").
 */
const RUN_VERBS: readonly string[] = ["run", "execute", "exec", "invoke", "process", "trigger"];
const READ_OBJECTS: readonly string[] = [
  "report",
  "reports",
  "query",
  "queries",
  "search",
  "searches",
  "analysis",
  "analyses",
  "analytics",
  "aggregation",
  "aggregate",
  "lookup",
  "check",
  "checks",
  "scan",
  "audit",
  "simulation",
  "estimate",
  "count",
  "explain",
  "preview",
  "diagnostic",
  "diagnostics",
  "healthcheck",
  "test",
  "tests",
  "sql",
  "select",
];

/**
 * Write verbs that are as often nouns ("blockNumber", "/v1/order"). In a method name, a mutation's
 * first word or an address, the request side, one of these is no sign: only a plain write verb
 * makes a request write-shaped. A tool's name and description use the single list: there, the rule
 * of two agreeing signs does the work (the lead's design call after the fourth check).
 */
export const NOUN_LIKE_VERBS: readonly string[] = [
  "order",
  "block",
  "tag",
  "comment",
  "change",
  "charge",
  "process",
  "book",
  "post",
  "schedule",
  "run",
  "execute",
  "exec",
  "transfer",
  "record",
  "log",
  "issue",
  "label",
  "report",
  "pay",
  "trade",
  "note",
  "reply",
  "email",
  "link",
  "pin",
  "payout",
  "deposit",
  "purchase",
  "checkout",
  "capture",
  "start",
  "stop",
  "scale",
  "share",
  "copy",
  "move",
  "complete",
  "commit",
  "push",
  "sync",
  "kill",
  "vote",
  "follow",
  "close",
  "launch",
  "reserve",
  "mint",
  "import",
  "set",
  "drop",
  "trigger",
  "invoke",
  "queue",
  "mark",
  "transition",
  "forward",
  "transact",
  "fork",
];

/** A plain write verb: a write verb that is rarely a noun (for the request side only). */
/**
 * Write verbs that are no request sign (the fifth check of October 27): in a method name or an
 * address, "confirm" as often only checks (confirmAddress) as it confirms a payment. A real
 * "confirm a payment" still counts when the tool's name and description (two non-request signs)
 * agree. resolve, verify, validate, check and test are read verbs or no verbs at all.
 */
const REQUEST_NOT_WRITE: readonly string[] = ["confirm"];

const isPlainWrite = (w: string | undefined): boolean =>
  isWriteVerb(w) && !NOUN_LIKE_VERBS.includes(w ?? "") && !REQUEST_NOT_WRITE.includes(w ?? "");

/** Small words skipped when looking for the object after a verb in a name. */
const FILLERS: readonly string[] = ["a", "an", "the", "this", "one", "some", "your", "my"];

/**
 * The words that may follow a description's first word for it to be a verb ("Creates a booking",
 * "Charge the card", "Cancel any order"): determiners, articles, pronouns and quantifiers.
 */
const OBJECT_STARTERS: readonly string[] = [
  "a",
  "an",
  "the",
  "one",
  "new",
  "multiple",
  "this",
  "that",
  "these",
  "those",
  "its",
  "their",
  "your",
  "my",
  "our",
  "his",
  "her",
  "any",
  "each",
  "every",
  "all",
  "some",
  "several",
  "many",
  "it",
  "them",
  "up",
];

/**
 * The kind of a verb at the verb position of a name or a method, given the words after it: "write",
 * "read" or nothing. "run" (or "execute"...) before a read object is a read; "check out" is a write.
 * `plainOnly`: a noun-like write verb gives nothing (the request side).
 */
function verbKind(
  verb: string,
  after: readonly string[],
  plainOnly = false,
): "read" | "write" | undefined {
  const next = after.find((w) => !FILLERS.includes(w));
  if (verb === "check" && next === "out") return "write";
  if (RUN_VERBS.includes(verb) && next !== undefined && READ_OBJECTS.includes(next)) return "read";
  if (isWriteVerb(verb)) return plainOnly && !isPlainWrite(verb) ? undefined : "write";
  if (isReadVerbWord(verb)) return "read";
  return undefined;
}

/**
 * The verb of a method-like name (a JSON-RPC method, a tool's name, the last part of an RPC-style
 * address): the first word, or the second when the first is a namespace prefix and not a verb
 * (eth_, alchemy_, chat., api_). Returns the verb and the words after it.
 */
function methodVerb(words: readonly string[]): { verb: string; after: string[] } | undefined {
  const at = words.length > 1 && !isVerb(words[0]) ? 1 : 0;
  const verb = words[at];
  return verb === undefined ? undefined : { verb, after: words.slice(at + 1) };
}

/** Words in a method name that mean it only builds or prepares a change for someone else to send. */
const BUILD_VERBS: readonly string[] = ["build", "prepare", "simulate", "dryrun", "estimate"];

/** The verb a request sign rests on: the address word, the method's verb, the mutation's verb. */
function requestVerb(sign: string): string {
  const kind = sign.slice(0, sign.indexOf(":"));
  const value = sign.slice(sign.indexOf(":") + 1);
  if (kind === "rpc-method") return methodVerb(wordsOf(value))?.verb ?? value;
  if (kind === "graphql") {
    const words = wordsOf(value);
    return words.find((w) => isWriteVerb(w)) ?? value;
  }
  return value.toLowerCase();
}

/** True when two verbs are the same word or the same stem (merge, merges, merged, merging). */
function sameVerb(a: string, b: string): boolean {
  const forms = (w: string): string[] => {
    const x = w.toLowerCase();
    const out = thirdPerson(x);
    if (x.endsWith("ed")) out.push(x.slice(0, -2), x.slice(0, -1));
    if (x.endsWith("ing")) out.push(x.slice(0, -3), `${x.slice(0, -3)}e`);
    return out;
  };
  const fa = forms(a);
  return forms(b).some((f) => fa.includes(f));
}

/** Method verbs that read: a call, a subscription, a simulation or an estimate changes nothing. */
const READ_METHOD_VERBS: readonly string[] = [
  "call",
  "subscribe",
  "unsubscribe",
  "simulate",
  "estimate",
  "trace",
  "debug",
];

/**
 * "read", "write" or undefined for a JSON-RPC method name. eth_call, eth_estimateGas,
 * eth_simulateV1 and eth_createAccessList (which only works out an access list) read. Only a plain
 * write verb writes (eth_sendRawTransaction); a noun-like one (eth_blockNumber) is no sign.
 */
export function rpcMethodKind(method: string): "read" | "write" | undefined {
  const found = methodVerb(wordsOf(method));
  if (found === undefined) return undefined;
  if (READ_METHOD_VERBS.includes(found.verb)) return "read";
  // Methods that only build, prepare, simulate or dry-run a change: Sui's unsafe_* builders (they
  // return unsigned transaction bytes), buildTransaction, prepareTransaction, dryRun...
  const words = wordsOf(method);
  if (words[0] === "unsafe") return "read";
  if (words.some((w, i) => w === "dry" && words[i + 1] === "run")) return "read";
  if (words.some((w) => BUILD_VERBS.includes(w))) return "read";
  if (found.verb === "create" && found.after[0] === "access" && found.after[1] === "list") {
    return "read";
  }
  return verbKind(found.verb, found.after, true);
}

/** What the server says about a tool (untrusted, but a signal): its name, description, annotations. */
export interface ToolFacts {
  readonly name: string;
  readonly description?: string | undefined;
  readonly annotations?: {
    readonly readOnlyHint?: unknown;
    readonly destructiveHint?: unknown;
  } | null;
}

/** The words of a description, lower case, letters only. */
function descriptionWords(text: string | undefined): string[] {
  return (text ?? "")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((w) => w !== "")
    .slice(0, 8);
}

/** The kind of a tool's name, from its verb position (first word, or second after a prefix). */
function nameKind(name: string): { kind: "read" | "write"; word: string } | undefined {
  const found = methodVerb(wordsOf(name));
  if (found === undefined) return undefined;
  const kind = verbKind(found.verb, found.after);
  return kind === undefined ? undefined : { kind, word: found.verb };
}

/** The verb a description's first word stands for, as an imperative or a third-person verb. */
function descriptionVerb(first: string): string | undefined {
  return thirdPerson(first).find((v) => isVerb(v) || v === "check");
}

/**
 * The kind of a tool's description. A write: its first word is a write verb in verb form, followed
 * by an object starter ("Creates a booking", "Charge the card", "Cancel an order"), or by "or"/"and"
 * and another verb ("Creates or updates a record"); "Checks out the cart" is a write. Never before a
 * noun ("Order book for a coin", "Trade history", "Refund status for"). A run of a report or a query
 * is a read. A read: its first word is a read verb in any form ("Lists widgets", "Get the status").
 */
function descriptionKind(
  text: string | undefined,
): { kind: "read" | "write"; word: string } | undefined {
  const words = descriptionWords(text);
  const first = words[0];
  if (first === undefined) return undefined;
  const verb = descriptionVerb(first);
  if (verb === undefined) return undefined;
  let rest = words.slice(1);
  if (verb === "check" && rest[0] === "out") return { kind: "write", word: first };
  if (isReadVerbWord(verb)) return { kind: "read", word: first };
  if (RUN_VERBS.includes(verb)) {
    const object = rest.find((w) => !OBJECT_STARTERS.includes(w));
    if (object !== undefined && READ_OBJECTS.includes(object)) return { kind: "read", word: first };
  }
  if (!isWriteVerb(verb)) return undefined;
  // "Creates or updates a ...": skip the joined verbs.
  while ((rest[0] === "or" || rest[0] === "and") && rest[1] !== undefined) {
    const joined = descriptionVerb(rest[1]);
    if (joined === undefined || !isWriteVerb(joined)) break;
    rest = rest.slice(2);
  }
  const next = rest[0];
  if (next === undefined || !OBJECT_STARTERS.includes(next)) return undefined;
  if (next === "up" && rest[1] !== "to") return undefined;
  return { kind: "write", word: first };
}

/** The kind of a GraphQL mutation's root field: its first word, or its last (orderCreate). */
function fieldKind(field: string): "read" | "write" | undefined {
  const words = wordsOf(field);
  const first = verbKind(words[0] ?? "", words.slice(1), true);
  if (first !== undefined) return first;
  const last = words[words.length - 1];
  return words.length > 1 && isWriteVerb(last) ? "write" : undefined;
}

/**
 * The signs that a repeated request changes something, by source (the lead's design call after the
 * fourth check of October 27): the tool's name ("tool-name"), its description ("description"), its
 * annotations stated explicitly ("annotation"), and the request ("rpc-method", "graphql",
 * "address", "sql"; and "address:collection", a POST to a plural-noun address, Lane C2b). A repeat
 * counts only when two different sources agree (`judgeRepeat`). Values the scan put into the call
 * never count. Each sign is "kind:word".
 */
export function writeSignals(
  tool: ToolFacts | undefined,
  write: ShapedWrite,
  body: BodyFacts | undefined,
  values: readonly string[] = [],
): string[] {
  const out: string[] = [];
  if (tool !== undefined) {
    const named = nameKind(tool.name);
    if (named?.kind === "write") out.push(`tool-name:${named.word}`);
    const described = descriptionKind(tool.description);
    if (described?.kind === "write") out.push(`description:${described.word}`);
    if (tool.annotations?.readOnlyHint === false) out.push("annotation:readOnlyHint-false");
    if (tool.annotations?.destructiveHint === true) out.push("annotation:destructiveHint-true");
  }
  for (const m of body?.rpcMethods ?? []) {
    if (rpcMethodKind(m) === "write") out.push(`rpc-method:${m.slice(0, 40)}`);
  }
  for (const field of rootFields(write.fields)) {
    if (values.includes(field.toLowerCase())) continue;
    if (fieldKind(field) === "write") out.push(`graphql:${field.slice(0, 40)}`);
  }
  const segments = meaningfulSegments(write.path, values);
  const last = segments[segments.length - 1];
  if (last !== undefined) {
    const words = wordsOf(last);
    const lastWord = words[words.length - 1];
    // An RPC-style last part (chat.postMessage) is read like a method name.
    const method = last.includes(".") ? methodVerb(words) : undefined;
    if (words.length > 0 && isPlainWrite(lastWord)) out.push(`address:${lastWord}`);
    else if (method !== undefined && verbKind(method.verb, method.after, true) === "write") {
      out.push(`address:${method.verb}`);
    }
  }
  // A POST to a collection (Lane C2b): a shape, not a repeated word, so it is independent of the
  // name's and the description's verbs. It never counts alone (judgeRepeat needs two sources).
  if (collectionWord(write, body, values) !== undefined) out.push(COLLECTION_SIGN);
  if (body?.sql === "write") out.push("sql:write");
  return [...new Set(out)];
}

/** The sign a POST to a collection address gives (Lane C2b). */
export const COLLECTION_SIGN = "address:collection";

/**
 * Plural nouns that a POST does not add to (Lane C2b): reads, checks and answers (a model's or a
 * search's), analytics and background reports, and settings and sessions, which a POST sets or
 * opens rather than adds to. A POST there gives no collection sign. The read words (queries,
 * tokens, completions, embeddings, metrics...) are left out already.
 */
export const NOT_COLLECTIONS: readonly string[] = [
  // reads, checks and lookups
  "searches",
  "lookups",
  "suggestions",
  "recommendations",
  "results",
  "previews",
  "estimates",
  "calculations",
  "simulations",
  "validations",
  "verifications",
  "checks",
  "rates",
  "conversions",
  "counts",
  "stats",
  "insights",
  "reports",
  "analyses",
  "summaries",
  "contents",
  "answers",
  // model calls and other answers (an answer billed again, not a thing made twice)
  "responses",
  "generations",
  "transcriptions",
  "translations",
  "moderations",
  "classifications",
  "predictions",
  "inferences",
  "detections",
  "extractions",
  "chats",
  "prompts",
  // analytics, telemetry and background reports
  "events",
  "logs",
  "traces",
  "spans",
  "pings",
  "heartbeats",
  "beacons",
  "errors",
  "exceptions",
  "crashes",
  "breadcrumbs",
  "pageviews",
  "impressions",
  "clicks",
  "identifies",
  "tracks",
  "datapoints",
  "points",
  "measurements",
  "samples",
  // settings and sessions
  "settings",
  "preferences",
  "configs",
  "configurations",
  "options",
  "permissions",
  "sessions",
  "logins",
];

/** Words that end in s but are not plurals. */
const NOT_PLURAL: readonly string[] = [
  "alias",
  "atlas",
  "bias",
  "canvas",
  "chaos",
  "ethos",
  "kudos",
  "news",
  "series",
  "species",
  "lens",
  "always",
  "perhaps",
  "whereas",
  "thus",
  "this",
  "https",
  "macos",
  "devops",
  "kubernetes",
  "postgres",
  "jenkins",
  "windows",
];

/** A plural noun: four letters or more, ending in s, and not a word that only ends in s. */
function isPluralNoun(word: string): boolean {
  if (!/^[a-z]{4,}$/.test(word) || !word.endsWith("s")) return false;
  if (/(ss|us|is|ics|ous)$/.test(word)) return false;
  return !NOT_PLURAL.includes(word);
}

/**
 * The collection a POST goes to, or undefined (Lane C2b): the address's last segment (its query and
 * a .json or .xml suffix dropped) is a plural noun ("/v2/bookings", "/api/v1/applications",
 * "/payment_intents", "/Messages.json"). Never for another method; never for a JSON-RPC, GraphQL or
 * SQL body (the body says what the request does) or a call to an AI model; never when the last
 * segment holds a digit, "retrysafe", a dot, or a value the scan put into the call (either way
 * round, so a path the scan gave is never a sign); never when one of its words is a read word or a
 * read verb ("search-results"), or a plain write or ending verb stands before the noun
 * ("send-emails", an action address that echoes a verb); never for `NOT_COLLECTIONS`.
 */
export function collectionWord(
  write: ShapedWrite,
  body: BodyFacts | undefined,
  values: readonly string[] = [],
): string | undefined {
  if (write.method.toUpperCase() !== "POST") return undefined;
  if (rootFields(write.fields).length > 0) return undefined;
  if ((body?.rpcMethods ?? []).length > 0 || body?.sql !== undefined) return undefined;
  if (body?.modelCall === true || body?.unread === true) return undefined;
  const raw = (write.path.split("?")[0] ?? "").split("/").filter((s) => s !== "");
  const last = raw[raw.length - 1];
  if (last === undefined) return undefined;
  const segment = meaningfulSegments(`/${last}`, values)[0];
  if (segment === undefined || !/^[A-Za-z_-]+$/.test(segment)) return undefined;
  const lower = segment.toLowerCase();
  if (values.some((v) => lower.length >= MIN_VALUE && v.includes(lower))) return undefined;
  const words = wordsOf(segment);
  const noun = words[words.length - 1];
  if (noun === undefined || !isPluralNoun(noun) || NOT_COLLECTIONS.includes(noun)) return undefined;
  if (words.some((w) => w === "dry" || READ_WORDS.includes(w) || READ_VERBS.includes(w))) {
    return undefined;
  }
  if (words.slice(0, -1).some((w) => isPlainWrite(w) || ENDING_WORDS.includes(w))) return undefined;
  return noun;
}

/**
 * Write verbs that, at a tool name's verb position, still do not pair with a collection: verbs for
 * a stateless change of what is sent (merge, resize, replace, apply), which a POST to a plural noun
 * can do without adding anything (the first review of Lane C2b).
 */
const TRANSFORM_VERBS: readonly string[] = ["merge", "resize", "replace", "apply"];

/**
 * True when a tool name's verb pairs with the collection sign: a plain write verb (not one that is
 * as often a noun, such as order, post, block, charge, book or tag, not "confirm", and not a
 * transform verb).
 */
function pairsWithCollection(verb: string): boolean {
  return isPlainWrite(verb) && !TRANSFORM_VERBS.includes(verb);
}

/** The source a sign comes from: the name, the description, the annotations, or the request. */
export function signSource(sign: string): "name" | "description" | "annotation" | "request" {
  const kind = sign.slice(0, sign.indexOf(":"));
  if (kind === "tool-name") return "name";
  if (kind === "description") return "description";
  if (kind === "annotation") return "annotation";
  return "request";
}

/**
 * The signs that a tool only reads: its name's verb position or its description's first word is a
 * read verb (or runs a report or a query), or its body is SQL that only reads.
 */
export function readSignals(tool: ToolFacts | undefined, body?: BodyFacts): string[] {
  const out: string[] = [];
  if (tool !== undefined) {
    const named = nameKind(tool.name);
    if (named?.kind === "read") out.push(`tool-name:${named.word}`);
    const described = descriptionKind(tool.description);
    if (described?.kind === "read") out.push(`description:${described.word}`);
  }
  if (body?.sql === "read") out.push("sql:read");
  return out;
}

/**
 * The judgement of a repeated place. A shape whose second copy changes nothing (`addressShape`,
 * `sameAgainShape`) reads Unclear. Otherwise (the lead's design call after the fourth check of
 * October 27) the repeat counts only when two different sources say the tool writes (its name, its
 * description, its annotations, the request) and nothing says it reads. A read sign wins: signs
 * both ways read Unclear. One source alone, or none, reads Unclear. Never SAFE. When the body is SQL
 * that writes, a "run a query" or "execute SQL" reading of the name or description is no read sign:
 * the statement says what the request does.
 */
export function judgeRepeat(input: {
  readonly tool: ToolFacts | undefined;
  readonly write: ShapedWrite;
  readonly digests: readonly (string | undefined)[];
  readonly body: BodyFacts | undefined;
  readonly values: readonly string[];
  /**
   * The request body's field names (`bodyShapeOf`), for `sameStateShape`'s test of new content.
   * Undefined when the scan kept no text of the request.
   */
  readonly bodyShape?: BodyShape | undefined;
}): { readonly shape?: NoSecondShape; readonly writeSignals: readonly string[] } {
  const { tool, write, digests, body, values, bodyShape } = input;
  const shape = addressShape(write, values, body) ?? sameAgainShape(write, digests, values);
  if (shape !== undefined) return { shape, writeSignals: [] };
  // The collection sign pairs only with a plain write verb at the name's verb position or with
  // stated labels (the first review of Lane C2b, Must fix 1 and 2): never with a description alone
  // ("Tags an image" posting to /v2/tags) and never with a noun-like head ("order_statuses"). When
  // it does not pair it is left out, unless it is the only sign (then it is named as that one sign).
  const all = writeSignals(tool, write, body, values);
  const pairs = all.some(
    (w) =>
      signSource(w) === "annotation" ||
      (w.startsWith("tool-name:") && pairsWithCollection(w.slice(w.indexOf(":") + 1))),
  );
  const writes = all.filter((w) => w !== COLLECTION_SIGN || pairs || all.length === 1);
  const runWord = (s: string): boolean =>
    RUN_VERBS.some((v) => thirdPerson(s.slice(s.indexOf(":") + 1)).includes(v));
  const reads = readSignals(tool, body).filter((s) => body?.sql !== "write" || !runWord(s));
  const word = (s: string | undefined): string => (s ?? "").slice((s ?? "").indexOf(":") + 1);
  if (writes.length > 0 && reads.length > 0) {
    return {
      shape: { why: "conflict", word: `${word(reads[0])} / ${word(writes[0])}` },
      writeSignals: [],
    };
  }
  if (reads.length > 0)
    return { shape: { why: "read-tool", word: word(reads[0]) }, writeSignals: [] };
  if (writes.length === 0) return { shape: { why: "no-write-signal" }, writeSignals: [] };
  // A request sign whose verb is the name's own verb is not independent (the sixth check of
  // October 27): merge_pdfs posting to /merge is one sign, not two.
  // The same for the description's verb (the seventh check): pdf_tool, "Merges the given PDFs",
  // posting to /merge is one sign.
  const ownVerbs = writes
    .filter((w) => w.startsWith("tool-name:") || w.startsWith("description:"))
    .map((w) => w.slice(w.indexOf(":") + 1));
  // The collection sign is a shape, not a verb, so it never echoes one (Lane C2b).
  const echoes = (sign: string): boolean =>
    signSource(sign) === "request" &&
    sign !== COLLECTION_SIGN &&
    ownVerbs.some((v) => sameVerb(requestVerb(sign), v));
  const sources = new Set(writes.filter((w) => !echoes(w)).map(signSource));
  if (sources.size < 2) {
    return { shape: { why: "one-sign", word: writes.join(", ") }, writeSignals: [] };
  }
  // Owner ruling 3 of October 29 (Lane SR): a repeat the signs would count still reads Unclear when
  // a second copy may change nothing because the tool sets a state, adds an existing thing to a
  // group, or takes a second step on an existing payment. Applied last, so it only ever turns a
  // would-be repeat into Unclear and never changes the reason of a tool that already reads Unclear.
  const settled = scanReadyShape({ tool, write, bodyShape, values });
  if (settled !== undefined) return { shape: settled, writeSignals: [] };
  return { writeSignals: writes };
}

/**
 * Verbs that set something to a state (owner ruling 3, October 29). Setting the same state again
 * (deactivating a deactivated campaign, moving a page to the parent it already has, publishing a
 * site with nothing new) may change nothing at a real service, so a repeat of a tool in this class
 * reads Unclear, never DUPLICATES, the way a delete or a cancel does. Matched in the tool's name at
 * its verb position, its description's first word (in any verb form), the first or last word of
 * the address's last part (camelCase, snake_case, kebab-case and dotted parts split, so
 * Iterable's `deactivateTriggered` reads "deactivate"), and the first or last word of a GraphQL
 * mutation's root field (`issueArchive`, `archiveIssue`).
 */
export const STATE_VERBS: readonly string[] = [
  "activate",
  "deactivate",
  "enable",
  "disable",
  "publish",
  "unpublish",
  "archive",
  "unarchive",
  "move",
  "assign",
  "unassign",
  "close",
  "reopen",
  "resolve",
  "approve",
  "mark",
  "set",
  "lock",
  "unlock",
  "pause",
  "resume",
];

/**
 * Objects that turn a state verb into a new effect when they follow it: publishing a message or
 * an event sends it (Pub/Sub, SNS); moving money or funds transfers them; "set up" a webhook, or
 * setting a reminder, an alarm or a timer, makes a new one. Read in the words after the verb.
 */
const NOT_A_STATE: Readonly<Record<string, readonly string[]>> = {
  publish: [
    "message",
    "messages",
    "event",
    "events",
    "notification",
    "notifications",
    "record",
    "records",
    "sms",
  ],
  move: [
    "money",
    "funds",
    "fund",
    "cash",
    "balance",
    "balances",
    "amount",
    "amounts",
    "payment",
    "payments",
    "credit",
    "credits",
    "tokens",
    "coins",
    "shares",
    "stock",
  ],
  set: ["up", "reminder", "reminders", "alarm", "alarms", "timer", "timers"],
};

/**
 * Verbs that mean something new happens: a create, a send, a booking, an order, a charge, a money
 * movement, a run. When the tool's own name or description, or the request's words, hold one, the
 * tool is not in the state class however else it reads: "do not let the class grow so broad that
 * obvious creates, sends, bookings, orders and charges stop counting" (owner ruling 3). "add",
 * "capture" and "submit" are here too: they leave this list only when the membership test or the
 * payment test below holds.
 */
const NEW_EFFECT_VERBS: readonly string[] = [
  "create",
  "insert",
  "new",
  "add",
  "post",
  "send",
  "email",
  "notify",
  "reply",
  "forward",
  "invite",
  "share",
  "book",
  "reserve",
  "schedule",
  "order",
  "place",
  "purchase",
  "buy",
  "sell",
  "trade",
  "checkout",
  "charge",
  "pay",
  "payout",
  "refund",
  "transfer",
  "deposit",
  "withdraw",
  "transact",
  "mint",
  "issue",
  "capture",
  "submit",
  "upload",
  "import",
  "register",
  "copy",
  "fork",
  "clone",
  "duplicate",
  "generate",
  "comment",
  "note",
  "record",
  "append",
  "push",
  "commit",
  "enqueue",
  "queue",
  "increment",
  "trigger",
  "run",
  "execute",
  "exec",
  "invoke",
  "launch",
  "deploy",
  "provision",
  "start",
  "restart",
  "rerun",
  "retry",
  "merge",
  "dial",
  "call",
];

/**
 * Things that already exist and can be added to a group: people (a member, a requester, a contact,
 * a watcher...) and references (a tag, a label, a project, an issue, a task, an asset, a product, a
 * suppressed address). "Add a requester to a group" adds one that exists; adding it again leaves
 * the group as it was. A comment, a note, a work log, a record, an activity, a list, an app or a
 * method is not here: adding one makes a new one each time.
 */
const MEMBER_OBJECTS: readonly string[] = [
  "member",
  "members",
  "user",
  "users",
  "requester",
  "requesters",
  "agent",
  "agents",
  "contact",
  "contacts",
  "subscriber",
  "subscribers",
  "recipient",
  "recipients",
  "watcher",
  "watchers",
  "assignee",
  "assignees",
  "reviewer",
  "reviewers",
  "collaborator",
  "collaborators",
  "participant",
  "participants",
  "follower",
  "followers",
  "tag",
  "tags",
  "label",
  "labels",
  "project",
  "projects",
  "issue",
  "issues",
  "task",
  "tasks",
  "asset",
  "assets",
  "product",
  "products",
  "suppression",
  "suppressions",
  "role",
  "roles",
  "group",
  "groups",
  "email",
  "emails",
  "account",
  "accounts",
];

/**
 * Members that need no "to <group>" to be a membership: being a watcher, a member, a follower or
 * a suppressed address is itself belonging to a group (Jira's add_watcher, Resend's
 * add-suppression). A POST to an address whose last word is one of the plurals is the same shape.
 */
const INHERENT_MEMBERS: readonly string[] = [
  "member",
  "members",
  "watcher",
  "watchers",
  "subscriber",
  "subscribers",
  "follower",
  "followers",
  "collaborator",
  "collaborators",
  "reviewer",
  "reviewers",
  "assignee",
  "assignees",
  "participant",
  "participants",
  "suppression",
  "suppressions",
];

/**
 * Plurals of references that an existing parent holds a list of (the second review of Lane SR):
 * an issue's labels, a contact's tags, a list's members. A POST to one under a parent named by its
 * id adds existing references to that list. Products, tasks, projects and issues are left out: a
 * POST of one of those under a parent is as often a new one.
 */
const REFERENCE_PLURALS: readonly string[] = [
  "labels",
  "tags",
  "members",
  "watchers",
  "subscribers",
  "contacts",
  "users",
  "assignees",
  "reviewers",
  "followers",
  "collaborators",
  "participants",
  "roles",
  "suppressions",
];

/**
 * Groups that count rather than hold: adding a product to a cart, an item to an order or a line to
 * an invoice adds one more each time. Never a membership.
 */
const COUNTED_GROUPS: readonly string[] = [
  "cart",
  "carts",
  "basket",
  "baskets",
  "order",
  "orders",
  "invoice",
  "invoices",
  "bill",
  "bills",
  "quote",
  "quotes",
  "checkout",
  "subscription",
  "subscriptions",
  "wallet",
  "balance",
];

/**
 * Words of a call or a meeting (the first review of Lane SR, Must fix 2): adding a participant to a
 * conference dials a new call, and adding someone to a meeting invites them again. When the tool's
 * name, its description's words after "add", or the address holds one, an "add" is never a
 * membership.
 */
const CALL_WORDS: readonly string[] = [
  "conference",
  "conferences",
  "call",
  "calls",
  "meeting",
  "meetings",
  "dial",
  "bridge",
];

/**
 * Field names that may sit beside the references in a membership request: the role or access the
 * member gets in the group (GitHub's team membership role). Compared lower case, underscores gone.
 */
const MEMBER_SETTINGS: readonly string[] = [
  "role",
  "roles",
  "permission",
  "permissions",
  "accesslevel",
  // The second review of Lane SR: a list member's subscription status (Mailchimp's status).
  "status",
];

/** Field names that name an existing person or account, beside the `MEMBER_OBJECTS` nouns. */
const REFERENCE_NOUNS: readonly string[] = [
  "email",
  "emails",
  "username",
  "usernames",
  "login",
  "logins",
  "account",
  "accounts",
  "symbol",
  "symbols",
  "emailaddress",
  "emailaddresses",
];

/**
 * True when a body field's last part names an existing thing rather than new content: an id, a
 * key or a reference (`user_id`, `tagIds`, `gid`, `ref`), a person by email or user name, or one of
 * the membership nouns (`project`, `issues`, `task`). Read on the field as sent, so `paid` is no id.
 */
function referenceField(field: string): boolean {
  const leaf = (field.slice(field.lastIndexOf(".") + 1) || field).replace(/^\$/, "");
  if (/^(ids?|keys?|refs?|uuids?|gids?)$/i.test(leaf)) return true;
  if (/[_-](ids?|keys?|refs?|uuids?|gids?)$/i.test(leaf)) return true;
  if (/[a-z0-9](Ids?|IDs?|Keys?|Refs?|Uuids?|Gids?)$/.test(leaf)) return true;
  const lower = leaf.replace(/[_-]/g, "").toLowerCase();
  // A person by email under another name: email_address, user_email, member_emails (the second
  // review of Lane SR).
  if (/(email|emails)$/.test(lower)) return true;
  return REFERENCE_NOUNS.includes(lower) || MEMBER_OBJECTS.includes(lower);
}

/** The body's fields without the wrappers (a field that only holds others: Asana's `data`). */
function leafFields(shape: BodyShape): string[] {
  return shape.fields.filter((f) => !shape.fields.some((g) => g.startsWith(`${f}.`)));
}

/**
 * Evidence that a membership names things that exist (the first review of Lane SR, Must fix 2): a
 * body whose every field (wrappers aside) is a reference or a member setting, with at least one
 * reference; or a body with no fields at all, when the address carries the group or the member by
 * an id or a value the scan put into the call (`/requester_groups/1/members/1`). The absence of a
 * known content field is not enough: "add a product" sent with a sku and an amount makes a product.
 */
function namesExisting(shape: BodyShape, path: string, values: readonly string[]): boolean {
  const leaves = leafFields(shape);
  if (leaves.length === 0) return addressNamesOne(path, values);
  const settings = (f: string) =>
    MEMBER_SETTINGS.includes(
      (f.slice(f.lastIndexOf(".") + 1) || f).replace(/[_-]/g, "").toLowerCase(),
    );
  return leaves.some(referenceField) && leaves.every((f) => referenceField(f) || settings(f));
}

/** True when a part of the address is an id, a value the scan put into the call, or its made-up name. */
function addressNamesOne(path: string, values: readonly string[]): boolean {
  return rawSegments(path).some((s) => idPart(s, values));
}

/** The decoded parts of an address, its query dropped. */
function rawSegments(path: string): string[] {
  return (path.split("?")[0] ?? "")
    .split("/")
    .filter((s) => s !== "")
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
}

/** An id-like part (a digit, a long value), a value the scan put into the call, or "retrysafe". */
function idPart(segment: string, values: readonly string[]): boolean {
  const lower = segment.toLowerCase();
  if (lower.includes("retrysafe") || idLike(segment)) return true;
  return values.some((v) => v === lower || (v.length >= MIN_VALUE && lower.includes(v)));
}

/**
 * Body field names that carry new content: a name, a title, a body, text, a comment, a message, a
 * description. A request that sends one makes something new (a list named "Done", a comment), so
 * "add" with one is a create, and a state verb with one also writes content (closing an issue with
 * a comment adds the comment again). Compared on the last part of a field name (data.name is
 * "name"), with case and underscores ignored (display_name is "displayname").
 */
const CONTENT_FIELDS: readonly string[] = [
  "name",
  "title",
  "body",
  "text",
  "content",
  "contents",
  "comment",
  "comments",
  "note",
  "notes",
  "message",
  "messages",
  "description",
  "summary",
  "subject",
  "html",
  "markdown",
  "caption",
  "displayname",
  "firstname",
  "lastname",
  "fullname",
  // The first review of Lane SR: the text fields of social posts and articles.
  "commentary",
  "post",
  "posts",
  "tweet",
  "headline",
  "excerpt",
  "story",
  "article",
  "reply",
  "prompt",
];

/**
 * For publish and unpublish, a status field is text too: Mastodon's status, the words of the post
 * (the first review of Lane SR). For other state verbs it is the state itself (closing a ticket by
 * setting its status), so it is not counted as content there.
 */
const PUBLISH_CONTENT_FIELDS: readonly string[] = ["status", "statuses"];

/** The most body fields a membership request may carry: adding an existing thing needs few. */
const MAX_MEMBER_FIELDS = 6;

/** The state verbs whose request carries the state's value, which a content field may be. */
const VALUE_STATE_VERBS: readonly string[] = ["set", "mark"];

/** Words skipped when looking for the object after a verb ("Adds one or more issues to a sprint"). */
const OBJECT_SKIP: readonly string[] = [
  ...OBJECT_STARTERS.filter((w) => w !== "new"),
  "or",
  "more",
  "specified",
  "given",
  "existing",
  "selected",
  "batch",
];

/** Payment nouns: a capture or a code submitted under one acts on a payment that exists. */
const PAYMENT_NOUNS: readonly string[] = [
  "payment",
  "payments",
  "charge",
  "charges",
  "intent",
  "intents",
  "authorization",
  "authorizations",
  "authorisation",
  "authorisations",
];

/** One place a verb was read: the verb and the words after it. */
interface VerbAt {
  readonly verb: string;
  readonly after: readonly string[];
}

/** The verbs of a tool's description: its first word in any verb form, and verbs joined by or/and. */
function descriptionVerbs(text: string): VerbAt[] {
  const words = text
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((w) => w !== "")
    .slice(0, 16);
  const known = (w: string | undefined): string | undefined =>
    w === undefined
      ? undefined
      : thirdPerson(w).find(
          (f) =>
            STATE_VERBS.includes(f) ||
            NEW_EFFECT_VERBS.includes(f) ||
            WRITE_VERBS.includes(f) ||
            READ_VERBS.includes(f),
        );
  const out: VerbAt[] = [];
  let at = 0;
  for (;;) {
    const verb = known(words[at]);
    if (verb === undefined) break;
    out.push({ verb, after: words.slice(at + 1) });
    if ((words[at + 1] === "or" || words[at + 1] === "and") && known(words[at + 2]) !== undefined) {
      at += 2;
      continue;
    }
    break;
  }
  return out;
}

/**
 * The places a tool or a request names its verb, for `sameStateShape`: the name's verb position,
 * the description's verbs (or, for a stored report, the description's first word as stored), the
 * first and last words of the address's last part (for a dotted part such as
 * `ActivityService.AddActivity`, of the part after the last dot), and the first, second and last
 * words of each GraphQL root field. Also every word of the address's last part and of the GraphQL
 * fields, for the new-effect test. A word that is a value the scan put into the call never counts.
 */
function verbPlaces(
  tool: ToolFacts | undefined,
  write: ShapedWrite,
  values: readonly string[],
  descriptionVerb: string | undefined,
): { own: VerbAt[]; request: VerbAt[]; requestWords: string[] } {
  const own: VerbAt[] = [];
  if (tool !== undefined) {
    const named = methodVerb(wordsOf(tool.name));
    if (named !== undefined) own.push(named);
    if (tool.description !== undefined) own.push(...descriptionVerbs(tool.description));
  }
  if (descriptionVerb !== undefined) own.push(...descriptionVerbs(descriptionVerb));
  const request: VerbAt[] = [];
  const requestWords: string[] = [];
  const fields = rootFields(write.fields).filter((f) => !values.includes(f.toLowerCase()));
  for (const field of fields) {
    const words = wordsOf(field);
    requestWords.push(...words);
    for (const i of [0, 1, words.length - 1]) {
      const verb = words[i];
      if (verb !== undefined) request.push({ verb, after: words.slice(i + 1) });
    }
  }
  if (fields.length === 0) {
    const segments = meaningfulSegments(write.path, values);
    const last = segments[segments.length - 1];
    if (last !== undefined) {
      const words = wordsOf(last.slice(last.lastIndexOf(".") + 1));
      requestWords.push(...words);
      const first = words[0];
      if (first !== undefined) request.push({ verb: first, after: words.slice(1) });
      const end = words[words.length - 1];
      if (end !== undefined && words.length > 1) request.push({ verb: end, after: [] });
    }
  }
  return { own, request, requestWords };
}

/** The leaves of a body's field names, lower case, underscores and dashes removed. */
function fieldLeaves(shape: BodyShape): string[] {
  return shape.fields.map((f) =>
    (f.slice(f.lastIndexOf(".") + 1) || f).replace(/^\$/, "").replace(/[_-]/g, "").toLowerCase(),
  );
}

/** True when the body carries a field of new content (`CONTENT_FIELDS`). */
const carriesContent = (shape: BodyShape): boolean =>
  fieldLeaves(shape).some((f) => CONTENT_FIELDS.includes(f));

/** True when the body could not be read as JSON, a form or GraphQL (an upload, plain text...). */
const unreadBody = (shape: BodyShape): boolean =>
  shape.kind === "other" || shape.kind === "unknown";

/**
 * "Add <an existing thing> to <a group>" (a membership), told from "add <new content>" (a create),
 * for the words after an "add". Membership needs all of:
 * - an object in `MEMBER_OBJECTS` among the first three words before "to", "into" or "as" (fillers
 *   such as "a", "one or more", "existing" skipped), with no "new" before it ("Adds a new tag" is a
 *   create);
 * - a group after "to", "into" or "as", or an object that is itself a membership (`INHERENT_MEMBERS`:
 *   a watcher, a member, a suppression);
 * - no counted group (a cart, an order, an invoice: each add is one more) anywhere after it.
 * The caller also checks the body (`carriesContent`, `MAX_MEMBER_FIELDS`): an existing thing is
 * named by its id, so a body with a name, a title or text makes something new (Trello's
 * add_list_to_board sends the new list's name).
 */
function membershipAfter(after: readonly string[]): "member" | "new" | "no" {
  const join = after.findIndex((w) => w === "to" || w === "into" || w === "as");
  const head = (join === -1 ? after : after.slice(0, join)).filter((w) => !OBJECT_SKIP.includes(w));
  if (head.slice(0, 3).includes("new")) return "new";
  const objectAt = head.slice(0, 3).findIndex((w) => MEMBER_OBJECTS.includes(w));
  if (objectAt === -1) return "no";
  const object = head[objectAt] ?? "";
  const group = join === -1 ? [] : after.slice(join + 1, join + 5);
  if (group.some((w) => COUNTED_GROUPS.includes(w))) return "no";
  return group.length > 0 || INHERENT_MEMBERS.includes(object) ? "member" : "no";
}

/**
 * True when the address shows an existing payment: a part naming a payment (payments, charges,
 * payment_intents...) followed by its id and then at least one more part, the action
 * (`/v1/payments/pay_1/capture`, `/v1/payments/pay_1/otp/submit`). A POST to `/payments` itself
 * makes a new payment, and a POST to a plural `captures` adds to a collection (Adyen's partial
 * captures, each one more money), so neither is a second step.
 */
function existingPayment(path: string, values: readonly string[]): boolean {
  const raw = rawSegments(path);
  const last = raw[raw.length - 1] ?? "";
  if (wordsOf(last).includes("captures")) return false;
  const at = raw.findIndex((s) => wordsOf(s).some((w) => PAYMENT_NOUNS.includes(w)));
  // The part after the payment noun must be its id (or a value the scan put there): a word such
  // as /payment/checkout/submit or /payments/batch/submit names no payment that exists (the first
  // review of Lane SR, Must fix 2).
  const id = raw[at + 1];
  return at !== -1 && at + 2 <= raw.length - 1 && id !== undefined && idPart(id, values);
}

/**
 * Owner ruling 3 of October 29: the shape of a repeat that may change nothing the second time
 * because the tool sets a state, adds an existing thing to a group, or takes a second step on an
 * existing payment. Undefined when none applies. `judgeRepeat` applies it to a repeat its signs
 * would count; the re-scorer applies it to a stored DUPLICATES finding.
 *
 * The verb places read (`verbPlaces`): the tool name's verb position; the description's first word
 * and any verb joined to it by "or" or "and" (not later words: "Submits the checkout and places the
 * order" is read as submit only); the first and last words of the address's last part; and the
 * first, second and last words of each GraphQL root field.
 *
 * - `payment-step`: "capture" or "submit" at a verb place, on an address that shows an existing
 *   payment by its id (`existingPayment`): Razorpay's capture_payment and submit_otp. A second
 *   capture or code is refused by the payment service. "submit" anywhere else (an order, a form,
 *   /payment/checkout/submit) is a new effect.
 * - `same-member`: "add" at a verb place whose words make a membership (`membershipAfter`), or a
 *   POST whose address ends in a membership plural (/watchers, /members, /suppressions), with a
 *   readable body of at most six fields that names existing things (`namesExisting`: references
 *   only, or no fields with the group or member in the address), no new content, no call or
 *   meeting (`CALL_WORDS`), and not a POST to another plural collection (/products).
 * - `same-state`: a verb of `STATE_VERBS` at a verb place, not followed by an object that makes it
 *   a new effect (`NOT_A_STATE`: publish a message, move money, set up a webhook), not posted to a
 *   plural collection (/statuses), with no new content in the body (except for set and mark, whose
 *   body is the value set; for publish, a status field is content).
 *
 * None applies when a new-effect verb (`NEW_EFFECT_VERBS`: create, send, book, order, charge,
 * dial, call...) stands at one of the verb places of the tool above, or anywhere in the address's
 * last part or a GraphQL field (a word as often a noun aside), apart from the "add", "capture" or
 * "submit" that the membership or payment test has explained, or when the body is an upload or
 * another body the scan could not read. Signs both ways (a state
 * verb in the address of a tool whose name says it updates) read Unclear: the lower-risk reading
 * (owner ruling, October 26). `descriptionVerb` is for a stored report, which keeps only the
 * description's first word as a sign.
 */
export function sameStateShape(input: {
  readonly tool: ToolFacts | undefined;
  readonly write: ShapedWrite;
  readonly bodyShape?: BodyShape | undefined;
  readonly values?: readonly string[];
  readonly descriptionVerb?: string | undefined;
}): NoSecondShape | undefined {
  const { tool, write, bodyShape } = input;
  const values = input.values ?? [];
  if (write.method.toUpperCase() === "DELETE") return undefined;
  if (bodyShape !== undefined && unreadBody(bodyShape)) return undefined;
  const { own, request, requestWords } = verbPlaces(tool, write, values, input.descriptionVerb);
  const places = [...own, ...request];
  const content = bodyShape !== undefined && carriesContent(bodyShape);
  // A POST to a plural collection (/products, /statuses) adds one more to it: a create, unless the
  // plural is a membership one (/members, /watchers, /suppressions). The first review of Lane SR.
  const collection = collectionWord(write, undefined, values);
  const toCollection = collection !== undefined && !INHERENT_MEMBERS.includes(collection);
  // For a membership, a plural of references right under an existing parent named by its id is the
  // parent's own list of members, not a collection of new things (the second review of Lane SR):
  // GitHub's /issues/1/labels, /contacts/c1/tags, Mailchimp's /lists/abc123/members. The body
  // test (`namesExisting`) still requires references and member settings only.
  const raw = rawSegments(write.path);
  const parent = raw[raw.length - 2];
  const parentNamed = parent !== undefined && idPart(parent, values);
  const memberList =
    collection !== undefined &&
    (INHERENT_MEMBERS.includes(collection) ||
      (REFERENCE_PLURALS.includes(collection) && parentNamed));
  const toCollectionForMember = collection !== undefined && !memberList;

  const payment =
    places.some((p) => p.verb === "capture" || p.verb === "submit") &&
    existingPayment(write.path, values);

  const lastWord = requestWords[requestWords.length - 1];
  const memberAddress =
    write.method.toUpperCase() === "POST" &&
    rootFields(write.fields).length === 0 &&
    lastWord !== undefined &&
    INHERENT_MEMBERS.includes(lastWord);
  // Every "add" is read: one that says "new" ("Adds a new tag to a task") makes it a create,
  // whatever the name says.
  const adds = places.filter((p) => p.verb === "add").map((p) => membershipAfter(p.after));
  // A call or a meeting anywhere in the tool's name, its description's words or the address: an add
  // there dials or invites (Twilio's conference participants).
  const callWords = [
    ...(tool === undefined ? [] : wordsOf(tool.name)),
    ...own.flatMap((p) => p.after),
    ...rawSegments(write.path).flatMap((s) => wordsOf(s)),
  ];
  const member =
    bodyShape !== undefined &&
    !content &&
    !toCollectionForMember &&
    !callWords.some((w) => CALL_WORDS.includes(w)) &&
    fieldLeaves(bodyShape).length <= MAX_MEMBER_FIELDS &&
    namesExisting(bodyShape, write.path, values) &&
    !adds.includes("new") &&
    (adds.includes("member") || memberAddress);

  // A state verb whose next word makes it a new effect ("publish a message") is a new effect, and
  // so is one followed by "new" ("Publishes a new version"), except set and mark, whose object is
  // the value they set ("Sets a new password" sets it).
  const notState = (p: VerbAt): boolean => {
    const next = p.after.find((w) => !OBJECT_SKIP.includes(w) || w === "up");
    if (next === "new") return !VALUE_STATE_VERBS.includes(p.verb);
    return next !== undefined && (NOT_A_STATE[p.verb] ?? []).includes(next);
  };
  const stateAt = places.filter((p) => STATE_VERBS.includes(p.verb) && !notState(p));
  const publishText =
    bodyShape !== undefined &&
    stateAt.some((p) => p.verb === "publish" || p.verb === "unpublish") &&
    fieldLeaves(bodyShape).some((f) => PUBLISH_CONTENT_FIELDS.includes(f));
  const state =
    stateAt.length > 0 &&
    !toCollection &&
    !publishText &&
    (!content || stateAt.every((p) => VALUE_STATE_VERBS.includes(p.verb)));

  // The new-effect test: any verb place of the tool, and every word of the request's last part.
  // On the request side a verb that is as often a noun (issue, order, comment, record, note...) is
  // no sign, as for the write signs: Jira's /sprint/{id}/issue names the issues, it issues nothing.
  const explained = (verb: string): boolean =>
    (verb === "add" && member) || ((verb === "capture" || verb === "submit") && payment);
  const fresh = [
    ...own.map((p) => (STATE_VERBS.includes(p.verb) && notState(p) ? "new" : p.verb)),
    ...request.filter((p) => STATE_VERBS.includes(p.verb) && notState(p)).map(() => "new"),
    ...requestWords.filter((w) => !NOUN_LIKE_VERBS.includes(w)),
  ].filter((v) => NEW_EFFECT_VERBS.includes(v) && !explained(v));
  if (fresh.length > 0) return undefined;

  if (payment) {
    const word = places.find((p) => p.verb === "capture" || p.verb === "submit")?.verb;
    return { why: "payment-step", ...(word === undefined ? {} : { word }) };
  }
  if (member) return { why: "same-member", word: "add" };
  if (state) return { why: "same-state", word: stateAt[0]?.verb ?? "" };
  return undefined;
}

/**
 * The last words of an address that name something worked out, not stored (the first review of
 * Lane SR, the lead's call): ElevenLabs' /v1/music/plan works out a composition plan.
 */
const COMPUTED_WORDS: readonly string[] = [
  "plan",
  "simulation",
  "calculation",
  "forecast",
  "projection",
];

/** Description verbs that say a tool works something out. */
const COMPUTE_VERBS: readonly string[] = [
  "compute",
  "calculate",
  "plan",
  "analyze",
  "analyse",
  "simulate",
  "forecast",
  "estimate",
  "project",
];

/**
 * A POST that works something out and stores nothing (the first review of Lane SR, the lead's
 * call): the address's last part ends in plan, simulation, calculation, forecast or projection
 * (singular: a plural is a collection), and the tool's own labels say it is read-only, or its
 * description starts with a verb that works something out (computes, calculates, plans,
 * analyzes, simulates, forecasts, estimates). ElevenLabs' create_composition_plan, labelled
 * read-only, posting to /v1/music/plan. A tool whose name says it creates a plan but whose labels
 * and description say nothing more keeps its repeat: a stored plan is a thing made twice.
 */
function computedShape(input: {
  readonly tool: ToolFacts | undefined;
  readonly write: ShapedWrite;
  readonly values?: readonly string[];
  readonly descriptionVerb?: string | undefined;
}): NoSecondShape | undefined {
  const { tool, write } = input;
  if (write.method.toUpperCase() !== "POST" || rootFields(write.fields).length > 0)
    return undefined;
  const segments = meaningfulSegments(write.path, input.values ?? []);
  const last = segments[segments.length - 1];
  if (last === undefined) return undefined;
  const words = wordsOf(last.slice(last.lastIndexOf(".") + 1));
  const end = words[words.length - 1];
  if (end === undefined || !COMPUTED_WORDS.includes(end)) return undefined;
  if (words.some((w) => NEW_EFFECT_VERBS.includes(w) && !NOUN_LIKE_VERBS.includes(w))) {
    return undefined;
  }
  const readOnly = tool?.annotations?.readOnlyHint === true;
  const firstWord = (text: string | undefined) =>
    (text ?? "")
      .toLowerCase()
      .split(/[^a-z]+/)
      .find((w) => w !== "");
  const computes = [firstWord(tool?.description), firstWord(input.descriptionVerb)].some(
    (w) => w !== undefined && thirdPerson(w).some((f) => COMPUTE_VERBS.includes(f)),
  );
  return readOnly || computes ? { why: "computed", word: end } : undefined;
}

/**
 * Things a real service keeps unique by a name, a code, an email, a key or an address (the first
 * review of Lane SR, Must fix 3, the lead's call): a second create with the same one is refused, so
 * the repeat may change nothing. The stand-in accepts duplicates, so the scan cannot see the
 * refusal. Each maps to the field names that can make it unique: a customer or a contact is unique
 * only by email, a project only by its slug or key, a webhook only by its address. "group" and
 * "list" are left out: many services take two of one name.
 */
const UNIQUE_OBJECTS: Readonly<Record<string, readonly string[]>> = {
  category: ["name", "slug"],
  brand: ["name", "slug"],
  attribute: ["name", "slug"],
  term: ["name", "slug"],
  tag: ["name", "slug"],
  label: ["name"],
  coupon: ["code"],
  customer: ["email"],
  contact: ["email"],
  property: ["name", "key"],
  datasource: ["name", "uid"],
  folder: ["name", "title", "uid"],
  team: ["name", "slug"],
  project: ["slug", "key"],
  webhook: ["url"],
  domain: ["name", "domain"],
};

/**
 * Objects that are never unique by name at a real service: each create makes a new one. A name
 * that holds one of these words is never in the unique-create class, whatever else it holds.
 */
const NEVER_UNIQUE: readonly string[] = [
  "order",
  "payment",
  "charge",
  "message",
  "email",
  "issue",
  "ticket",
  "comment",
  "note",
  "record",
  "deal",
  "incident",
  "booking",
  "droplet",
  "pipeline",
  "invoice",
  "event",
  "refund",
  "transfer",
  "payout",
  "subscription",
  "key",
  "token",
  "session",
  "file",
  "upload",
  "run",
  "job",
];

/** Fields that carry money or an amount: a create with one is never a registry entry. */
const AMOUNT_FIELDS: readonly string[] = [
  "amount",
  "price",
  "unitprice",
  "quantity",
  "qty",
  "total",
  "currency",
];

/** The most fields beside the unique one that a registry create may carry. */
const MAX_UNIQUE_OTHERS = 4;

/** The singular of a plural noun the simple way (categories, labels, properties). */
function singular(word: string): string {
  if (word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.endsWith("ses")) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/**
 * A create a real service refuses the second time because a unique field repeats (the first review
 * of Lane SR, Must fix 3, the lead's call). All of:
 * - a POST, with no GraphQL operation;
 * - the tool's name at its verb position says create, add or new, and its object (the words after
 *   the verb, up to for, in, to, from, with or by) ends in a noun of `UNIQUE_OBJECTS` ("data
 *   source" read as one word), with no word of `NEVER_UNIQUE` in it;
 * - a body the scan could read, holding a top-level field that makes that object unique (a
 *   category's name, a coupon's code, a customer's email, a project's slug), or one inside a single
 *   wrapper named data, input, attributes or the object itself;
 * - at most four other fields (wrappers aside), none of them new content such as a body, text or a
 *   message (`CONTENT_FIELDS` other than name, title and description) and none an amount.
 * The cost, a Limit on the limits pages: a service that does take two of one name (Asana's tags)
 * reads unclear for such a create.
 */
function uniqueCreateShape(input: {
  readonly tool: ToolFacts | undefined;
  readonly write: ShapedWrite;
  readonly bodyShape?: BodyShape | undefined;
}): NoSecondShape | undefined {
  const { tool, write, bodyShape } = input;
  if (tool === undefined || bodyShape === undefined) return undefined;
  if (write.method.toUpperCase() !== "POST" || rootFields(write.fields).length > 0)
    return undefined;
  if (bodyShape.kind !== "json" && bodyShape.kind !== "form") return undefined;
  const named = methodVerb(wordsOf(tool.name));
  if (named === undefined || !["create", "add", "new"].includes(named.verb)) return undefined;
  const stop = named.after.findIndex((w) => ["for", "in", "to", "from", "with", "by"].includes(w));
  const phrase = (stop === -1 ? named.after : named.after.slice(0, stop)).map(singular);
  if (phrase.some((w) => NEVER_UNIQUE.includes(w))) return undefined;
  const lastTwo = phrase.slice(-2).join("");
  const object =
    UNIQUE_OBJECTS[lastTwo] !== undefined ? lastTwo : (phrase[phrase.length - 1] ?? "");
  const uniqueBy = UNIQUE_OBJECTS[object];
  if (uniqueBy === undefined) return undefined;
  const wrappers = ["data", "input", "attributes", object];
  const norm = (f: string) => f.replace(/[_-]/g, "").toLowerCase();
  const unique = bodyShape.fields.find((f) => {
    const parts = f.split(".");
    if (parts.length === 1) return uniqueBy.includes(norm(f));
    return (
      parts.length === 2 &&
      wrappers.includes(norm(parts[0] ?? "")) &&
      uniqueBy.includes(norm(parts[1] ?? ""))
    );
  });
  if (unique === undefined) return undefined;
  const others = leafFields(bodyShape).filter((f) => f !== unique);
  if (others.length > MAX_UNIQUE_OTHERS) return undefined;
  const leafOf = (f: string) => norm(f.slice(f.lastIndexOf(".") + 1) || f);
  const allowedText = ["name", "title", "description", "displayname"];
  if (
    others.some((f) => {
      const leaf = leafOf(f);
      return (
        (CONTENT_FIELDS.includes(leaf) && !allowedText.includes(leaf)) ||
        AMOUNT_FIELDS.includes(leaf)
      );
    })
  ) {
    return undefined;
  }
  return { why: "unique-create", word: leafOf(unique) };
}

/**
 * The scan-ready class (owner ruling 3 of October 29, and its first review): `sameStateShape`, then
 * `computedShape`, then `uniqueCreateShape`. `judgeRepeat` applies it last, to a repeat its signs
 * would count; the re-scorer applies it to a stored DUPLICATES finding.
 */
export function scanReadyShape(input: {
  readonly tool: ToolFacts | undefined;
  readonly write: ShapedWrite;
  readonly bodyShape?: BodyShape | undefined;
  readonly values?: readonly string[];
  readonly descriptionVerb?: string | undefined;
}): NoSecondShape | undefined {
  return sameStateShape(input) ?? computedShape(input) ?? uniqueCreateShape(input);
}

/** The most field names one body shape keeps, and the longest name kept. */
export const MAX_SHAPE_FIELDS = 30;
export const MAX_FIELD_NAME = 40;

/** What kind of body a write carried. */
export type BodyKind = "json" | "form" | "graphql" | "empty" | "other" | "unknown";

/** A request body's shape: field names only, never a value. */
export interface BodyShape {
  readonly kind: BodyKind;
  readonly fields: readonly string[];
}

/**
 * Every value in a call's arguments as lower-case text (strings, numbers and booleans, eight levels
 * deep, at most 200 of them): no address word and no body field name may hold one.
 */
export function argumentValues(args: unknown): string[] {
  const out = new Set<string>();
  const walk = (value: unknown, depth: number): void => {
    if (out.size >= 200 || depth > 8) return;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      const v = String(value).trim().toLowerCase();
      if (v !== "") out.add(v.slice(0, 200));
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    if (typeof value === "object" && value !== null) {
      for (const item of Object.values(value)) walk(item, depth + 1);
    }
  };
  walk(args, 0);
  return [...out];
}

/**
 * True when a body's field name may go into a report: a plain name (letters, digits, `_ - $`, not
 * starting with a digit or a dash), at most 40 characters, that holds no value the scan put into
 * the call (`values`, lower case: equal to one, or holding one of four characters or more), and
 * does not look like an id, an email address or a number (three digits in a row, an @, a long hex
 * run, a prefixed id such as cus_N2kX9b).
 */
export function keepFieldName(name: string, values: readonly string[]): boolean {
  if (name === "" || name.length > MAX_FIELD_NAME) return false;
  if (!/^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(name)) return false;
  const lower = name.toLowerCase();
  if (/\d{3,}/.test(name)) return false;
  if (/^[0-9a-f-]{12,}$/i.test(name)) return false;
  if (/^[A-Za-z]{1,8}_[A-Za-z0-9]{6,}$/.test(name) && /\d/.test(name)) return false;
  if (/^[A-Za-z0-9]{16,}$/.test(name) && /\d/.test(name)) return false;
  return !values.some((v) => v === lower || (v.length >= MIN_VALUE && lower.includes(v)));
}

/** Sorted, unique, capped field names. */
function shapeFields(names: Iterable<string>): string[] {
  return [...new Set(names)].sort().slice(0, MAX_SHAPE_FIELDS);
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The shape of a request body (field names only), from the body text and, for a GraphQL request,
 * its root fields. JSON: the top-level keys, and one level below as parent.child; an array of
 * objects gives its objects' keys. Form-encoded: its keys (a bracketed key, metadata[order], as
 * metadata.order). GraphQL: the root fields and each variable as `$name`. Every name goes through
 * `keepFieldName` (a nested name only when both parts pass). The text is never returned.
 */
export function bodyShapeOf(
  body: string,
  values: readonly string[],
  graphqlFields?: readonly string[],
): BodyShape {
  const trimmed = body.trim();
  if (trimmed === "") return { kind: "empty", fields: [] };
  const keep = (n: string): boolean => keepFieldName(n, values);
  let parsed: unknown;
  let json = true;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    json = false;
  }
  if (json) {
    if (isObj(parsed) && typeof parsed.query === "string" && graphqlFields !== undefined) {
      const names: string[] = graphqlFields.filter(keep);
      if (isObj(parsed.variables)) {
        for (const v of Object.keys(parsed.variables)) if (keep(v)) names.push(`$${v}`);
      }
      return { kind: "graphql", fields: shapeFields(names) };
    }
    const names: string[] = [];
    const objects = isObj(parsed)
      ? [parsed]
      : Array.isArray(parsed)
        ? parsed.filter(isObj).slice(0, 20)
        : [];
    for (const obj of objects) {
      for (const [key, value] of Object.entries(obj)) {
        if (!keep(key)) continue;
        names.push(key);
        if (!isObj(value)) continue;
        for (const child of Object.keys(value)) {
          const dotted = `${key}.${child}`;
          if (keep(child) && dotted.length <= MAX_FIELD_NAME) names.push(dotted);
        }
      }
    }
    return { kind: "json", fields: shapeFields(names) };
  }
  if (/^[^=&\s]+=[^&\s]*(&[^=&\s]+=[^&\s]*)*$/.test(trimmed)) {
    const names: string[] = [];
    for (const pair of trimmed.split("&")) {
      const raw = pair.slice(0, pair.indexOf("="));
      let key = raw;
      try {
        key = decodeURIComponent(raw.replace(/\+/g, " "));
      } catch {
        // kept as sent
      }
      const parts = key
        .replace(/\[([^\]]*)\]/g, (_m, inner: string) => `.${inner}`)
        .split(".")
        .filter((p) => p !== "");
      const [parent, child] = parts;
      if (parent === undefined || !keep(parent)) continue;
      names.push(parent);
      if (child !== undefined && keep(child) && `${parent}.${child}`.length <= MAX_FIELD_NAME) {
        names.push(`${parent}.${child}`);
      }
    }
    return { kind: "form", fields: shapeFields(names) };
  }
  return { kind: "other", fields: [] };
}

/** The body of a write's kept text (its path and query, a line break, then the body). */
export function bodyOf(text: string): string {
  const end = text.indexOf("\n");
  return end === -1 ? "" : text.slice(end + 1);
}

/** The plain words for why a repeated write could change nothing the second time. */
export function noSecondWords(shape: NoSecondShape): string {
  const word = shape.word === undefined ? "" : ` (the word "${shape.word}")`;
  switch (shape.why) {
    case "read-address":
      return `its address names a check or a lookup${word}, which changes nothing`;
    case "removal":
      return "it deletes something, and deleting the same thing again changes nothing";
    case "same-again":
      return "it set the same thing to the same value again, with the same request both times";
    case "not-compared":
      return "it is an update, and the scan could not compare the two requests to tell whether the second one changed anything";
    case "ending":
      return `it ends or removes something${word}, and a real service refuses or ignores a second one`;
    case "graphql-unread":
      return "the scan could not read which GraphQL operation it was, so it cannot tell a read from a change";
    case "read-method":
      return `it calls a method that reads${word}, which changes nothing`;
    case "read-tool":
      return `the tool or its request says it only reads${word}, and nothing about it or the request says it changes anything`;
    case "no-write-signal":
      return "the scan could not tell that this request changes anything: nothing in the tool's name, description or labels, or in the request, says it writes";
    case "one-sign":
      return `only one thing says it writes (${shape.word ?? "one sign"}), and the scan needs two that agree (the tool's name, its description, its labels, the request) to tell that this request changes anything`;
    case "conflict": {
      const [read, wrote] = (shape.word ?? " / ").split(" / ");
      return `the tool or its request says it reads ("${read}") while something else says it writes ("${wrote}"), so the scan cannot tell that this request changes anything`;
    }
    case "same-state":
      return `it sets something to a state${word}, and setting the same state again may change nothing at a real service`;
    case "same-member":
      return `it adds something that already exists to a group${word}, and adding the same one again may change nothing at a real service`;
    case "payment-step":
      return `it takes a step on a payment that already exists${word}, and a payment service refuses or ignores the same step a second time`;
    case "computed":
      return `it works something out${word} and the tool says it stores nothing, so a second one may change nothing at a real service`;
    case "unique-create": {
      const field = shape.word === undefined ? "name" : shape.word;
      return `it creates something a real service keeps unique by its ${field}, and a real service may refuse a second one with the same ${field}, so the repeat may change nothing`;
    }
  }
}
