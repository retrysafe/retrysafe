/**
 * The behaviour rule (owner ruling, October 25, ruling four, as the lead read it on October 26
 * after the Lane C review): each place a server writes to is judged by how the server uses it
 * during the scan. Evidence decides only when it is unambiguous; any conflict or thinness reads
 * Unclear, naming the place, so the dangerous direction (a false SAFE) stays closed.
 *
 * The unit judged is a place: the method, host and path of a write (and, for a GraphQL mutation,
 * its root fields), so that usage reports sent to the same host as real actions are told apart.
 *
 * Four roles, for a write a tool made:
 * - `action`: its repeats count.
 * - `background`: set aside, never counted as a repeat. But a place set aside this way may still
 *   be a real action (a tool wrongly labelled read-only, two tools sharing one charge path), so
 *   if it repeats, the tool reads Unclear, never SAFE and never DUPLICATES (the harness and the
 *   reporter apply that).
 * - `unclear`: the tool reads Unclear if it wrote there at all.
 * - `ignored`: start-up traffic. Never counted, never Unclear. That is a write made before the
 *   run's first tool call, and a write made before the first tool call of a later server session
 *   (each start of the server) but only at a place that also got a start-up write in the run's
 *   first session (a server that pings at every start). Any other write with no call in flight
 *   reads `unclear` (a queued job, an action done late, or a job replayed at restart from a durable
 *   queue at a place first reached after a call).
 *
 * Counted places (a known provider host, the stand-in's own hosts, an address in the server's
 * settings, flags or files, or one the scan put into a tool's arguments) are action places unless
 * the run shows background evidence there; then they are `background`, never dropped silently.
 * Places on no list need positive evidence to be a tool's own. In both, a place several tools
 * write to is a tool's own when the request's own address (path or query, not only the body) was
 * built from that call's arguments (a generic "execute" tool that takes the path).
 *
 * Pure functions only: the harness feeds them what it recorded, and the rescorer feeds them what a
 * stored report holds.
 */

/** Where a write was in the run: outside any tool call, or during a call of a tool. */
export interface WriteDuring {
  readonly tool: string;
  /** `read`: a tool that says it is read-only, called once plainly to compare against. */
  readonly kind: "read" | "write";
  /**
   * True when the write carried a value the scan put into that call's arguments (its path, query
   * or body). Null when that cannot be told: the call had no value long enough to recognise, or
   * the record does not say.
   */
  readonly content: boolean | null;
  /** The same, for the request's address only (path and query, not the body). */
  readonly addressContent?: boolean | null;
  /** How the server answered that call: ok, error, or not seen (lost, or unknown). */
  readonly answer: "ok" | "error" | null;
}

/** One write as the behaviour rule sees it. */
export interface TrafficWrite {
  /** `endpointKey` of the write. */
  readonly endpoint: string;
  readonly host: string;
  readonly method: string;
  readonly path: string;
  /** True for a counted host (see the file comment). */
  readonly countedHost: boolean;
  /** True for a known provider API host (the known-services list and our profiles). Kept for reports; it no longer changes a judgement. */
  readonly listedHost?: boolean;
  /** Null: at start, between calls or after the last one, with no tool call in flight. */
  readonly during: WriteDuring | null;
  /** True for a write made before the run's first tool call (the server's start). */
  readonly beforeAnyCall?: boolean;
  /**
   * True for a write with no call in flight made before the first tool call of the server session
   * that was running (each start of the server).
   */
  readonly sessionStart?: boolean;
  /** True for a write made in the run's first server session, before its first tool call. */
  readonly firstSession?: boolean;
}

/** The tools that were called in the run, and the writes recorded. */
export interface TrafficEvidence {
  readonly calledTools: readonly { readonly name: string; readonly kind: "read" | "write" }[];
  readonly writes: readonly TrafficWrite[];
}

export type EndpointRole = "action" | "background" | "unclear" | "ignored";

/**
 * When a write was made: during a tool call (`call`), before the run's first tool call (`start`),
 * before the first tool call of a later server session (`restart`), or at any other time with no
 * call in flight (`later`: between calls, after a reply, after the last call).
 */
export type WriteTime = "call" | "start" | "restart" | "later";

/**
 * Why a place has its role.
 * - `listed`: a counted place with no background evidence there.
 * - `own-path`: several tools write there, and this tool's requests built their address from its
 *   call's arguments.
 * - `start`: the server also writes there with no call in flight, at start.
 * - `after-reply`: written with no call in flight, at a place the server did not write to at start
 *   (an action done after the answer, or a timer).
 * - `read-tool`: written during a plain call of a read-only tool.
 * - `every-tool`: written during calls of every tool the scan called (at a counted host too), or
 *   of two or more tools with none of those writes carrying its call's content (a usage report).
 *   At a counted host, any place two or more tools share is set aside (`every-tool` or `shared`)
 *   unless the request's address was built from the call (`own-path`).
 * - `elsewhere`: a write with no call in flight (beyond a first start's per-place count), or one
 *   set aside, made after a tool's plain call left no effect. Said of that tool only as "the scan cannot say it did nothing".
 * - `shared`: written during calls of several tools, and not this tool's own by its address.
 * - `own-content`: a host on no list written only during this tool's calls, each write carrying
 *   the call's content.
 * - `thin`: no call of another tool to compare against.
 * - `no-content`: a write there did not carry this call's content.
 * - `failed`: the server answered every call that wrote there with an error, or no answer was seen.
 * - `changed`: the role this place had while the tool was tested is not its role at the end.
 * - `not-a-host`: the address was not a plain host name (the stand-in records such a host header
 *   under the reserved `.invalid` name); it is never judged by behaviour.
 */
export type RoleWhy =
  | "listed"
  | "own-path"
  | "start"
  | "after-reply"
  | "read-tool"
  | "every-tool"
  | "shared"
  | "own-content"
  | "thin"
  | "no-content"
  | "failed"
  | "changed"
  | "elsewhere"
  | "not-a-host";

export interface EndpointJudgement {
  readonly role: EndpointRole;
  readonly why: RoleWhy;
}

/** The key an endpoint is judged by: "POST api.example.com/v1/x", plus " [fields]" for GraphQL. */
export function endpointKey(write: {
  readonly method?: string | undefined;
  readonly host?: string | undefined;
  readonly path?: string | undefined;
  readonly fields?: string | undefined;
}): string {
  const method = (write.method ?? "POST").toUpperCase();
  const host = write.host ?? "an unnamed address";
  const path = (write.path ?? "/").split("?")[0]?.slice(0, 120) ?? "/";
  const fields =
    write.fields === undefined || write.fields === "" ? "" : ` [${write.fields.slice(0, 120)}]`;
  return `${method} ${host}${path}${fields}`;
}

interface EndpointFacts {
  readonly host: string;
  readonly countedHost: boolean;
  /** Written with no call in flight before the run's first tool call. */
  readonly start: boolean;
  /** Written with no call in flight in the run's first server session, before its first call. */
  readonly firstStart: boolean;
  readonly readTool: boolean;
  /** The tools whose calls wrote here. */
  readonly tools: ReadonlySet<string>;
  /** In-call writes. */
  readonly inCall: readonly TrafficWrite[];
}

/** The judgement of every place in a run, for any tool. */
export interface TrafficJudgement {
  /**
   * The role of `endpoint` for a write `tool` made: during one of its calls (`call`, the
   * default), before the run's first call (`start`), before the first call of a later server
   * session (`restart`), or later with no call in flight (`later`).
   */
  roleFor(tool: string, endpoint: string, when?: WriteTime): EndpointJudgement;
  /** True when the scan called no tool apart from `tool`: nothing to compare its writes against. */
  thinFor(tool: string): boolean;
  /** How many tools' calls wrote to `endpoint` in the run. */
  toolsAt(endpoint: string): number;
}

const isInvalidHost = (host: string): boolean => host === "invalid" || host.endsWith(".invalid");

/**
 * Applies the behaviour rule to what a run recorded. Deterministic; the same evidence always gives
 * the same judgement.
 */
export function judgeTraffic(evidence: TrafficEvidence): TrafficJudgement {
  const called = [...new Set(evidence.calledTools.map((t) => t.name))];
  const facts = new Map<string, EndpointFacts>();
  const byEndpoint = new Map<string, TrafficWrite[]>();
  for (const w of evidence.writes) {
    const list = byEndpoint.get(w.endpoint);
    if (list === undefined) byEndpoint.set(w.endpoint, [w]);
    else list.push(w);
  }
  for (const [endpoint, writes] of byEndpoint) {
    const tools = new Set<string>();
    for (const w of writes) if (w.during !== null) tools.add(w.during.tool);
    facts.set(endpoint, {
      host: writes[0]?.host ?? "",
      // An endpoint is one host; a write the scan counts makes the host counted.
      countedHost: writes.some((w) => w.countedHost),
      start: writes.some((w) => w.during === null && w.beforeAnyCall === true),
      firstStart: writes.some(
        (w) => w.during === null && (w.firstSession ?? w.beforeAnyCall) === true,
      ),
      readTool: writes.some((w) => w.during?.kind === "read"),
      tools,
      inCall: writes.filter((w) => w.during !== null),
    });
  }
  const everyTool = (f: EndpointFacts): boolean =>
    called.length >= 2 && called.every((name) => f.tools.has(name));
  const thinFor = (tool: string): boolean => !called.some((name) => name !== tool);
  const mineAt = (f: EndpointFacts, tool: string): TrafficWrite[] =>
    f.inCall.filter((w) => w.during?.tool === tool);
  /** Every write this tool made here built its address from the call's arguments. */
  const ownPath = (f: EndpointFacts, tool: string): boolean => {
    const mine = mineAt(f, tool);
    return mine.length > 0 && mine.every((w) => w.during?.addressContent === true);
  };

  return {
    thinFor,
    toolsAt: (endpoint: string): number => facts.get(endpoint)?.tools.size ?? 0,
    roleFor(tool: string, endpoint: string, when: WriteTime = "call"): EndpointJudgement {
      const f = facts.get(endpoint);
      if (f === undefined) return { role: "unclear", why: "thin" };
      // A host header that was not a plain host name: never judged by behaviour.
      if (!f.countedHost && isInvalidHost(f.host)) return { role: "unclear", why: "not-a-host" };
      // Start-up traffic is set aside. A write with no call in flight at any other time may be an
      // action done after the answer, or a queued job that runs again after each retry: the scan
      // cannot tell, even where the server also wrote at start.
      if (when === "start") return { role: "ignored", why: "start" };
      // A later session's start is start-up traffic only at a place the server also wrote to in
      // the run's first session, and only as many writes there as the first start made (the
      // caller turns the extra ones into `later`, see `excessStartWrites`): a job replayed at
      // restart from a durable queue cannot hide there.
      if (when === "restart" && f.firstStart) return { role: "ignored", why: "start" };
      if (when !== "call") return { role: "unclear", why: "after-reply" };
      if (f.start) return { role: "background", why: "start" };
      if (f.readTool) return { role: "background", why: "read-tool" };
      const several = f.tools.size >= 2;
      if (several && ownPath(f, tool)) return { role: "action", why: "own-path" };
      const contentFree = f.inCall.every((w) => w.during?.content === false);
      if (f.countedHost) {
        if (!several) return { role: "action", why: "listed" };
        // A place several tools write to is set aside, at a known host too, unless this tool's
        // own address was built from its call (above). A usage event with the call's arguments,
        // sent to an analytics service by every write tool, looks just like two payment tools on
        // one create path, so the scan cannot tell them apart. The repeat there reads Unclear,
        // never DUPLICATES.
        return {
          role: "background",
          why: everyTool(f) || contentFree ? "every-tool" : "shared",
        };
      }
      if (everyTool(f) || (several && contentFree))
        return { role: "background", why: "every-tool" };
      if (several) return { role: "unclear", why: "shared" };
      if (thinFor(tool)) return { role: "unclear", why: "thin" };
      const mine = mineAt(f, tool);
      if (mine.length === 0 || !mine.every((w) => w.during?.content === true)) {
        return { role: "unclear", why: "no-content" };
      }
      if (!mine.some((w) => w.during?.answer === "ok")) return { role: "unclear", why: "failed" };
      return { role: "action", why: "own-content" };
    },
  };
}

/** A write with no call in flight, as `excessStartWrites` reads it. */
export interface StartWriteRecord {
  readonly id: string;
  readonly endpoint: string;
  /** The server session whose start the write fell in (0 is the run's first), when it did. */
  readonly session: number | undefined;
  /** Milliseconds since the epoch; writes are taken in this order within a session and place. */
  readonly atMs: number;
}

/**
 * The writes made at a later server start (session 1 or later) that go beyond what the run's first
 * start (session 0) made at the same place. A server that pings once at every start makes the same
 * number of writes at each start; a job replayed at restart makes more, and those extra writes
 * cannot be told from the action happening again, so the caller reads them as Unclear. Writes
 * with no session, and the first session's own writes, are never in the result.
 */
export function excessStartWrites(records: readonly StartWriteRecord[]): Set<string> {
  const first = new Map<string, number>();
  for (const r of records) {
    if (r.session === 0) first.set(r.endpoint, (first.get(r.endpoint) ?? 0) + 1);
  }
  const sorted = records
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => r.session !== undefined && r.session >= 1)
    .sort((a, b) => a.r.atMs - b.r.atMs || a.i - b.i);
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const { r } of sorted) {
    const key = `${r.session} ${r.endpoint}`;
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    if (n >= (first.get(r.endpoint) ?? 0)) out.add(r.id);
  }
  return out;
}

/** The most values taken from one call's arguments, and the shortest that counts as content. */
const MAX_NEEDLES = 60;
const MIN_NEEDLE = 4;
const MAX_NEEDLE = 200;

/**
 * The values the scan put into a call's arguments that are long enough to recognise in a request:
 * every string (trimmed, at least four characters), lower case, at most 60 of them, eight levels
 * deep. Numbers and booleans are left out: "1" or "true" is in almost any request.
 */
export function contentNeedles(args: unknown): string[] {
  const out = new Set<string>();
  const walk = (value: unknown, depth: number): void => {
    if (out.size >= MAX_NEEDLES || depth > 8) return;
    if (typeof value === "string") {
      const v = value.trim().toLowerCase();
      if (v.length >= MIN_NEEDLE) out.add(v.slice(0, MAX_NEEDLE));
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

/** `text` with form and URL encoding undone, when it decodes. */
function decoded(text: string): string {
  try {
    return decodeURIComponent(text.replace(/\+/g, " "));
  } catch {
    return text;
  }
}

/**
 * True when `text` (a request's path, query and body) holds one of `needles`, as sent, with URL or
 * form encoding undone, or with JSON's escaped slashes undone. Case does not matter.
 */
export function textCarries(text: string, needles: readonly string[]): boolean {
  if (needles.length === 0 || text === "") return false;
  const lower = text.toLowerCase();
  const forms = [lower, decoded(lower), lower.replace(/\\\//g, "/")];
  return needles.some((n) => forms.some((f) => f.includes(n)));
}

/**
 * The address part (path and query) of a write's kept text, which is the path and query, a line
 * break, then the body.
 */
export function addressOf(text: string): string {
  const end = text.indexOf("\n");
  return end === -1 ? text : text.slice(0, end);
}

/** One tool call's span in time, for telling which call a write belongs to. */
export interface CallSpan {
  readonly tool: string;
  readonly startMs: number;
  /** Null while the server has not finished with it. */
  readonly endMs: number | null;
}

/**
 * The call a write at `atMs` belongs to: the latest started call whose span holds it (both ends
 * included), or undefined when no call was in flight.
 */
export function callAt<T extends CallSpan>(atMs: number, spans: readonly T[]): T | undefined {
  let found: T | undefined;
  for (const span of spans) {
    if (span.startMs > atMs) continue;
    if (span.endMs !== null && span.endMs < atMs) continue;
    if (found === undefined || span.startMs >= found.startMs) found = span;
  }
  return found;
}
