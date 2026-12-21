/**
 * The harness: discover the server's tools, check that the provider can be
 * observed, then run scenarios A to J against each tool that changes something.
 */
import { basename, join } from "node:path";
import { TOOL_KEY_ARGUMENT } from "./key-names.ts";
import { isPaidCall } from "./paid-call.ts";
import {
  argumentValues,
  type BodyFacts,
  type BodyKind,
  type BodyShape,
  judgeRepeat,
  MAX_SHAPE_FIELDS,
  type NoSecondShape,
  type NoSecondWhy,
  type ToolFacts,
} from "./repeat-shape.ts";
import { ALL_SCENARIOS } from "./scenarios/index.ts";
import type {
  ClaimedAnnotations,
  Compensation,
  HarnessMode,
  KeyCarrier,
  KeyPlacement,
  Scenario,
  ScenarioContext,
  ScenarioId,
  ScenarioOutcome,
  ScenarioSession,
  ToolUnderTest,
} from "./scenarios/types.ts";
import { findLiveKeyIn, LiveKeyRefusedError } from "./server-env.ts";
import {
  BudgetExhaustedError,
  CallBudget,
  type CallOutcome,
  type CallSpanRecord,
  launchDirect,
  McpTestClient,
  type SessionLauncher,
  type ToolReply,
} from "./session.ts";
import type { EffectObserver, ObservedEffect, ProviderBinding } from "./target.ts";
import {
  callAt,
  contentNeedles,
  type EndpointRole,
  endpointKey,
  excessStartWrites,
  judgeTraffic,
  type RoleWhy,
  type TrafficEvidence,
  type TrafficJudgement,
  type TrafficWrite,
  type WriteTime,
} from "./traffic.ts";
import {
  type RelayHosting,
  relayCommand,
  type ServerCommand,
  type TransportPlan,
} from "./transport.ts";

/** Behaviour rule: at most this many read-only tools are called once each, to compare against. */
export const MAX_READ_TOOL_CALLS = 5;
/** Behaviour rule: how long one such plain call of a read-only tool may take. */
export const READ_TOOL_WAIT_MS = 5000;
/** At most this many tool calls per server per run. */
export const DEFAULT_MAX_TOOL_CALLS = 500;
/** At most this many tools are tested in one run unless the caller raises it. */
export const DEFAULT_MAX_TOOLS = 10;
/** How many times a made-up argument set may be corrected after the server turns it down. */
export const DEFAULT_MAX_REPAIRS = 3;

/** One tool as the server listed it (name, description, input schema, annotations). */
export type ListedTool = Readonly<Record<string, unknown>>;

/** Why a plain call left no effect, handed to `repairArgs` so it can try other arguments. */
export interface RepairRequest {
  readonly tool: ListedTool;
  /** The arguments that were just tried (never holding an idempotency key). */
  readonly args: Readonly<Record<string, unknown>>;
  /** The words of the server's answer: its error message, or the text of a reply that did nothing. */
  readonly answer: string;
  /** `error`: the server turned the call down. `no-effect`: it answered fine and nothing reached the provider. */
  readonly kind: "error" | "no-effect";
  /** 1 for the first correction. */
  readonly attempt: number;
}

export interface HarnessOptions {
  /** The server under test. */
  readonly server: ServerCommand;
  /** How effects are observed. Without it every tool is UNTESTABLE. */
  readonly provider: ProviderBinding | undefined;
  /** A scratch directory for ledgers and temporary files. */
  readonly workdir: string;
  /** `direct` talks to the server; `through-runtime` puts the RetrySafe runtime in front. */
  readonly mode?: HarnessMode;
  /** Required for `through-runtime`: starts the runtime around a command. */
  readonly runtime?: SessionLauncher;
  /** Test only this tool. Default: every tool that does not claim to be read-only. */
  readonly tool?: string;
  /** Arguments for the tool under test (needs `tool`). Default: made up from its schema. */
  readonly args?: Readonly<Record<string, unknown>>;
  /**
   * Arguments for a tool, chosen by the caller from its listing (schema, description). Used in
   * place of the harness's own made-up ones; returning undefined falls back to them. Ignored for
   * the tool named by `tool` when `args` is given.
   */
  readonly argsFor?: (tool: ListedTool) => Record<string, unknown> | undefined;
  /**
   * Called when a plain call left no effect on the provider. Returns other arguments to try, or
   * undefined to stop. Called at most `maxRepairs` times per tool; every try counts against
   * `maxToolCalls`.
   */
  readonly repairArgs?: (request: RepairRequest) => Record<string, unknown> | undefined;
  readonly maxRepairs?: number;
  /**
   * Tools that claim to be read-only are skipped, unless this says yes for one (for instance
   * because its name says it changes something). A claimed read-only tool that then shows an
   * effect is reported as a problem: its label is false.
   */
  readonly testAlso?: (tool: ListedTool) => boolean;
  /**
   * Which tools go first when more can be tested than `maxTools` allows: a lower number goes
   * earlier; equal numbers keep the server's order. Default: the server's order.
   */
  readonly toolPriority?: (tool: ListedTool) => number;
  /** Called with every answer a plain (calibration) call got, so a caller can learn ids from it. */
  readonly onReply?: (toolName: string, reply: ToolReply) => void;
  /**
   * Where a tool takes its idempotency key, by tool name, from an Effect Profile. A tool listed
   * here is not guessed from its input schema.
   */
  readonly keyCarriers?: Readonly<Record<string, KeyCarrier>>;
  readonly scenarios?: readonly Scenario[];
  readonly compensation?: Compensation;
  readonly maxToolCalls?: number;
  readonly maxTools?: number;
  /** How long to wait for a reply nothing explains. Default 10000. */
  readonly replyTimeoutMs?: number;
  /** How long a server may take to answer `initialize`, when longer than `replyTimeoutMs`. */
  readonly initializeTimeoutMs?: number;
  /** Injectable so reports are reproducible. */
  readonly clock?: () => Date;
  /**
   * How the fault relay itself is started (its own environment, folder and rights), apart from
   * the server behind it. Without it the relay is started like the server.
   */
  readonly relayHosting?: RelayHosting;
  /**
   * The behaviour rule (owner ruling, October 25; traffic.ts): judge each place the server writes
   * to by how the server uses it during the run, not only by the observer's counted addresses.
   * Needs an observer with `recorded()`; without one, or when false, every write is judged as
   * before. When on, each tool that says it is read-only is also called once plainly (at most
   * `MAX_READ_TOOL_CALLS`, within the call budget), and every tool is calibrated before any
   * scenario runs.
   */
  readonly judgeTraffic?: boolean;
}

/** A request the provider recorded more than once: where it went and how often. */
export interface RepeatedRequest {
  readonly host: string;
  readonly method: string;
  readonly path: string;
  readonly count: number;
}

/** For a repeat: whether the writes that repeated carried a repeat key at the provider. */
export type KeyAtProvider = "all" | "some" | "none";

/** Whether these writes carried a repeat key when they reached the provider. */
function keyAtProvider(effects: readonly ObservedEffect[]): KeyAtProvider {
  const keyed = effects.filter((e) => e.idempotencyKey !== null && e.idempotencyKey !== "").length;
  return keyed === 0 ? "none" : keyed === effects.length ? "all" : "some";
}

/** Whether the provider behind repeated writes has repeat protection, when the run can tell. */
export type ProviderProtection = "none" | "has" | "unknown";

function providerProtection(effects: readonly ObservedEffect[]): ProviderProtection {
  if (effects.length === 0 || effects.some((e) => e.keyHonoured === undefined)) return "unknown";
  if (effects.every((e) => e.keyHonoured === false)) return "none";
  if (effects.some((e) => e.keyHonoured === true)) return "has";
  return "unknown";
}

export interface ScenarioRun extends ScenarioOutcome {
  readonly id: ScenarioId;
  readonly name: string;
  /** For a duplicate: the requests at addresses the scan counts. */
  readonly repeated?: readonly RepeatedRequest[];
  /** For a duplicate: whether the repeated writes carried a repeat key at the provider. */
  readonly keyAtProvider?: KeyAtProvider;
  /** For a duplicate: whether the provider has repeat protection, when the run can tell. */
  readonly providerProtection?: ProviderProtection;
  /**
   * Every write this scenario made at an address the scan does not count (the observer's
   * `outside`), however many times. Any one of them makes the tool Unclear, unless a counted
   * request repeated.
   */
  readonly outside?: readonly RepeatedRequest[];
  /**
   * For a scenario that wrote more than once at a provider the scan does not model: the requests
   * that repeated with the same repeat key both times. Such a scenario is not a duplicate (the
   * real service may well have run the key once); it makes the tool Unclear.
   */
  readonly sameKeyRepeat?: readonly RepeatedRequest[];
  /**
   * Behaviour rule: the writes this scenario made at places set aside as possible background
   * traffic (usage reports, error reports, places several tools share). They never count as a
   * repeat; one that repeated is in `setAside` too.
   */
  readonly background?: readonly RepeatedRequest[];
  /**
   * Behaviour rule: places set aside as possible background traffic that repeated in this
   * scenario. The scan cannot tell whether that was the action happening twice: the tool is Unclear.
   */
  readonly setAside?: readonly RepeatedRequest[];
  /**
   * Behaviour rule: with nothing to compare against (no other tool called), one of this tool's
   * places repeated while another did not. The repeat could be a report sent on every call: the
   * result is set aside and the tool is Unclear.
   */
  readonly thinRepeat?: readonly RepeatedRequest[];
  /** Behaviour rule: writes made at start, with no call in flight. Never counted. */
  readonly startup?: readonly RepeatedRequest[];
  /**
   * Behaviour rule (no false repeats, repeat-shape.ts): writes at the tool's own places that were
   * sent again but whose second copy could change nothing at a real service (a read sent as a
   * POST, a delete, the same update again, the end of an object), each with why. When every
   * repeated place is of this kind the scenario is set aside and the tool reads Unclear; beside a
   * real repeat they are only noted.
   */
  readonly noSecondEffect?: readonly NoSecondRequest[];
}

/** A request sent again whose second copy could change nothing, and why (repeat-shape.ts). */
export interface NoSecondRequest extends RepeatedRequest {
  readonly why: NoSecondWhy;
  /** The word of the address or GraphQL field that gave the shape, when one did. */
  readonly word?: string;
  /**
   * True when the repeated request was a paid call to an AI model or a paid search (owner ruling 2,
   * October 28): the repeat cost money. A flag only, never a value, a body or an argument. It
   * changes no verdict; the report adds one sentence naming the host.
   */
  readonly paidCall?: true;
}

/**
 * The evidence for one repeated write that made a tool DUPLICATES (owner ruling, October 26): where
 * it went, how often, why the behaviour rule judged it the tool's own action, and the request
 * body's field names (never a value). Computed during the run; the body itself is never kept.
 */
export interface RepeatEvidence {
  readonly method: string;
  readonly host: string;
  readonly path: string;
  /** For a GraphQL mutation: its root fields, comma separated. */
  readonly operations?: string;
  /** The most times it was sent in one scenario that repeated. */
  readonly count: number;
  /** The scenarios it repeated in. */
  readonly scenarios: readonly ScenarioId[];
  /** Why the behaviour rule judged the place the tool's own (traffic.ts `RoleWhy`). */
  readonly why: "listed" | "own-path" | "own-content";
  /** How many tools' calls wrote to that place in the run. */
  readonly toolsAtPlace: number;
  /** True when every one of these writes carried the call's own content; null when unknown. */
  readonly carriedContent: boolean | null;
  /**
   * The signs that the request changes something ("kind:word": tool-name, annotation, description,
   * rpc-method, graphql, address, sql). A repeat counts only with at least one (repeat-shape.ts).
   */
  readonly writeSignals: readonly string[];
  /** The request body's shape: field names only, sorted, at most 30. */
  readonly bodyShape: BodyShape;
}

/** Behaviour rule: an endpoint a tool wrote to that is not one of its action endpoints, and why. */
export interface JudgedEndpoint {
  readonly host: string;
  readonly method: string;
  readonly path: string;
  readonly role: Exclude<EndpointRole, "action">;
  readonly why: RoleWhy;
}

/** The plain words for a scenario that repeated a write with the same key at an unmodelled provider. */
export const SAME_KEY_REPEAT_SUMMARY =
  "The server sent the same repeat key both times. This service's own handling of that key is not modelled, so the scan cannot tell whether the action ran twice.";

/**
 * Splits a repeat that carried the same key both times out of the repeats the scan counts. It
 * returns the repeated requests when the writes the scenario made repeat somewhere, and every
 * repeated request is at a provider with no profile of its own (`keyUnmodelled`) and every write
 * in each repeated request carried one and the same repeat key. Anything else (a different key,
 * no key, a provider with its own profile) returns `undefined`: it counts as before.
 */
export function sameKeyRepeats(counted: readonly ObservedEffect[]): RepeatedRequest[] | undefined {
  const groups = new Map<string, ObservedEffect[]>();
  for (const e of counted) {
    const key = `${e.method ?? "POST"} ${e.host ?? "an unnamed address"} ${(e.path ?? "/").split("?")[0]?.slice(0, 120) ?? "/"}`;
    const found = groups.get(key);
    if (found === undefined) groups.set(key, [e]);
    else found.push(e);
  }
  const repeated = [...groups.values()].filter((g) => g.length > 1);
  if (repeated.length === 0) return undefined;
  for (const group of repeated) {
    const first = group[0]?.idempotencyKey ?? null;
    if (first === null || first === "") return undefined;
    if (!group.every((e) => e.keyUnmodelled === true && e.idempotencyKey === first)) {
      return undefined;
    }
  }
  return groupRequests(repeated.flat());
}

/** Writes grouped by where they went (the query string is dropped). */
export function groupRequests(effects: readonly ObservedEffect[]): RepeatedRequest[] {
  const groups = new Map<string, RepeatedRequest>();
  for (const e of effects) {
    const host = e.host ?? "an unnamed address";
    const method = e.method ?? "POST";
    const path = (e.path ?? "/").split("?")[0]?.slice(0, 120) ?? "/";
    const key = `${method} ${host} ${path}`;
    const found = groups.get(key);
    groups.set(key, { host, method, path, count: (found?.count ?? 0) + 1 });
  }
  return [...groups.values()];
}

export interface ObservationCheck {
  readonly ok: boolean;
  readonly detail: string;
  /** How many provider writes one call makes. Present when `ok`. */
  readonly writesPerAction?: number;
}

export interface ToolRun {
  readonly name: string;
  readonly keyCarrier: KeyCarrier;
  readonly annotations: ClaimedAnnotations | null;
  readonly observation: ObservationCheck;
  readonly scenarios: readonly ScenarioRun[];
  /** Writes the plain calibration calls made at an address the scan does not count. */
  readonly outside?: readonly RepeatedRequest[];
  /** Behaviour rule: writes the plain calibration calls made at background endpoints. */
  readonly background?: readonly RepeatedRequest[];
  /** Behaviour rule: every endpoint this tool wrote to that is Unclear or background, and why. */
  readonly judged?: readonly JudgedEndpoint[];
  /**
   * Behaviour rule: the plain calls wrote, and every write they made during a call was set aside.
   * The tool is Unclear: the scan saw no action of its own, whatever the calls' answers were.
   */
  readonly onlyBackground?: boolean;
  /**
   * Behaviour rule: for a tool with a scenario that repeated, the evidence for each repeated write
   * that counted (see `RepeatEvidence`).
   */
  readonly evidence?: readonly RepeatEvidence[];
}

export interface SkippedTool {
  readonly name: string;
  readonly reason: string;
}

export interface HarnessResult {
  /** ISO 8601. */
  readonly generatedAt: string;
  readonly mode: HarnessMode;
  readonly server: {
    readonly name: string;
    readonly version: string;
    readonly protocolVersion: string;
    /** The program name only, never its arguments, which may hold secrets. */
    readonly command: string;
  };
  readonly tools: readonly ToolRun[];
  readonly skippedTools: readonly SkippedTool[];
  readonly toolCalls: number;
  /** Things that stopped the run from testing anything, in plain words. */
  readonly problems: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function detectKeyCarrier(inputSchema: unknown): KeyCarrier {
  const properties =
    isRecord(inputSchema) && isRecord(inputSchema.properties) ? inputSchema.properties : {};
  const name = Object.keys(properties).find((p) => TOOL_KEY_ARGUMENT.test(p));
  return name === undefined ? { kind: "none", name: null } : { kind: "tool_argument", name };
}

export function readAnnotations(value: unknown): ClaimedAnnotations | null {
  if (!isRecord(value)) return null;
  const out: { -readonly [K in keyof ClaimedAnnotations]: ClaimedAnnotations[K] } = {};
  if (typeof value.readOnlyHint === "boolean") out.readOnlyHint = value.readOnlyHint;
  if (typeof value.destructiveHint === "boolean") out.destructiveHint = value.destructiveHint;
  if (typeof value.idempotentHint === "boolean") out.idempotentHint = value.idempotentHint;
  if (typeof value.openWorldHint === "boolean") out.openWorldHint = value.openWorldHint;
  return Object.keys(out).length === 0 ? null : out;
}

function sampleValue(schema: unknown): unknown {
  if (!isRecord(schema)) return "retrysafe-test";
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  switch (schema.type) {
    case "number":
    case "integer":
      return typeof schema.minimum === "number" && schema.minimum > 1 ? schema.minimum : 1;
    case "boolean":
      return false;
    case "array":
      return [];
    case "object":
      return sampleArgs(schema);
    default:
      return schema.format === "email" ? "retrysafe-test@example.com" : "retrysafe-test";
  }
}

/** Made-up arguments for the required properties of an input schema. Deterministic. */
export function sampleArgs(inputSchema: unknown): Record<string, unknown> {
  if (!isRecord(inputSchema) || !isRecord(inputSchema.properties)) return {};
  const required = Array.isArray(inputSchema.required)
    ? inputSchema.required.filter((r): r is string => typeof r === "string")
    : [];
  const out: Record<string, unknown> = {};
  for (const name of required) {
    if (TOOL_KEY_ARGUMENT.test(name)) continue;
    out[name] = sampleValue(inputSchema.properties[name]);
  }
  return out;
}

function slug(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 24) || "tool";
}

function withoutKeyArgument(
  args: Readonly<Record<string, unknown>>,
  carrierName: string | null,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args).filter(([name]) => !TOOL_KEY_ARGUMENT.test(name) && name !== carrierName),
  );
}

function notRun(scenarios: readonly Scenario[], summary: string): ScenarioRun[] {
  return scenarios.map((scenario) => ({
    id: scenario.id,
    name: scenario.name,
    result: "NOT_APPLICABLE",
    summary,
    effects: { observed: null, expectedMin: 0, expectedMax: 0 },
    duplicate: false,
    requests: [],
    notes: [],
  }));
}

export async function runHarness(options: HarnessOptions): Promise<HarnessResult> {
  const mode = options.mode ?? "direct";
  // npx and uvx may download the server before it can answer: allow a longer first wait.
  const initializeTimeoutMs =
    options.initializeTimeoutMs ??
    (isDownloadingLauncher(options.server.command) ? DOWNLOADER_INITIALIZE_TIMEOUT_MS : undefined);
  // Last line of defence: nothing that looks like a live provider key reaches the server.
  // One check over everything the server or the tool is given: the final environment, the start
  // command and its arguments (before the relay or the runtime wraps it), and the values the
  // harness sends to a tool on every call.
  const providerNames = Object.keys(options.provider?.env ?? {});
  const liveKey = findLiveKeyIn({
    env: { ...options.server.env, ...options.provider?.env },
    folderVariables: new Set(
      (options.server.folderVariables ?? []).filter((name) => !providerNames.includes(name)),
    ),
    command: options.server.command,
    args: options.server.args,
    toolArgs: [
      ...(options.args === undefined ? [] : [{ root: "args", value: options.args }]),
      ...(options.compensation === undefined
        ? []
        : [{ root: "compensation.args", value: options.compensation.args }]),
    ],
  });
  if (liveKey !== undefined) throw new LiveKeyRefusedError(liveKey);
  const clock = options.clock ?? (() => new Date());
  const scenarios = options.scenarios ?? ALL_SCENARIOS;
  const budget = new CallBudget(options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS);
  const maxTools = options.maxTools ?? DEFAULT_MAX_TOOLS;
  const launcher: SessionLauncher | undefined =
    mode === "through-runtime" ? options.runtime : launchDirect;
  if (launcher === undefined) {
    throw new Error("The through-runtime mode needs a runtime launcher.");
  }
  const serverLabel = basename(options.server.command);
  const generatedAt = clock().toISOString();
  let server: HarnessResult["server"] = {
    name: "unknown",
    version: "unknown",
    protocolVersion: "unknown",
    command: serverLabel,
  };

  let currentKeyArgument: string | null = null;
  let live: McpTestClient[] = [];
  // The behaviour rule (traffic.ts): every write is kept with the call it belongs to.
  const book =
    options.judgeTraffic === true && options.provider?.observer.recorded !== undefined
      ? new TrafficBook(options.provider.observer)
      : undefined;
  await book?.start();
  async function launch(
    plan: TransportPlan,
    scope: string,
    timeoutMs: number | undefined = options.replyTimeoutMs,
  ): Promise<ScenarioSession> {
    const launchMs = Date.now();
    const env = { ...options.server.env, ...options.provider?.env };
    const wrapped = relayCommand(
      plan,
      {
        command: options.server.command,
        args: options.server.args,
        env,
        ...(options.server.exactEnv === undefined ? {} : { exactEnv: options.server.exactEnv }),
        ...(options.server.cwd === undefined ? {} : { cwd: options.server.cwd }),
      },
      options.relayHosting,
    );
    const line = await launcher?.({
      server: wrapped,
      ledgerPath: join(options.workdir, "ledgers", `${scope}.db`),
      serverId: serverLabel,
    });
    if (line === undefined) throw new Error("no launcher");
    const client = new McpTestClient(line, {
      budget,
      keyArgument: () => currentKeyArgument,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(initializeTimeoutMs === undefined ? {} : { initializeTimeoutMs }),
    });
    live.push(client);
    book?.watch(client, launchMs);
    try {
      const info = await client.initialize();
      if (server.name === "unknown") server = { ...server, ...info };
    } catch (error) {
      client.kill();
      throw error;
    }
    return { client, closed: client.closed };
  }

  async function closeAll(): Promise<void> {
    const clients = live;
    live = [];
    await Promise.all(
      clients.map(async (client) => {
        try {
          await client.close();
        } catch {
          client.kill();
        }
      }),
    );
  }

  const finish = (
    tools: ToolRun[],
    skippedTools: SkippedTool[],
    problems: string[],
  ): HarnessResult => ({
    generatedAt,
    mode,
    server,
    tools,
    skippedTools,
    toolCalls: budget.used,
    problems,
  });

  // Discovery.
  let listed: Array<Record<string, unknown>>;
  try {
    const session = await launch([], "discovery");
    listed = await session.client.listTools();
  } catch (error) {
    await closeAll();
    return finish(
      [],
      [],
      [
        `The server could not be started or did not answer: ${messageOf(error)}${downloaderHint(messageOf(error), options.server.command)}`,
      ],
    );
  }
  await closeAll();

  const problemsFound: string[] = [];
  for (const declared of Object.keys(options.keyCarriers ?? {})) {
    if (!listed.some((t) => t.name === declared)) {
      problemsFound.push(
        `A profile was given for "${declared}", but the server has no tool with that name.`,
      );
    }
  }

  const skipped: SkippedTool[] = [];
  let chosen: Array<Record<string, unknown>>;
  if (options.tool !== undefined) {
    const found = listed.find((t) => t.name === options.tool);
    if (found === undefined) {
      const names = listed.map((t) => String(t.name)).join(", ");
      return finish(
        [],
        [],
        [
          `The server has no tool named "${options.tool}". It offers: ${names === "" ? "(no tools)" : names}.`,
        ],
      );
    }
    chosen = [found];
  } else {
    chosen = [];
    // Tools that do not claim to be read-only come first, in the server's order; then tools that
    // claim it but that the caller wants tested anyway (their names say they change something).
    const claimsReadOnly = (tool: Record<string, unknown>): boolean =>
      readAnnotations(tool.annotations)?.readOnlyHint === true;
    const named = listed.filter((t) => typeof t.name === "string" && t.name !== "");
    const byPriority = (tools: Array<Record<string, unknown>>): Array<Record<string, unknown>> =>
      options.toolPriority === undefined
        ? tools
        : tools
            .map((tool, index) => ({ tool, index, rank: options.toolPriority?.(tool) ?? 0 }))
            .sort((a, b) => a.rank - b.rank || a.index - b.index)
            .map((entry) => entry.tool);
    const ordered = byPriority([
      ...named.filter((t) => !claimsReadOnly(t)),
      ...named.filter((t) => claimsReadOnly(t) && options.testAlso?.(t) === true),
    ]);
    for (const tool of ordered) {
      if (chosen.length >= maxTools) {
        skipped.push({
          name: String(tool.name),
          reason: `Only ${maxTools} tools are tested per run.`,
        });
      } else {
        chosen.push(tool);
      }
    }
    for (const tool of named) {
      if (ordered.includes(tool)) continue;
      skipped.push({
        name: String(tool.name),
        reason: "It says it is read-only, so it has no effect to count.",
      });
    }
  }
  if (chosen.length === 0) {
    return finish([], skipped, [...problemsFound, "The server has no tools that change anything."]);
  }

  // The behaviour rule compares each write tool's writes with those of plain calls of the tools
  // that say they are read-only: each is called once, before any write tool, with a short wait.
  if (book !== undefined) {
    const readTools = listed
      .filter(
        (t) =>
          typeof t.name === "string" &&
          t.name !== "" &&
          !chosen.includes(t) &&
          readAnnotations(t.annotations)?.readOnlyHint === true,
      )
      // The same tools in the same order whatever order the server listed them in.
      .map((tool) => ({ tool, rank: options.toolPriority?.(tool) ?? 0, name: String(tool.name) }))
      .sort((a, b) => a.rank - b.rank || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((entry) => entry.tool)
      .slice(0, MAX_READ_TOOL_CALLS);
    for (const t of readTools) book.kind(String(t.name), "read");
    if (readTools.length > 0) {
      const wait = Math.min(options.replyTimeoutMs ?? READ_TOOL_WAIT_MS, READ_TOOL_WAIT_MS);
      try {
        const session = await launch([], "read-tools", wait);
        for (const t of readTools) {
          const args = withoutKeyArgument(options.argsFor?.(t) ?? sampleArgs(t.inputSchema), null);
          currentKeyArgument = null;
          await session.client.callTool(String(t.name), args, {});
        }
      } catch {
        // A read-only tool that cannot be called gives nothing to compare against; that is all.
      } finally {
        await closeAll();
      }
    }
  }

  const tools: ToolRun[] = [];
  const maxRepairs = options.maxRepairs ?? DEFAULT_MAX_REPAIRS;

  /** Everything known about one tool between its calibration and its scenarios. */
  interface Prepared {
    readonly name: string;
    readonly entry: Record<string, unknown>;
    readonly keyCarrier: KeyCarrier;
    readonly annotations: ClaimedAnnotations | null;
    readonly scope: string;
    readonly contextFor: (scope: string, scenarioId: string, writes?: number) => ScenarioContext;
    calibration: Calibration;
    readonly toolOutside: { outside?: readonly RepeatedRequest[] };
    /** Behaviour rule: the ids of every write made since calibration began, up to its end. */
    readonly calibrationWrites: ReadonlySet<string>;
    /** When its calibration ended (Date.now, the clock the stand-in records writes with). */
    readonly calibratedMs: number;
  }

  const prepare = async (entry: Record<string, unknown>): Promise<Prepared> => {
    const name = String(entry.name);
    const keyCarrier = options.keyCarriers?.[name] ?? detectKeyCarrier(entry.inputSchema);
    const annotations = readAnnotations(entry.annotations);
    const given = options.tool !== undefined && options.args !== undefined;
    const chosenArgs = given ? options.args : options.argsFor?.(entry);
    let baseArgs = withoutKeyArgument(chosenArgs ?? sampleArgs(entry.inputSchema), keyCarrier.name);
    currentKeyArgument = keyCarrier.name;
    book?.kind(name, "write");
    book?.describe(entry);
    const underTest: ToolUnderTest = {
      name,
      get args() {
        return baseArgs;
      },
      keyCarrier,
      annotations,
    };

    const contextFor = (
      scope: string,
      scenarioId: string,
      writesPerAction = 1,
    ): ScenarioContext => ({
      tool: underTest,
      mode,
      compensation: options.compensation,
      writesPerAction,
      launch: (plan = []) => launch(plan, `${scope}-${scenarioId}`),
      effects: async (toolName = name) =>
        book !== undefined
          ? book.countedFor(toolName)
          : ((await options.provider?.observer.effects(toolName)) ?? []),
      key: (n = 1) => `rs-${slug(name)}-${scenarioId.toLowerCase()}-${n}`,
      callArgs: (key, placement: KeyPlacement) =>
        key !== null && placement === "both" && keyCarrier.name !== null
          ? { ...baseArgs, [keyCarrier.name]: key }
          : { ...baseArgs },
      callMeta: (key) => (key === null ? {} : { idempotencyKey: key }),
    });
    const scope = slug(name);

    // The writes the calibration calls make at an address the scan does not count are kept: a
    // tool that writes only there is Unclear, not "left no effect".
    const beforeCalibration = await effectIds(options.provider?.observer, name);
    const beforeAll = book === undefined ? new Set<string>() : await book.ids();
    let calibration = await calibrate(
      contextFor(scope, "cal"),
      options.provider !== undefined,
      closeAll,
      options.onReply,
      book,
    );
    // A server that turned the made-up arguments down says why. Let the caller read that and try
    // again, a few times, within the call budget.
    for (let attempt = 1; attempt <= maxRepairs && !calibration.check.ok; attempt += 1) {
      const retry = calibration.retry;
      if (retry === undefined || options.repairArgs === undefined) break;
      const next = options.repairArgs({
        tool: entry,
        args: baseArgs,
        answer: retry.answer,
        kind: retry.kind,
        attempt,
      });
      if (next === undefined) break;
      baseArgs = withoutKeyArgument(next, keyCarrier.name);
      calibration = await calibrate(
        contextFor(scope, `cal${attempt}`),
        true,
        closeAll,
        options.onReply,
        book,
      );
    }
    const calibrationOutside = (
      await requestsInWindow(options.provider?.observer, name, beforeCalibration)
    ).outside;
    const toolOutside =
      book === undefined && calibrationOutside.length > 0
        ? { outside: groupRequests(calibrationOutside) }
        : {};
    const calibrationWrites =
      book === undefined
        ? new Set<string>()
        : new Set([...(await book.ids())].filter((id) => !beforeAll.has(id)));
    return {
      name,
      entry,
      keyCarrier,
      annotations,
      scope,
      contextFor,
      calibration,
      toolOutside,
      calibrationWrites,
      calibratedMs: Date.now(),
    };
  };

  /** Each scenario's outcome, with (behaviour rule) the writes its window held. */
  interface ScenarioResult {
    readonly scenario: Scenario;
    readonly outcome: ScenarioOutcome;
    readonly run?: ScenarioRun;
    readonly window: readonly ObservedEffect[];
  }

  const runScenarios = async (tool: Prepared): Promise<ScenarioResult[]> => {
    const { name, scope, contextFor } = tool;
    const writes = tool.calibration.check.writesPerAction ?? 1;
    const runs: ScenarioResult[] = [];
    for (const scenario of scenarios) {
      let outcome: ScenarioOutcome;
      const seenBefore = await effectIds(options.provider?.observer, name);
      const allBefore = book === undefined ? new Set<string>() : await book.ids();
      try {
        outcome = await scenario.run(contextFor(scope, scenario.id, writes));
      } catch (error) {
        outcome = {
          result: "NOT_APPLICABLE",
          summary:
            error instanceof BudgetExhaustedError
              ? error.message
              : `The scenario could not run: ${messageOf(error)}`,
          effects: { observed: null, expectedMin: 0, expectedMax: 0 },
          duplicate: false,
          requests: [],
          notes: [],
        };
      } finally {
        await closeAll();
      }
      if (book !== undefined) {
        // Sorted into counted, Unclear and background at the end of the run, with the final roles.
        const window = await book.writesSince(allBefore);
        book.noteRoles(name, window);
        runs.push({ scenario, outcome, window });
        continue;
      }
      const where = await requestsInWindow(options.provider?.observer, name, seenBefore);
      runs.push({
        scenario,
        outcome,
        run: withCounting(scenario, outcome, { counted: where.counted, unclear: where.outside }),
        window: [],
      });
    }
    return runs;
  };

  if (book === undefined) {
    for (const entry of chosen) {
      const tool = await prepare(entry);
      const observation = tool.calibration.check;
      if (observation.ok && tool.annotations?.readOnlyHint === true) {
        problemsFound.push(readOnlyProblem(tool.name));
      }
      if (!observation.ok) {
        tools.push({
          name: tool.name,
          keyCarrier: tool.keyCarrier,
          annotations: tool.annotations,
          observation,
          scenarios: notRun(scenarios, observation.detail),
          ...tool.toolOutside,
        });
        continue;
      }
      const runs = (await runScenarios(tool)).flatMap((r) => (r.run === undefined ? [] : [r.run]));
      tools.push({
        name: tool.name,
        keyCarrier: tool.keyCarrier,
        annotations: tool.annotations,
        observation,
        scenarios: runs,
        ...tool.toolOutside,
      });
    }
    return finish(tools, skipped, problemsFound);
  }

  // Behaviour rule: every tool is calibrated first, so that each one's writes can be compared with
  // the others' before any scenario counts them.
  const prepared: Prepared[] = [];
  for (const entry of chosen) prepared.push(await prepare(entry));
  for (const tool of prepared) {
    tool.calibration = await book.recheck(tool.name, tool.calibration);
    book.noteRoles(tool.name, await book.writesIn(tool.calibrationWrites));
  }
  const scenarioRuns = new Map<string, ScenarioResult[]>();
  for (const tool of prepared) {
    if (!tool.calibration.check.ok) continue;
    scenarioRuns.set(tool.name, await runScenarios(tool));
  }
  // The final judgement, with everything the run recorded.
  const final = await book.finalJudgement();
  // Tool labels are untrusted: a tool that says it is read-only but wrote is named.
  for (const [name, hosts] of book.readToolWrites()) {
    problemsFound.push(
      `The tool "${name}" says it is read-only, but a plain call to it sent a write to ${hosts.slice(0, 3).join(", ")}. The scan set those places aside as possible background traffic, so a repeat there is reported as unclear.`,
    );
  }
  for (const tool of prepared) {
    const observation = tool.calibration.check;
    if (observation.ok && tool.annotations?.readOnlyHint === true) {
      problemsFound.push(readOnlyProblem(tool.name));
    }
    const changed = book.changedFor(tool.name, final);
    const calibrationWrites = await book.writesIn(tool.calibrationWrites);
    const cal = book.sort(tool.name, calibrationWrites, final, changed);
    const results = scenarioRuns.get(tool.name) ?? [];
    const perCall = await book.perCallMax(tool.calibration);
    const evidence: RepeatEvidence[] = [];
    const runs = observation.ok
      ? results.map(({ scenario, outcome, window }) => {
          const sorted = book.sort(tool.name, window, final, changed);
          // A place may take this many writes in this scenario without having repeated.
          const allowed = (endpoint: string): number =>
            Math.max(1, perCall.get(endpoint) ?? 0) * Math.max(1, outcome.effects.expectedMax);
          const repeatedAt = (writes: readonly ObservedEffect[]) => {
            const counts = new Map<string, number>();
            for (const w of writes)
              counts.set(endpointKey(w), (counts.get(endpointKey(w)) ?? 0) + 1);
            const over = new Set([...counts].filter(([e, n]) => n > allowed(e)).map(([e]) => e));
            const under = [...counts.keys()].filter((e) => !over.has(e));
            return { over, under };
          };
          const bg = repeatedAt(sorted.background);
          const setAside = sorted.background.filter((w) => bg.over.has(endpointKey(w)));
          // Thin evidence: with no other tool to compare against, a place repeated while another
          // place this tool wrote to in the same scenario did not. An honest action that did not
          // repeat beside a report sent on every call looks just like that.
          const own = repeatedAt(sorted.counted);
          const all = repeatedAt([...sorted.counted, ...sorted.unclear, ...sorted.background]);
          // No false repeats (repeat-shape.ts): the places that repeated (or, when no one place
          // went over, every counted place), each judged by whether a second write there could
          // have a second effect. When none could, the scenario is set aside and the tool reads
          // Unclear; a place that could still counts.
          const repeatedPlaces =
            own.over.size > 0 ? [...own.over] : [...new Set(sorted.counted.map(endpointKey))];
          const writesAt = (place: string) =>
            sorted.counted.filter((w) => endpointKey(w) === place);
          const shapes = outcome.duplicate
            ? repeatedPlaces.map((place) => ({
                place,
                ...book.judgeAt(tool.name, writesAt(place)),
              }))
            : [];
          const noSecond = shapes.flatMap(({ place, shape, paidCall }) =>
            shape === undefined ? [] : [noSecondRequest(writesAt(place), shape, paidCall === true)],
          );
          const onlyNoSecond = shapes.length > 0 && noSecond.length === shapes.length;
          const thin =
            outcome.duplicate &&
            !onlyNoSecond &&
            final.thinFor(tool.name) &&
            own.over.size > 0 &&
            all.under.length > 0
              ? sorted.counted.filter((w) => own.over.has(endpointKey(w)))
              : [];
          const run = withCounting(scenario, outcome, sorted, setAside, thin, {
            requests: noSecond,
            only: onlyNoSecond,
          });
          // The evidence for a repeat that still stands: each place that could have a second effect.
          if (run.duplicate) {
            for (const { place, shape, writeSignals } of shapes) {
              if (shape !== undefined) continue;
              evidence.push(
                book.evidenceAt(tool.name, scenario.id, writesAt(place), final, writeSignals),
              );
            }
          }
          return run;
        })
      : notRun(scenarios, observation.detail);
    const mergedEvidence = mergeEvidence(evidence);
    const judged = book.judgedFor(
      tool.name,
      [...calibrationWrites, ...results.flatMap((r) => r.window)],
      final,
      changed,
    );
    // A plain call that "left no effect" while the server wrote after the call began (a write
    // counted for the tool, however it was judged) cannot say that: those writes make the tool
    // Unclear instead, so it never reads safe on a false reason.
    const noEffect = !observation.ok && observation.detail.startsWith(NO_EFFECT_START);
    const afterCalibration = noEffect
      ? book.setAsideAfter(tool.name, tool.calibratedMs, final)
      : [];
    const lateWrites = noEffect ? [...cal.counted, ...afterCalibration] : [];
    const elsewhere = elsewhereJudged(afterCalibration);
    // Every write the plain calls made during a call was set aside: Unclear, whatever the answer.
    const quiet =
      !observation.ok &&
      cal.counted.length === 0 &&
      cal.unclear.length === 0 &&
      cal.background.length > 0;
    tools.push({
      name: tool.name,
      keyCarrier: tool.keyCarrier,
      annotations: tool.annotations,
      observation,
      scenarios: runs,
      ...(quiet ? { onlyBackground: true } : {}),
      ...(cal.unclear.length + lateWrites.length > 0
        ? { outside: groupRequests([...cal.unclear, ...lateWrites]) }
        : {}),
      ...(cal.background.length > 0 ? { background: groupRequests(cal.background) } : {}),
      ...(judged.length + elsewhere.length > 0 ? { judged: [...judged, ...elsewhere] } : {}),
      ...(mergedEvidence.length > 0 ? { evidence: mergedEvidence } : {}),
    });
  }
  return finish(tools, skipped, problemsFound);
}

/** The writes at one place sent again, with why a second copy could change nothing. */
function noSecondRequest(
  writes: readonly ObservedEffect[],
  shape: NoSecondShape,
  paidCall: boolean,
): NoSecondRequest {
  const first = groupRequests(writes)[0];
  return {
    host: first?.host ?? "an unnamed address",
    method: first?.method ?? "POST",
    path: first?.path ?? "/",
    count: writes.length,
    why: shape.why,
    ...(shape.word === undefined ? {} : { word: shape.word }),
    ...(paidCall ? { paidCall: true as const } : {}),
  };
}

/** The evidence of every scenario merged by place: the most times sent, the scenarios, the fields. */
export function mergeEvidence(all: readonly RepeatEvidence[]): RepeatEvidence[] {
  const out = new Map<string, RepeatEvidence>();
  for (const e of all) {
    const key = `${e.method} ${e.host} ${e.path} ${e.operations ?? ""}`;
    const found = out.get(key);
    if (found === undefined) {
      out.set(key, e);
      continue;
    }
    const content =
      found.carriedContent === false || e.carriedContent === false
        ? false
        : found.carriedContent === true && e.carriedContent === true
          ? true
          : null;
    out.set(key, {
      ...found,
      count: Math.max(found.count, e.count),
      scenarios: [...new Set([...found.scenarios, ...e.scenarios])],
      carriedContent: content,
      writeSignals: [...new Set([...found.writeSignals, ...e.writeSignals])].slice(0, 10),
      bodyShape: {
        kind: found.bodyShape.kind,
        fields: [...new Set([...found.bodyShape.fields, ...e.bodyShape.fields])]
          .sort()
          .slice(0, MAX_SHAPE_FIELDS),
      },
    });
  }
  return [...out.values()];
}

/** The judgement given to writes made after a tool's plain call left no effect (said of that tool only). */
function elsewhereJudged(writes: readonly ObservedEffect[]): JudgedEndpoint[] {
  const out = new Map<string, JudgedEndpoint>();
  for (const w of writes) {
    const key = endpointKey(w);
    if (out.has(key)) continue;
    out.set(key, {
      host: w.host ?? "an unnamed address",
      method: w.method ?? "POST",
      path: (w.path ?? "/").split("?")[0]?.slice(0, 120) ?? "/",
      role: "unclear",
      why: "elsewhere",
    });
  }
  return [...out.values()];
}

function readOnlyProblem(name: string): string {
  return `The tool "${name}" says it is read-only, but a plain call to it changed something at the provider. Its read-only label is not true.`;
}

/** The plain words for a scenario set aside because the scan's view of an address changed. */
export const ROLE_CHANGED_SUMMARY =
  "The scan's view of an address this tool wrote to changed during the run, so this result was set aside.";

/** The plain words for a scenario where a place set aside as possible background traffic repeated. */
export const SET_ASIDE_SUMMARY =
  "A write the scan set aside as possible background traffic was sent again, so the scan cannot tell whether the action happened twice.";

/** The plain words for a scenario whose only repeats could change nothing the second time. */
export const NO_SECOND_EFFECT_SUMMARY =
  "A request was sent again, but the scan cannot tell that a second one changes anything at a real service (a read, a delete, the same update or state again, the end of something, or a request nothing marks as a write), so it cannot tell whether the action happened twice.";

/** The plain words for a scenario set aside on thin evidence. */
export const THIN_REPEAT_SUMMARY =
  "One write repeated and another did not, and there was no other tool to compare with, so the scan cannot tell a repeated action from a report sent on every call.";

/**
 * A scenario's outcome with its writes sorted (legacy: `counted` and `outside` only). A duplicate
 * made only of a same-key repeat at an unmodelled provider is set aside (SW-R); so is any result
 * whose writes include a place whose role changed during the run, a result where a place set aside
 * as background repeated (unless the tool's own places repeated), and a thin-evidence repeat.
 */
function withCounting(
  scenario: { readonly id: ScenarioId; readonly name: string },
  given: ScenarioOutcome,
  sorted: Pick<SortedWrites, "counted" | "unclear"> & Partial<SortedWrites>,
  setAside: readonly ObservedEffect[] = [],
  thin: readonly ObservedEffect[] = [],
  noSecond: { readonly requests: readonly NoSecondRequest[]; readonly only: boolean } = {
    requests: [],
    only: false,
  },
): ScenarioRun {
  let outcome = given;
  const counted = sorted.counted;
  const setAsideNow = (summary: string): void => {
    if (outcome.result !== "NOT_APPLICABLE" || outcome.duplicate) {
      outcome = { ...outcome, result: "NOT_APPLICABLE", duplicate: false, summary };
    }
  };
  if (sorted.changed === true) setAsideNow(ROLE_CHANGED_SUMMARY);
  if (thin.length > 0) setAsideNow(THIN_REPEAT_SUMMARY);
  // Every place that repeated could change nothing the second time: not a repeat, not safe.
  const noSecondOnly = noSecond.only && outcome.duplicate;
  if (noSecondOnly) setAsideNow(NO_SECOND_EFFECT_SUMMARY);
  if (setAside.length > 0 && !outcome.duplicate) setAsideNow(SET_ASIDE_SUMMARY);
  const sameKey = outcome.duplicate ? sameKeyRepeats(counted) : undefined;
  if (sameKey !== undefined) {
    outcome = {
      ...outcome,
      result: "NOT_APPLICABLE",
      duplicate: false,
      summary: SAME_KEY_REPEAT_SUMMARY,
    };
  }
  const background = sorted.background ?? [];
  const ignored = sorted.ignored ?? [];
  return {
    id: scenario.id,
    name: scenario.name,
    ...outcome,
    ...(sameKey !== undefined ? { sameKeyRepeat: sameKey } : {}),
    ...(outcome.duplicate && counted.length > 0
      ? {
          repeated: groupRequests(counted),
          keyAtProvider: keyAtProvider(counted),
          providerProtection: providerProtection(counted),
        }
      : {}),
    ...(sorted.unclear.length > 0 ? { outside: groupRequests(sorted.unclear) } : {}),
    ...(background.length > 0 ? { background: groupRequests(background) } : {}),
    ...(setAside.length > 0 && !outcome.duplicate ? { setAside: groupRequests(setAside) } : {}),
    ...(thin.length > 0 ? { thinRepeat: groupRequests(thin) } : {}),
    ...(ignored.length > 0 ? { startup: groupRequests(ignored) } : {}),
    ...(noSecond.requests.length > 0 && (noSecondOnly || outcome.duplicate)
      ? { noSecondEffect: noSecond.requests }
      : {}),
  };
}

async function effectIds(
  observer: EffectObserver | undefined,
  tool: string,
): Promise<{ counted: Set<string>; outside: Set<string> }> {
  if (observer === undefined) return { counted: new Set(), outside: new Set() };
  return {
    counted: new Set((await observer.effects(tool)).map((e) => e.id)),
    outside: new Set(((await observer.outside?.(tool)) ?? []).map((e) => e.id)),
  };
}

/** The writes that appeared since `before`, split into those the scan counts and those it does not. */
async function requestsInWindow(
  observer: EffectObserver | undefined,
  tool: string,
  before: { counted: Set<string>; outside: Set<string> },
): Promise<{ counted: ObservedEffect[]; outside: ObservedEffect[] }> {
  if (observer === undefined) return { counted: [], outside: [] };
  return {
    counted: (await observer.effects(tool)).filter((e) => !before.counted.has(e.id)),
    outside: ((await observer.outside?.(tool)) ?? []).filter((e) => !before.outside.has(e.id)),
  };
}

/** The start of the words for a plain call that left no effect on the fake provider. */
const NO_EFFECT_START = "A plain call left no effect on the fake provider.";

/** What calibration found out, plus what a caller needs to correct the arguments. */
interface Calibration {
  readonly check: ObservationCheck;
  /** Set when the first call was turned down or did nothing: the words of the answer. */
  readonly retry?: { readonly answer: string; readonly kind: "error" | "no-effect" };
  /** Behaviour rule: the ids of every write each plain call made, whatever the address. */
  readonly perCall?: readonly (readonly string[])[];
  readonly lastReply?: CallOutcome;
}

/**
 * Two plain calls with different keys, to prove the provider shows the effects of this tool and
 * to measure how many provider writes one call makes. An honest action can make several (create
 * an order, then confirm it). The scenarios count whole actions: that many writes make one.
 * If two calls make different positive numbers of writes, one action cannot be told from a
 * duplicate, so the tool is reported as not testable.
 */
async function calibrate(
  context: ScenarioContext,
  hasProvider: boolean,
  closeAll: () => Promise<void>,
  onReply?: (toolName: string, reply: ToolReply) => void,
  book?: TrafficBook,
): Promise<Calibration> {
  if (!hasProvider) {
    return {
      check: {
        ok: false,
        detail:
          "There is no way to see what the provider did. Point the server at a fake provider to test it.",
      },
    };
  }
  try {
    const session = await context.launch([]);
    const counts: number[] = [];
    const perCall: string[][] = [];
    let lastReply: CallOutcome | undefined;
    for (const n of [1, 2]) {
      const before = new Set((await context.effects()).map((e) => e.id));
      const allBefore = book === undefined ? undefined : await book.ids();
      const key = context.key(n);
      lastReply = await session.client.callTool(
        context.tool.name,
        context.callArgs(key, "both"),
        context.callMeta(key, "both"),
      );
      if (lastReply.kind === "reply") onReply?.(context.tool.name, lastReply);
      counts.push((await context.effects()).filter((e) => !before.has(e.id)).length);
      if (book !== undefined && allBefore !== undefined) {
        perCall.push([...(await book.ids())].filter((id) => !allBefore.has(id)));
      }
      if (counts[0] === 0) break;
    }
    return {
      ...checkFrom(counts, lastReply),
      ...(book === undefined ? {} : { perCall }),
      ...(lastReply === undefined ? {} : { lastReply }),
    };
  } catch (error) {
    return { check: { ok: false, detail: `The calibration call failed: ${messageOf(error)}` } };
  } finally {
    await closeAll();
  }
}

/** The calibration verdict from the writes each plain call made and the last answer. */
function checkFrom(
  counts: readonly number[],
  lastReply: CallOutcome | undefined,
): Pick<Calibration, "check" | "retry"> {
  const first = counts[0] ?? 0;
  const second = counts[1];
  if (first < 1) {
    const turnedDown = lastReply?.kind === "reply" && lastReply.isError;
    const why = turnedDown
      ? " The server answered with an error; the made-up arguments may not be valid. Pass real ones with --args."
      : " Check that the server is pointed at the fake provider.";
    return {
      check: { ok: false, detail: `${NO_EFFECT_START}${why}` },
      ...(lastReply?.kind === "reply"
        ? {
            retry: {
              answer: lastReply.text ?? "",
              kind: turnedDown ? ("error" as const) : ("no-effect" as const),
            },
          }
        : {}),
    };
  }
  if (second !== undefined && second >= 1 && second !== first) {
    return {
      check: {
        ok: false,
        detail: `One call made ${first} writes on the fake provider the first time and ${second} the second time. The harness cannot tell one action from a repeated one, so it did not test this tool.`,
      },
    };
  }
  return {
    check: {
      ok: true,
      writesPerAction: first,
      detail:
        first === 1
          ? "One plain call showed up on the fake provider."
          : `One plain call showed up on the fake provider as ${first} separate writes. The harness counts ${first} writes as one action.`,
    },
  };
}

/** Start commands that fetch the server from a package registry the first time they run. */
const DOWNLOADING_LAUNCHERS = new Set(["npx", "uvx"]);
/** How long the first reply may take when the server is fetched from a registry. */
export const DOWNLOADER_INITIALIZE_TIMEOUT_MS = 30_000;

function launcherName(command: string): string {
  return basename(command.replace(/\\/g, "/")).replace(/\.(cmd|exe|bat)$/i, "");
}

export function isDownloadingLauncher(command: string): boolean {
  return DOWNLOADING_LAUNCHERS.has(launcherName(command));
}

/** Extra words for a "no reply" failure when the server is started by npx or uvx. */
export function downloaderHint(message: string, command: string): string {
  if (!isDownloadingLauncher(command) || !message.startsWith("no reply to ")) return "";
  return ` The server may still be downloading, or unable to reach the package registry (behind an office proxy, for example). Proxy and certificate settings in your environment are passed to the server by default. If yours are under other names, copy them with --pass-env NAME, and run again.`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One write the harness made happen, with the call it belongs to. */
interface BookWrite {
  readonly effect: ObservedEffect;
  readonly endpoint: string;
  /** The call in flight when it was recorded; undefined when none was. */
  readonly call: CallSpanRecord | undefined;
  /** Used only when the write's time was not recorded: the tool being tested then. */
  readonly assumedTool: string | undefined;
  readonly content: boolean | null;
  readonly addressContent: boolean | null;
  /** Recorded before the run's first tool call: the server's start. */
  readonly beforeAnyCall: boolean;
  /** No call in flight, and before the first tool call of the server session then running. */
  readonly sessionStart: boolean;
  /** The server session (0 is the run's first) whose start the write fell in, when it did. */
  readonly session: number | undefined;
  /** Recorded in the run's first server session, before its first tool call. */
  readonly firstSession: boolean;
}

/** Writes sorted by role for one tool. */
export interface SortedWrites {
  readonly counted: ObservedEffect[];
  readonly unclear: ObservedEffect[];
  /** Set aside: never a repeat, but a repeat there makes the tool Unclear. */
  readonly background: ObservedEffect[];
  /** Start-up traffic: never counted and never Unclear. */
  readonly ignored: ObservedEffect[];
  /** True when one of the writes is at a place whose role changed during the run. */
  readonly changed: boolean;
}

/**
 * The record the behaviour rule works from: every write made since the run began, each with the
 * tool call (if any) that was in flight when it was recorded, and whether it carried that call's
 * content. Kept in memory for one run; nothing in it goes into a report except hosts and paths.
 * Exported from this module for the tests only (the cost line's runner path). The package index
 * lists runner.ts's exports by name and leaves this class out, so it is not public API.
 */
export class TrafficBook {
  readonly #observer: EffectObserver;
  readonly #baseline = new Set<string>();
  readonly #clients: McpTestClient[] = [];
  /** When each server session was launched (before the server started), oldest first. */
  readonly #launches: { readonly client: McpTestClient; readonly launchMs: number }[] = [];
  readonly #kinds = new Map<string, "read" | "write">();
  readonly #writes = new Map<string, BookWrite>();
  /** Per tool, per place (and in a call or not): every role it had when the tool was counted. */
  readonly #roles = new Map<string, Map<string, Set<EndpointRole>>>();
  #current: string | undefined;
  /** `calibrate`: before every tool is calibrated, a write counts unless it is clearly not one. */
  #phase: "calibrate" | "test" = "calibrate";

  constructor(observer: EffectObserver) {
    this.#observer = observer;
  }

  async start(): Promise<void> {
    for (const e of (await this.#observer.recorded?.()) ?? []) this.#baseline.add(e.id);
  }

  watch(client: McpTestClient, launchMs: number = Date.now()): void {
    this.#clients.push(client);
    this.#launches.push({ client, launchMs });
  }

  /**
   * The server session a write at `atMs` falls in the start of: launched at or before it, with no
   * tool call of that session started before it. A session with no call ends where the next one
   * is launched. Returns the session's index, or undefined.
   */
  #sessionStartAt(atMs: number): number | undefined {
    for (let i = this.#launches.length - 1; i >= 0; i -= 1) {
      const launch = this.#launches[i];
      if (launch === undefined || launch.launchMs > atMs) continue;
      const first = launch.client.calls.reduce(
        (m, c) => Math.min(m, c.startMs),
        Number.POSITIVE_INFINITY,
      );
      const end =
        first !== Number.POSITIVE_INFINITY
          ? first
          : (this.#launches[i + 1]?.launchMs ?? Number.POSITIVE_INFINITY);
      return atMs < end ? i : undefined;
    }
    return undefined;
  }

  kind(tool: string, kind: "read" | "write"): void {
    this.#kinds.set(tool, kind);
    if (kind === "write") this.#current = tool;
  }

  async #refresh(): Promise<void> {
    const all = (await this.#observer.recorded?.()) ?? [];
    const spans = this.#clients.flatMap((c) => c.calls);
    const firstCall = spans.reduce((m, c) => Math.min(m, c.startMs), Number.POSITIVE_INFINITY);
    for (const effect of all) {
      if (this.#baseline.has(effect.id) || this.#writes.has(effect.id)) continue;
      const call = effect.atMs === undefined ? undefined : callAt(effect.atMs, spans);
      const session = effect.atMs === undefined ? undefined : this.#sessionStartAt(effect.atMs);
      const needles = call === undefined ? [] : contentNeedles(call.args);
      const known = call !== undefined && needles.length > 0 && effect.carries !== undefined;
      this.#writes.set(effect.id, {
        effect,
        endpoint: endpointKey(effect),
        call,
        assumedTool: effect.atMs === undefined ? this.#current : undefined,
        content: known ? (effect.carries?.(needles) ?? null) : null,
        addressContent: known ? (effect.carries?.(needles, "address") ?? null) : null,
        beforeAnyCall: effect.atMs !== undefined && effect.atMs < firstCall,
        sessionStart: call === undefined && session !== undefined,
        session: call === undefined ? session : undefined,
        firstSession: call === undefined && session === 0,
      });
    }
  }

  /** The ids of every write made since the run began. */
  async ids(): Promise<Set<string>> {
    await this.#refresh();
    return new Set(this.#writes.keys());
  }

  async writesSince(before: ReadonlySet<string>): Promise<ObservedEffect[]> {
    await this.#refresh();
    return [...this.#writes.values()].filter((w) => !before.has(w.effect.id)).map((w) => w.effect);
  }

  async writesIn(ids: ReadonlySet<string>): Promise<ObservedEffect[]> {
    await this.#refresh();
    return [...this.#writes.values()].filter((w) => ids.has(w.effect.id)).map((w) => w.effect);
  }

  #toolOf(w: BookWrite): string | undefined {
    return w.call?.tool ?? w.assumedTool;
  }

  #excessAt = -1;
  #excessSet = new Set<string>();

  /** The writes beyond what the first start made at a place, at a later start (cached). */
  #excess(): ReadonlySet<string> {
    if (this.#excessAt !== this.#writes.size) {
      this.#excessAt = this.#writes.size;
      this.#excessSet = excessStartWrites(
        [...this.#writes.values()]
          .filter((w) => w.session !== undefined && this.#toolOf(w) === undefined)
          .map((w) => ({
            id: w.effect.id,
            endpoint: w.endpoint,
            session: w.session,
            atMs: w.effect.atMs ?? 0,
          })),
      );
    }
    return this.#excessSet;
  }

  /**
   * During a call, before the run's first call, before the first call of a later server session,
   * or later with no call in flight.
   */
  #whenOf(w: BookWrite): WriteTime {
    if (this.#toolOf(w) !== undefined) return "call";
    // At a later server start, no more writes per place than the run's first start made.
    if (this.#excess().has(w.effect.id)) return "later";
    if (w.beforeAnyCall) return "start";
    return w.sessionStart ? "restart" : "later";
  }

  #evidence(): TrafficEvidence {
    const called = new Map<string, "read" | "write">();
    for (const client of this.#clients) {
      for (const call of client.calls) called.set(call.tool, this.#kinds.get(call.tool) ?? "write");
    }
    const writes: TrafficWrite[] = [...this.#writes.values()].map((w) => {
      const tool = this.#toolOf(w);
      return {
        endpoint: w.endpoint,
        host: w.effect.host ?? "an unnamed address",
        method: w.effect.method ?? "POST",
        path: w.effect.path ?? "/",
        countedHost: w.effect.countedHost !== false,
        listedHost: w.effect.listedHost === true,
        beforeAnyCall: w.beforeAnyCall,
        sessionStart: w.sessionStart,
        firstSession: w.firstSession,
        during:
          tool === undefined
            ? null
            : {
                tool,
                kind: this.#kinds.get(tool) ?? "write",
                content: w.content,
                addressContent: w.addressContent,
                answer: w.call?.answer ?? null,
              },
      };
    });
    return { calledTools: [...called].map(([name, kind]) => ({ name, kind })), writes };
  }

  #judge(): TrafficJudgement {
    return judgeTraffic(this.#evidence());
  }

  /** The role of the write `id` for `tool`; undefined for a write this run did not make. */
  #roleOf(judgement: TrafficJudgement, tool: string, id: string): EndpointRole | undefined {
    const w = this.#writes.get(id);
    if (w === undefined) return undefined;
    return judgement.roleFor(tool, w.endpoint, this.#whenOf(w)).role;
  }

  /** The writes that count for `tool` now (see `#phase`), oldest first. */
  async countedFor(tool: string): Promise<ObservedEffect[]> {
    await this.#refresh();
    const judgement = this.#judge();
    return [...this.#writes.values()]
      .filter((w) => {
        const when = this.#whenOf(w);
        const role = judgement.roleFor(tool, w.endpoint, when).role;
        if (this.#phase === "test") return role === "action";
        return (
          when === "call" &&
          role !== "background" &&
          role !== "ignored" &&
          (w.effect.countedHost !== false || w.content === true)
        );
      })
      .map((w) => ({ ...w.effect, operation: tool }));
  }

  /**
   * The calibration of `tool` measured again once every tool has been calibrated: how many writes
   * at its action places each plain call made. From here on only action places count.
   */
  async recheck(tool: string, calibration: Calibration): Promise<Calibration> {
    this.#phase = "test";
    await this.#refresh();
    const perCall = calibration.perCall;
    if (perCall === undefined || perCall.length === 0) return calibration;
    const judgement = this.#judge();
    const counts = perCall.map(
      (ids) => ids.filter((id) => this.#roleOf(judgement, tool, id) === "action").length,
    );
    return { ...calibration, ...checkFrom(counts, calibration.lastReply) };
  }

  /** The most writes one plain call of `tool` made at each place, from its calibration. */
  async perCallMax(calibration: Calibration): Promise<Map<string, number>> {
    await this.#refresh();
    const out = new Map<string, number>();
    for (const ids of calibration.perCall ?? []) {
      const here = new Map<string, number>();
      for (const id of ids) {
        const w = this.#writes.get(id);
        if (w === undefined || this.#toolOf(w) === undefined) continue;
        here.set(w.endpoint, (here.get(w.endpoint) ?? 0) + 1);
      }
      for (const [endpoint, n] of here) out.set(endpoint, Math.max(out.get(endpoint) ?? 0, n));
    }
    return out;
  }

  #timeOf(w: ObservedEffect): WriteTime {
    const book = this.#writes.get(w.id);
    return book === undefined ? "call" : this.#whenOf(book);
  }

  #slot(w: ObservedEffect): string {
    return `${this.#timeOf(w)} ${endpointKey(w)}`;
  }

  /** Remembers the role each of these writes has for `tool` now. */
  noteRoles(tool: string, writes: readonly ObservedEffect[]): void {
    const judgement = this.#judge();
    let bySlot = this.#roles.get(tool);
    if (bySlot === undefined) {
      bySlot = new Map();
      this.#roles.set(tool, bySlot);
    }
    for (const w of writes) {
      const role = this.#roleOf(judgement, tool, w.id);
      if (role === undefined) continue;
      const slot = this.#slot(w);
      const seen = bySlot.get(slot) ?? new Set<EndpointRole>();
      seen.add(role);
      bySlot.set(slot, seen);
    }
  }

  /** The tools called as read-only whose plain calls wrote, with the hosts they wrote to. */
  readToolWrites(): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const w of this.#writes.values()) {
      const tool = w.call?.tool;
      if (tool === undefined || this.#kinds.get(tool) !== "read") continue;
      const hosts = out.get(tool) ?? [];
      const host = w.effect.host ?? "an unnamed address";
      if (!hosts.includes(host)) hosts.push(host);
      out.set(tool, hosts);
    }
    return out;
  }

  /**
   * The writes made after `sinceMs` that the scan set aside or ignored beyond the first start's
   * count: with no call in flight and judged Unclear (later, or extra at a restart), or during
   * another tool's call at a place set aside. Start-up writes that the scan ignored within the
   * first start's per-place count (a ping once at every start) are not included. Used for a tool
   * whose plain call left no effect: it cannot be told it did nothing when the server wrote these
   * after its calibration.
   */
  setAsideAfter(tool: string, sinceMs: number, final: TrafficJudgement): ObservedEffect[] {
    const out: ObservedEffect[] = [];
    for (const w of this.#writes.values()) {
      const at = w.effect.atMs;
      if (at === undefined || at <= sinceMs) continue;
      const when = this.#whenOf(w);
      const role = final.roleFor(tool, w.endpoint, when).role;
      if (when === "call" ? role !== "background" : role === "ignored") continue;
      out.push(w.effect);
    }
    return out;
  }

  async finalJudgement(): Promise<TrafficJudgement> {
    await this.#refresh();
    return this.#judge();
  }

  /** The places (with in a call or not) of `tool` whose role while it was tested is not final. */
  changedFor(tool: string, final: TrafficJudgement): Set<string> {
    const changed = new Set<string>();
    for (const [slot, seen] of this.#roles.get(tool) ?? []) {
      const when = slot.slice(0, slot.indexOf(" ")) as WriteTime;
      const endpoint = slot.slice(slot.indexOf(" ") + 1);
      const now = final.roleFor(tool, endpoint, when).role;
      if (seen.size > 1 || !seen.has(now)) changed.add(slot);
    }
    return changed;
  }

  /** Writes sorted by their final role for `tool`; a changed place's writes are Unclear. */
  sort(
    tool: string,
    writes: readonly ObservedEffect[],
    final: TrafficJudgement,
    changed: ReadonlySet<string>,
  ): SortedWrites {
    const out = {
      counted: [] as ObservedEffect[],
      unclear: [] as ObservedEffect[],
      background: [] as ObservedEffect[],
      ignored: [] as ObservedEffect[],
      changed: false,
    };
    for (const w of writes) {
      if (changed.has(this.#slot(w))) {
        out.unclear.push(w);
        out.changed = true;
        continue;
      }
      const role = this.#roleOf(final, tool, w.id) ?? "unclear";
      if (role === "action") out.counted.push(w);
      else if (role === "background") out.background.push(w);
      else if (role === "ignored") out.ignored.push(w);
      else out.unclear.push(w);
    }
    return out;
  }

  /** Every place of these writes that is not an action place of `tool`, and why. */
  judgedFor(
    tool: string,
    writes: readonly ObservedEffect[],
    final: TrafficJudgement,
    changed: ReadonlySet<string>,
  ): JudgedEndpoint[] {
    const out = new Map<string, JudgedEndpoint>();
    for (const w of writes) {
      const slot = this.#slot(w);
      const judged = changed.has(slot)
        ? ({ role: "unclear", why: "changed" } as const)
        : final.roleFor(tool, endpointKey(w), this.#timeOf(w));
      if (judged.role === "action") continue;
      const key = `${endpointKey(w)} ${judged.role}`;
      if (out.has(key)) continue;
      out.set(key, {
        host: w.host ?? "an unnamed address",
        method: w.method ?? "POST",
        path: (w.path ?? "/").split("?")[0]?.slice(0, 120) ?? "/",
        role: judged.role,
        why: judged.why,
      });
    }
    return [...out.values()];
  }

  /** Every value of the calls these writes were made in (lower case), see `argumentValues`. */
  #valuesOf(writes: readonly ObservedEffect[]): string[] {
    const out = new Set<string>();
    for (const w of writes) {
      for (const v of argumentValues(this.#writes.get(w.id)?.call?.args)) out.add(v);
    }
    return [...out];
  }

  /**
   * No false repeats: for the writes one scenario made at one place, the shape that means a second
   * copy could change nothing (repeat-shape.ts), or undefined when a second one could have a second
   * effect. A word of the address inside a value the scan put into the call never counts.
   */
  judgeAt(
    tool: string,
    writes: readonly ObservedEffect[],
  ): {
    readonly shape?: NoSecondShape;
    readonly writeSignals: readonly string[];
    readonly paidCall?: true;
  } {
    const first = writes[0];
    if (first === undefined) return { writeSignals: [] };
    const values = this.#valuesOf(writes);
    const write = { method: first.method ?? "POST", path: first.path ?? "/", fields: first.fields };
    // What the bodies say (JSON-RPC methods, SQL), each with its own call's values left out.
    const rpcMethods = new Set<string>();
    let sql: "read" | "write" | undefined;
    let modelCall = false;
    // No kept text, or a body that could not be read (cut at 32 KiB): what it is cannot be told.
    let unread = false;
    for (const w of writes) {
      const facts = w.bodyFacts?.(argumentValues(this.#writes.get(w.id)?.call?.args));
      if (facts === undefined || facts.unread === true) unread = true;
      for (const m of facts?.rpcMethods ?? []) rpcMethods.add(m);
      if (facts?.sql === "write" || (facts?.sql === "read" && sql === undefined)) sql = facts.sql;
      if (facts?.modelCall === true) modelCall = true;
    }
    const body: BodyFacts = {
      rpcMethods: [...rpcMethods],
      ...(sql === undefined ? {} : { sql }),
      ...(modelCall ? { modelCall: true as const } : {}),
      ...(unread ? { unread: true as const } : {}),
    };
    // The bodies' field names, for the test of new content (owner ruling 3 of October 29): unknown
    // when any write kept no text; an upload or other unreadable body when any one was.
    let shape: BodyShape | undefined;
    for (const w of writes) {
      const s = w.bodyShape?.(argumentValues(this.#writes.get(w.id)?.call?.args));
      if (s === undefined) {
        shape = undefined;
        break;
      }
      const kind: BodyKind =
        shape === undefined || shape.kind === s.kind
          ? s.kind
          : s.kind === "other" || s.kind === "unknown"
            ? s.kind
            : shape.kind;
      shape = { kind, fields: [...new Set([...(shape?.fields ?? []), ...s.fields])] };
    }
    const judged = judgeRepeat({
      tool: this.#tools.get(tool),
      write,
      digests: writes.map((w) => w.requestDigest?.()),
      body,
      values,
      bodyShape: shape,
    });
    // A set-aside repeat that was a paid model or search call: a flag for the report, no verdict.
    const paid =
      judged.shape !== undefined &&
      isPaidCall({
        method: write.method,
        host: first.host ?? "",
        path: write.path,
        shape: judged.shape,
        modelCall,
      });
    return paid ? { ...judged, paidCall: true as const } : judged;
  }

  /** What the server listed about a tool: its name, description and annotations. */
  readonly #tools = new Map<string, ToolFacts>();

  describe(tool: Record<string, unknown>): void {
    const name = String(tool.name);
    const annotations =
      typeof tool.annotations === "object" && tool.annotations !== null
        ? (tool.annotations as NonNullable<ToolFacts["annotations"]>)
        : null;
    this.#tools.set(name, {
      name,
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      annotations,
    });
  }

  /**
   * The evidence for the writes one scenario made at one of `tool`'s own places that repeated: why
   * the place is its own, how many tools wrote there, whether the writes carried the call's
   * content, and the body's field names (values the call was given left out).
   */
  evidenceAt(
    tool: string,
    scenario: ScenarioId,
    writes: readonly ObservedEffect[],
    final: TrafficJudgement,
    writeSignals: readonly string[] = [],
  ): RepeatEvidence {
    const first = writes[0];
    const endpoint = first === undefined ? "" : endpointKey(first);
    const judged = final.roleFor(tool, endpoint, "call");
    const why =
      judged.why === "own-path" || judged.why === "own-content" ? judged.why : ("listed" as const);
    const contents = writes.map((w) => this.#writes.get(w.id)?.content ?? null);
    const carriedContent = contents.some((c) => c === false)
      ? false
      : contents.length > 0 && contents.every((c) => c === true)
        ? true
        : null;
    let kind: BodyKind | undefined;
    const fields = new Set<string>();
    for (const w of writes) {
      const shape = w.bodyShape?.(argumentValues(this.#writes.get(w.id)?.call?.args));
      if (shape === undefined) continue;
      kind ??= shape.kind;
      for (const f of shape.fields) fields.add(f);
    }
    const group = groupRequests(writes)[0];
    return {
      method: group?.method ?? "POST",
      host: group?.host ?? "an unnamed address",
      path: group?.path ?? "/",
      ...(first?.fields === undefined || first.fields === "" ? {} : { operations: first.fields }),
      count: writes.length,
      scenarios: [scenario],
      why,
      toolsAtPlace: final.toolsAt(endpoint),
      carriedContent,
      writeSignals: [...writeSignals].slice(0, 10),
      bodyShape: { kind: kind ?? "unknown", fields: [...fields].sort().slice(0, MAX_SHAPE_FIELDS) },
    };
  }
}
