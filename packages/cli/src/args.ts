import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { McpKeyCarrier } from "@retrysafe/proxy";

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/**
 * One `--profile` flag: the tool, the profile file, and, if `:carrier=...` was given, how the MCP
 * server receives the idempotency key.
 */
export interface ProfileFlag {
  readonly tool: string;
  readonly path: string;
  readonly carrier: McpKeyCarrier | undefined;
}

export interface RunArgs {
  readonly ledger: string | undefined;
  readonly serverId: string;
  /** One per `--profile tool=path.yaml[:carrier=meta|arg:<name>|none]`. */
  readonly profiles: readonly ProfileFlag[];
  readonly trustAnnotations: boolean;
  readonly callTimeoutMs: number | undefined;
  /** The most one protected call may take in all. */
  readonly callMaxMs: number | undefined;
  readonly command: string;
  readonly commandArgs: readonly string[];
  readonly team: TeamFlags;
}

/** `--team-profiles`, `--dry-run` and `--site` of `retrysafe run`. */
export interface TeamFlags {
  readonly teamProfiles: boolean;
  /** With --team-profiles: print what would be fetched and run nothing. */
  readonly dryRun: boolean;
  readonly site: string | undefined;
}

const TEAM_OPTIONS = {
  "team-profiles": { type: "boolean" },
  "dry-run": { type: "boolean" },
  site: { type: "string" },
} as const;

function teamFlags(values: {
  "team-profiles"?: boolean | undefined;
  "dry-run"?: boolean | undefined;
  site?: string | undefined;
}): TeamFlags {
  const teamProfiles = values["team-profiles"] === true;
  const dryRun = values["dry-run"] === true;
  if (dryRun && !teamProfiles) {
    throw new UsageError(
      "--dry-run for run needs --team-profiles. Usage: retrysafe run --team-profiles --dry-run",
    );
  }
  if (values.site !== undefined && !teamProfiles) {
    throw new UsageError("--site for run needs --team-profiles.");
  }
  if (values.site === "") throw new UsageError("--site needs a web address.");
  return { teamProfiles, dryRun, site: values.site };
}

/**
 * A name for a server when `--server-id` is not given: the command's name plus a short hash of
 * the whole command line, for example `node-3f9a1c0b7d2e`. Two different servers never share a
 * name (and so never share a default ledger file), even when both are `node index.js` or both
 * are packages started through npx. A word that names an existing file or folder relative to
 * `cwd` is hashed as its absolute path, so the same relative command in two folders is two
 * servers, and the same absolute command from any folder is one. Any change to the command line
 * (another argument, a different key passed as an argument) is a new server with a new record;
 * pass --server-id for a name that never changes.
 */
export function defaultServerId(
  command: string,
  args: readonly string[],
  cwd: string = process.cwd(),
): string {
  const word = (value: string): string => {
    if (value === "" || value.startsWith("-") || isAbsolute(value)) return value;
    const full = resolve(cwd, value);
    return existsSync(full) ? full : value;
  };
  const line = JSON.stringify([command, ...args].map(word));
  const hash = createHash("sha256").update(line).digest("hex").slice(0, 12);
  return `${basename(command)}-${hash}`;
}

function usage<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

export interface RunHttpArgs {
  /** The MCP endpoint to protect. */
  readonly upstreamUrl: string;
  /** 0 picks a free port. */
  readonly port: number;
  readonly ledger: string | undefined;
  readonly serverId: string;
  readonly profiles: readonly ProfileFlag[];
  readonly trustAnnotations: boolean;
  readonly callTimeoutMs: number | undefined;
  /** The most one protected call may take in all. */
  readonly callMaxMs: number | undefined;
  readonly team: TeamFlags;
}

/**
 * A stable name for an HTTP server when `--server-id` is not given: host (with port) and path,
 * nothing secret. That already names one endpoint, so two different servers do not collide.
 * The query string is left out on purpose: it often carries a token, and a token that changes
 * must not start a new record that forgets actions still in doubt.
 */
export function defaultHttpServerId(upstreamUrl: string): string {
  try {
    const url = new URL(upstreamUrl);
    return `${url.host}${url.pathname}`.replace(/\/+$/, "");
  } catch {
    return upstreamUrl;
  }
}

/** True when `--http` appears in the options (before any `--`). */
export function isHttpRun(argv: readonly string[]): boolean {
  const split = argv.indexOf("--");
  const options = split < 0 ? argv : argv.slice(0, split);
  return options.some((a) => a === "--http" || a.startsWith("--http="));
}

/** The `:carrier=` ending of a `--profile` value, if it has one. */
const CARRIER_SUFFIX = /:carrier=([^:]*)(?::(.*))?$/;

function parseCarrier(spec: string, kind: string, name: string | undefined): McpKeyCarrier {
  if (kind === "meta" && name === undefined) return { kind: "meta" };
  if (kind === "none" && name === undefined) return { kind: "none" };
  if (kind === "arg" && name !== undefined && name.trim() !== "") return { kind: "arg", name };
  throw new UsageError(
    `--profile "${spec}": carrier must be "meta" (the server reads _meta.idempotencyKey), "arg:<name>" (the server takes the key as the tool argument <name>) or "none" (ignore any argument the server declares for its key).`,
  );
}

/**
 * `tool=path.yaml` or `tool=path.yaml:carrier=meta` or `tool=path.yaml:carrier=arg:<name>` or
 * `tool=path.yaml:carrier=none`.
 * Only a trailing `:carrier=` is read as a carrier, so a path with a colon in it still works.
 * The carrier says how the MCP server receives the idempotency key. It is never guessed from the
 * profile, which describes the provider and not the server in front of it, and it is never taken
 * from the server's own declaration in tools/list: that declaration is only used to read the
 * agent's operation ID. Without a `meta` or `arg:` carrier written here, a lost reply stays
 * uncertain and nothing is sent again. `none` makes RetrySafe ignore the server's declaration
 * for that tool altogether. Any carrier written here also fixes which argument, if any, is read
 * as the operation ID for that tool, replacing the rule the ledger kept from an earlier run.
 */
function parseProfileFlags(specs: readonly string[] | undefined): ProfileFlag[] {
  return (specs ?? []).map((spec) => {
    const eq = spec.indexOf("=");
    const tool = eq > 0 ? spec.slice(0, eq) : "";
    let path = eq > 0 ? spec.slice(eq + 1) : "";
    let carrier: McpKeyCarrier | undefined;
    const suffix = CARRIER_SUFFIX.exec(path);
    if (suffix !== null) {
      carrier = parseCarrier(spec, suffix[1] ?? "", suffix[2]);
      path = path.slice(0, suffix.index);
    }
    if (tool === "" || path === "") {
      throw new UsageError(`--profile needs tool=path.yaml, got "${spec}"`);
    }
    return { tool, path, carrier };
  });
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** `--env NAME=VALUE`. The value may be empty and may contain "=". */
function parseEnvFlags(specs: readonly string[] | undefined): { name: string; value: string }[] {
  return (specs ?? []).map((spec) => {
    const eq = spec.indexOf("=");
    const name = eq > 0 ? spec.slice(0, eq) : "";
    if (!ENV_NAME.test(name)) {
      throw new UsageError(
        `--env needs NAME=VALUE with a plain variable name. To copy a variable from your own environment, use --pass-env NAME.`,
      );
    }
    return { name, value: spec.slice(eq + 1) };
  });
}

function parsePassEnvFlags(specs: readonly string[] | undefined): string[] {
  return (specs ?? []).map((name) => {
    if (!ENV_NAME.test(name)) {
      throw new UsageError(
        `--pass-env needs the name of one variable, such as --pass-env MY_SETTING. To set a value, use --env NAME=VALUE.`,
      );
    }
    return name;
  });
}

function parseCallTimeout(raw: unknown): number | undefined {
  if (typeof raw !== "string") return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new UsageError(`--call-timeout-ms needs a whole number above zero, got "${raw}"`);
  }
  return value;
}

function parseCallMax(raw: unknown): number | undefined {
  if (typeof raw !== "string") return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new UsageError(`--call-max-ms needs a whole number above zero, got "${raw}"`);
  }
  return value;
}

/** `argv` is everything after `run`, with `--http <url>` in place of `-- <command>`. */
export function parseRunHttpArgs(argv: readonly string[]): RunHttpArgs {
  if (argv.includes("--")) {
    throw new UsageError("Use either --http <url> or -- <command>, not both.");
  }
  const { values, positionals } = usage(() =>
    parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        http: { type: "string" },
        port: { type: "string" },
        ledger: { type: "string" },
        "server-id": { type: "string" },
        profile: { type: "string", multiple: true },
        "trust-annotations": { type: "boolean" },
        "call-timeout-ms": { type: "string" },
        "call-max-ms": { type: "string" },
        ...TEAM_OPTIONS,
      },
    }),
  );
  if (positionals.length > 0) throw new UsageError(`Unexpected argument: ${positionals[0]}`);
  const upstreamUrl = values.http;
  if (typeof upstreamUrl !== "string" || upstreamUrl === "") {
    throw new UsageError("--http needs the server's URL. Usage: retrysafe run --http <url>");
  }
  let url: URL;
  try {
    url = new URL(upstreamUrl);
  } catch {
    throw new UsageError(
      `--http needs a full URL such as https://example.com/mcp, got "${upstreamUrl}"`,
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UsageError(`--http needs an http or https URL, got "${upstreamUrl}"`);
  }
  let port = 0;
  if (typeof values.port === "string") {
    port = Number(values.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535 || values.port.trim() === "") {
      throw new UsageError(`--port needs a whole number from 0 to 65535, got "${values.port}"`);
    }
  }
  const serverId = values["server-id"];
  return {
    upstreamUrl,
    port,
    ledger: typeof values.ledger === "string" ? values.ledger : undefined,
    serverId: typeof serverId === "string" ? serverId : defaultHttpServerId(upstreamUrl),
    profiles: parseProfileFlags(values.profile),
    trustAnnotations: values["trust-annotations"] === true,
    callTimeoutMs: parseCallTimeout(values["call-timeout-ms"]),
    callMaxMs: parseCallMax(values["call-max-ms"]),
    team: teamFlags(values),
  };
}

/**
 * `argv` is everything after `run`. The server command follows the first `--`. `cwd` is where
 * the command will run, for the default server id.
 */
export function parseRunArgs(argv: readonly string[], cwd: string = process.cwd()): RunArgs {
  const split = argv.indexOf("--");
  // A team-profiles dry run starts nothing, so it needs no command.
  const dryRunOnly = split < 0 && argv.includes("--team-profiles") && argv.includes("--dry-run");
  if (!dryRunOnly && (split < 0 || split === argv.length - 1)) {
    throw new UsageError(
      "Missing the server command. Usage: retrysafe run [options] -- <command> [args...]",
    );
  }
  const { values, positionals } = usage(() =>
    parseArgs({
      args: split < 0 ? [...argv] : argv.slice(0, split),
      allowPositionals: true,
      options: {
        ledger: { type: "string" },
        "server-id": { type: "string" },
        profile: { type: "string", multiple: true },
        "trust-annotations": { type: "boolean" },
        "call-timeout-ms": { type: "string" },
        "call-max-ms": { type: "string" },
        ...TEAM_OPTIONS,
      },
    }),
  );
  if (positionals.length > 0) {
    throw new UsageError(`Unexpected argument before "--": ${positionals[0]}`);
  }
  const command = split < 0 ? "" : (argv[split + 1] as string);
  const commandArgs = split < 0 ? [] : argv.slice(split + 2);

  const profiles = parseProfileFlags(values.profile);
  const callTimeoutMs = parseCallTimeout(values["call-timeout-ms"]);
  const callMaxMs = parseCallMax(values["call-max-ms"]);

  const serverId = values["server-id"];
  return {
    ledger: typeof values.ledger === "string" ? values.ledger : undefined,
    serverId: typeof serverId === "string" ? serverId : defaultServerId(command, commandArgs, cwd),
    profiles,
    trustAnnotations: values["trust-annotations"] === true,
    callTimeoutMs,
    callMaxMs,
    command,
    commandArgs,
    team: teamFlags(values),
  };
}

export interface OpsListArgs {
  readonly ledger: string | undefined;
  /** Read this server's default ledger in the per-user state folder. */
  readonly serverId: string | undefined;
  readonly state: string | undefined;
}

export function parseOpsListArgs(argv: readonly string[]): OpsListArgs {
  const { values, positionals } = usage(() =>
    parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        ledger: { type: "string" },
        "server-id": { type: "string" },
        state: { type: "string" },
      },
    }),
  );
  if (positionals.length > 0) throw new UsageError(`Unexpected argument: ${positionals[0]}`);
  const serverId = values["server-id"];
  if (typeof serverId === "string" && serverId === "") {
    throw new UsageError("--server-id needs a name");
  }
  return {
    ledger: typeof values.ledger === "string" ? values.ledger : undefined,
    serverId: typeof serverId === "string" ? serverId : undefined,
    state: typeof values.state === "string" ? values.state : undefined,
  };
}

export interface OpsResolveArgs {
  readonly operationId: string;
  /** What the person found: it happened, or it did not. */
  readonly resolution: "confirmed" | "not_executed";
  /** Undefined when not given: the resolver refuses with a plain message. */
  readonly note: string | undefined;
  readonly ledger: string | undefined;
  readonly serverId: string | undefined;
}

/** `argv` is everything after `ops resolve`. */
export function parseOpsResolveArgs(argv: readonly string[]): OpsResolveArgs {
  const { values, positionals } = usage(() =>
    parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        confirmed: { type: "boolean" },
        "not-executed": { type: "boolean" },
        note: { type: "string" },
        ledger: { type: "string" },
        "server-id": { type: "string" },
      },
    }),
  );
  const operationId = positionals[0];
  if (operationId === undefined || operationId === "") {
    throw new UsageError(
      'ops resolve needs the operation ID. Usage: retrysafe ops resolve <operation-id> (--confirmed | --not-executed) --note "why"',
    );
  }
  if (positionals.length > 1) throw new UsageError(`Unexpected argument: ${positionals[1]}`);
  const confirmed = values.confirmed === true;
  const notExecuted = values["not-executed"] === true;
  if (confirmed === notExecuted) {
    throw new UsageError(
      confirmed
        ? "Choose one: --confirmed (it happened) or --not-executed (it did not), not both."
        : "Say what you found: --confirmed (it happened) or --not-executed (it did not).",
    );
  }
  const serverId = values["server-id"];
  if (typeof serverId === "string" && serverId === "") {
    throw new UsageError("--server-id needs a name");
  }
  return {
    operationId,
    resolution: confirmed ? "confirmed" : "not_executed",
    note: typeof values.note === "string" ? values.note : undefined,
    ledger: typeof values.ledger === "string" ? values.ledger : undefined,
    serverId: typeof serverId === "string" ? serverId : undefined,
  };
}

export interface TestArgs {
  /** Test only this tool. */
  readonly tool: string | undefined;
  /** Arguments for `tool`, as given. */
  readonly toolArgs: Record<string, unknown> | undefined;
  readonly out: string;
  readonly throughRuntime: boolean;
  readonly upload: boolean;
  /** `--env NAME=VALUE`, in order. Added to the server's scrubbed environment. */
  readonly env: readonly { readonly name: string; readonly value: string }[];
  /** `--pass-env NAME`: copy this one variable from the user's environment. */
  readonly passEnv: readonly string[];
  /** `--profile tool=file[:carrier=...]`: Effect Profiles that say where a tool takes its key. */
  readonly profiles: readonly ProfileFlag[];
  /** `--keep-home`: give the server your real home folder instead of an empty one. */
  readonly keepHome: boolean;
  /** `--http-fake <name>`: observe the server through the web-API fake of this provider. */
  readonly httpFake: string | undefined;
  /** A server address, for `retrysafe test <url>`. */
  readonly url: string | undefined;
  readonly command: string | undefined;
  readonly commandArgs: readonly string[];
}

/** `argv` is everything after `test`. The server command follows the first `--`. */
export function parseTestArgs(argv: readonly string[]): TestArgs {
  const split = argv.indexOf("--");
  const before = split < 0 ? argv : argv.slice(0, split);
  const { values, positionals } = usage(() =>
    parseArgs({
      args: [...before],
      allowPositionals: true,
      options: {
        tool: { type: "string" },
        args: { type: "string" },
        out: { type: "string" },
        "through-runtime": { type: "boolean" },
        upload: { type: "boolean" },
        env: { type: "string", multiple: true },
        "pass-env": { type: "string", multiple: true },
        "keep-home": { type: "boolean" },
        profile: { type: "string", multiple: true },
        "http-fake": { type: "string" },
      },
    }),
  );
  let toolArgs: Record<string, unknown> | undefined;
  if (typeof values.args === "string") {
    if (typeof values.tool !== "string") {
      throw new UsageError("--args needs --tool to say which tool the arguments are for.");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(values.args);
    } catch {
      // The value is never echoed: it may hold a key.
      throw new UsageError(
        `--args needs a JSON object such as '{"amount": 500}'. The value given is not valid JSON.`,
      );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new UsageError(
        `--args needs a JSON object such as '{"amount": 500}'. The value given is not an object.`,
      );
    }
    toolArgs = parsed as Record<string, unknown>;
  }
  const common = {
    tool: typeof values.tool === "string" ? values.tool : undefined,
    toolArgs,
    out: typeof values.out === "string" ? values.out : "retrysafe-report",
    throughRuntime: values["through-runtime"] === true,
    upload: values.upload === true,
    env: parseEnvFlags(values.env),
    passEnv: parsePassEnvFlags(values["pass-env"]),
    profiles: parseProfileFlags(values.profile),
    keepHome: values["keep-home"] === true,
    httpFake: typeof values["http-fake"] === "string" ? values["http-fake"] : undefined,
  };
  if (common.httpFake === "") throw new UsageError("--http-fake needs a provider name.");
  if (positionals.length > 1) throw new UsageError(`Unexpected argument: ${positionals[1]}`);
  const url = positionals[0];
  if (url !== undefined) {
    if (split >= 0) throw new UsageError("Use either a URL or -- <command>, not both.");
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new UsageError(
        `A server address must be a full URL such as https://example.com/mcp, got "${url}"`,
      );
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new UsageError(`A server address must be an http or https URL, got "${url}"`);
    }
    return { ...common, url, command: undefined, commandArgs: [] };
  }
  if (split < 0 || split === argv.length - 1) {
    throw new UsageError(
      "Missing the server command. Usage: retrysafe test [options] -- <command> [args...]",
    );
  }
  return {
    ...common,
    url: undefined,
    command: argv[split + 1] as string,
    commandArgs: argv.slice(split + 2),
  };
}

export interface HistoryUploadArgs {
  /** One per `--ledger`. Empty: every ledger in the RetrySafe folder. */
  readonly ledgers: readonly string[];
  readonly site: string | undefined;
  readonly sinceDays: number | undefined;
  readonly includeSettledBy: boolean;
  readonly includeCi: boolean;
  readonly dryRun: boolean;
}

/** `argv` is everything after `history upload`. */
export function parseHistoryUploadArgs(argv: readonly string[]): HistoryUploadArgs {
  const { values, positionals } = usage(() =>
    parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        ledger: { type: "string", multiple: true },
        site: { type: "string" },
        "since-days": { type: "string" },
        "no-settled-by": { type: "boolean" },
        "no-ci": { type: "boolean" },
        "dry-run": { type: "boolean" },
      },
    }),
  );
  if (positionals.length > 0) throw new UsageError(`Unexpected argument: ${positionals[0]}`);
  let sinceDays: number | undefined;
  if (typeof values["since-days"] === "string") {
    const n = Number(values["since-days"]);
    if (!Number.isInteger(n) || n < 1 || n > 3650) {
      throw new UsageError("--since-days must be a whole number from 1 to 3650.");
    }
    sinceDays = n;
  }
  if (values.site === "") throw new UsageError("--site needs a web address.");
  if ((values.ledger ?? []).some((path) => path === "")) {
    throw new UsageError("--ledger needs a file.");
  }
  return {
    ledgers: values.ledger ?? [],
    site: typeof values.site === "string" ? values.site : undefined,
    sinceDays,
    includeSettledBy: values["no-settled-by"] !== true,
    includeCi: values["no-ci"] !== true,
    dryRun: values["dry-run"] === true,
  };
}
