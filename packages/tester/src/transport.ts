/**
 * The fault-injecting transport.
 *
 *   client <-> relay <-> server process
 *
 * The relay sits on the wire between an MCP client and any stdio MCP server. It knows nothing
 * about the server: it only reads newline-delimited JSON-RPC in both directions, and when a
 * `tools/call` matches a rule in the fault plan it drops, holds, breaks or kills. A third-party
 * server needs no hooks of its own.
 *
 * Every fault is announced to the client side with a `retrysafe-relay/event` notification, so a
 * test never has to wait on a real timer to learn that a reply is not coming. That is the same
 * as a client with an infinitely patient timeout: it still has to decide what to do next.
 *
 * The relay is also a command (`relayCommand`), so a runtime can wrap the relay instead of the
 * server, and the same faults land between the runtime and the server.
 */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

/** Notification the relay sends toward the client whenever it injects a fault. */
export const RELAY_EVENT_METHOD = "retrysafe-relay/event";
/** Notification the client sends to let held requests and responses go. */
export const RELAY_RELEASE_METHOD = "retrysafe-relay/release";

export type TransportFaultKind =
  /** The request never reaches the server. */
  | "drop-request"
  /** The request waits in the relay until released, then goes to the server. */
  | "hold-request"
  /** The server answers; the answer never reaches the client. */
  | "drop-response"
  /** The server answers; the answer waits in the relay until released. */
  | "hold-response"
  /** The server answers; the answer is lost and the client is told the stream broke. */
  | "break-stream"
  /** The server answers; the relay kills the server process and the answer is lost. */
  | "kill-server";

export interface TransportRule {
  readonly tool: string;
  /** 1-based number of the `tools/call` for this tool, a list of them, or every call. */
  readonly call: number | readonly number[] | "all";
  readonly fault: TransportFaultKind;
}

export type TransportPlan = readonly TransportRule[];

export type RelayEventName =
  | "request-dropped"
  | "request-held"
  | "request-released"
  | "response-dropped"
  | "response-held"
  | "response-released"
  /** A held request was released and the server's answer has now come back. */
  | "response-late"
  | "stream-broken"
  | "server-killed";

export interface RelayEvent {
  readonly event: RelayEventName;
  readonly requestId: string | number | null;
  readonly tool: string | null;
  readonly call: number | null;
}

/** A command line to run. */
export interface ServerCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /**
   * When true, `env` is the server's whole environment and nothing is inherited from this
   * process. When false or absent, `env` is added on top of this process's environment.
   */
  readonly exactEnv?: boolean;
  readonly cwd?: string;
  /**
   * Names in `env` that hold folders the caller copied or set, not values given on purpose (see
   * `ServerEnv.folderVariables`). The live-key check does not read their values as an AWS secret.
   */
  readonly folderVariables?: readonly string[];
}

/** The environment a launcher gives a spawned process for `server`. */
export function environmentFor(server: ServerCommand): NodeJS.ProcessEnv {
  return server.exactEnv === true ? { ...server.env } : { ...process.env, ...server.env };
}

export interface RelayOptions {
  readonly plan: TransportPlan;
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  /** Client side. */
  readonly input: Readable;
  readonly output: Writable;
  /** How long a server gets to exit after the client goes away before it is killed. Default 3000. */
  readonly killGraceMs?: number;
}

type JsonId = string | number;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is JsonId {
  return typeof value === "string" || typeof value === "number";
}

function idKey(id: JsonId): string {
  return `${typeof id}:${id}`;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function ruleMatchesCall(rule: TransportRule, tool: string, call: number): boolean {
  if (rule.tool !== tool) return false;
  if (rule.call === "all") return true;
  if (typeof rule.call === "number") return rule.call === call;
  return rule.call.includes(call);
}

interface Marked {
  readonly fault: TransportFaultKind;
  readonly tool: string;
  readonly call: number;
}

interface HeldRequest {
  readonly id: JsonId;
  readonly text: string;
  readonly tool: string;
  readonly call: number;
}

interface HeldResponse {
  readonly text: string;
  readonly id: JsonId;
  readonly tool: string;
  readonly call: number;
}

/**
 * Run the relay until the server has exited. Resolves with the exit code the relay should
 * use: 0 for a normal end or a kill the plan asked for, 1 if the server could not start.
 */
export async function runRelay(options: RelayOptions): Promise<number> {
  const child = spawn(options.command, [...(options.args ?? [])], {
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    stdio: ["pipe", "pipe", "inherit"],
  });
  try {
    await new Promise<void>((ok, fail) => {
      child.once("spawn", ok);
      child.once("error", fail);
    });
  } catch (error) {
    process.stderr.write(
      `retrysafe-relay: could not start "${options.command}": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
  const childIn = child.stdin;
  const childOut = child.stdout;
  if (childIn === null || childOut === null) {
    child.kill("SIGKILL");
    return 1;
  }
  childIn.on("error", () => {});
  options.output.on("error", () => {});

  const counts = new Map<string, number>();
  const marked = new Map<string, Marked>();
  const heldRequests: HeldRequest[] = [];
  const heldResponses: HeldResponse[] = [];
  const awaitingLate = new Map<string, Marked>();
  let serverRunning = true;

  const toClient = (text: string): void => {
    if (options.output.destroyed || options.output.writableEnded) return;
    options.output.write(`${text}\n`);
  };
  const event = (
    name: RelayEventName,
    id: JsonId | null,
    tool: string | null,
    call: number | null,
  ) => {
    const params: RelayEvent = { event: name, requestId: id, tool, call };
    toClient(JSON.stringify({ jsonrpc: "2.0", method: RELAY_EVENT_METHOD, params }));
  };
  const toServer = (text: string): void => {
    if (serverRunning && childIn.writable) childIn.write(`${text}\n`, () => {});
  };

  const release = (): void => {
    const requests = heldRequests.splice(0);
    for (const held of requests) {
      awaitingLate.set(idKey(held.id), { fault: "hold-request", tool: held.tool, call: held.call });
      event("request-released", held.id, held.tool, held.call);
      toServer(held.text);
    }
    const responses = heldResponses.splice(0);
    for (const held of responses) {
      toClient(held.text);
      event("response-released", held.id, held.tool, held.call);
    }
  };

  const onClientLine = (text: string): void => {
    if (text.trim() === "") return;
    const message = parse(text);
    if (isRecord(message) && message.method === RELAY_RELEASE_METHOD && message.id === undefined) {
      release();
      return;
    }
    if (
      isRecord(message) &&
      message.method === "tools/call" &&
      isId(message.id) &&
      isRecord(message.params) &&
      typeof message.params.name === "string"
    ) {
      const id = message.id;
      const tool = message.params.name;
      const call = (counts.get(tool) ?? 0) + 1;
      counts.set(tool, call);
      const rule = options.plan.find((r) => ruleMatchesCall(r, tool, call));
      switch (rule?.fault) {
        case "drop-request":
          event("request-dropped", id, tool, call);
          return;
        case "hold-request":
          heldRequests.push({ id, text, tool, call });
          event("request-held", id, tool, call);
          return;
        case "drop-response":
        case "hold-response":
        case "break-stream":
        case "kill-server":
          marked.set(idKey(id), { fault: rule.fault, tool, call });
          break;
        case undefined:
          break;
      }
    }
    toServer(text);
  };

  const onServerLine = (text: string): void => {
    if (text.trim() === "") return;
    const message = parse(text);
    if (isRecord(message) && message.method === undefined && isId(message.id)) {
      const key = idKey(message.id);
      const mark = marked.get(key);
      if (mark !== undefined) {
        marked.delete(key);
        switch (mark.fault) {
          case "drop-response":
            event("response-dropped", message.id, mark.tool, mark.call);
            return;
          case "hold-response":
            heldResponses.push({ text, id: message.id, tool: mark.tool, call: mark.call });
            event("response-held", message.id, mark.tool, mark.call);
            return;
          case "break-stream":
            event("stream-broken", message.id, mark.tool, mark.call);
            return;
          case "kill-server":
            event("server-killed", message.id, mark.tool, mark.call);
            child.kill("SIGKILL");
            return;
          default:
            break;
        }
      }
      const late = awaitingLate.get(key);
      if (late !== undefined) {
        awaitingLate.delete(key);
        toClient(text);
        event("response-late", message.id, late.tool, late.call);
        return;
      }
    }
    toClient(text);
  };

  const clientLines = createInterface({
    input: options.input,
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  const serverLines = createInterface({ input: childOut, crlfDelay: Number.POSITIVE_INFINITY });
  clientLines.on("line", onClientLine);
  serverLines.on("line", onServerLine);

  let killTimer: NodeJS.Timeout | undefined;
  const clientGone = (): void => {
    if (!serverRunning) return;
    if (childIn.writable) childIn.end();
    killTimer = setTimeout(() => {
      if (serverRunning) child.kill("SIGKILL");
    }, options.killGraceMs ?? 3000);
    killTimer.unref();
  };
  clientLines.once("close", clientGone);
  options.input.once("error", clientGone);

  const serverOutputClosed = new Promise<void>((ok) => serverLines.once("close", () => ok()));
  const exited = new Promise<void>((ok) => {
    child.once("close", () => ok());
  });
  child.once("exit", () => {
    serverRunning = false;
  });
  await exited;
  await serverOutputClosed;
  clearTimeout(killTimer);
  clientLines.close();
  return 0;
}

/**
 * How a caller hosts the relay itself, apart from the server behind it. Without this the relay is
 * started with the server's environment and folder, as a plain process. With it the relay gets
 * its own fixed environment and folder, and the server's environment and folder travel in a file
 * the relay reads at start-up (they are handed to the server and to nothing else). The scan uses
 * this so a hostile server cannot shape how the relay's own runtime starts, and wraps the relay's
 * command so it runs with no rights.
 */
export interface RelayHosting {
  /** The relay's whole environment (nothing is inherited). */
  readonly env: Readonly<Record<string, string>>;
  /** The relay's working folder, and where the handover file is written. The caller owns it. */
  readonly dir: string;
  /** Wraps the relay's command line, for instance to drop its rights. */
  readonly wrap?: (
    command: string,
    args: readonly string[],
  ) => { command: string; args: readonly string[] };
}

let handovers = 0;

/**
 * The command that runs `server` behind the relay with `plan`. Works from source (Node strips
 * the types) and from the built package.
 */
export function relayCommand(
  plan: TransportPlan,
  server: ServerCommand,
  hosting?: RelayHosting,
): ServerCommand {
  const fromSource = import.meta.url.endsWith(".ts");
  const bin = fileURLToPath(
    new URL(fromSource ? "./relay-bin.ts" : "./relay-bin.js", import.meta.url),
  );
  let handover: string[] = [];
  if (hosting !== undefined) {
    mkdirSync(hosting.dir, { recursive: true });
    handovers += 1;
    const file = join(hosting.dir, `server-env-${process.pid}-${handovers}.json`);
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(environmentFor(server))) {
      if (value !== undefined) env[name] = value;
    }
    writeFileSync(file, JSON.stringify(env), { mode: 0o644 });
    handover = [
      "--server-env-file",
      file,
      ...(server.cwd === undefined ? [] : ["--server-cwd", server.cwd]),
    ];
  }
  const args = [
    ...(fromSource ? ["--experimental-strip-types", "--no-warnings"] : []),
    bin,
    "--plan",
    JSON.stringify(plan),
    ...handover,
    "--",
    server.command,
    ...server.args,
  ];
  if (hosting !== undefined) {
    const wrapped = hosting.wrap?.(process.execPath, args) ?? {
      command: process.execPath,
      args,
    };
    return {
      command: wrapped.command,
      args: wrapped.args,
      env: hosting.env,
      exactEnv: true,
      cwd: hosting.dir,
    };
  }
  return {
    command: process.execPath,
    args,
    ...(server.env === undefined ? {} : { env: server.env }),
    ...(server.exactEnv === undefined ? {} : { exactEnv: server.exactEnv }),
    ...(server.cwd === undefined ? {} : { cwd: server.cwd }),
  };
}

/**
 * Read `--plan <json> [--server-env-file <path>] [--server-cwd <path>] -- <command> [args...]`.
 * Throws on a malformed command line.
 */
export function parseRelayArgs(argv: readonly string[]): {
  plan: TransportPlan;
  command: string;
  args: string[];
  serverEnvFile?: string;
  serverCwd?: string;
} {
  const split = argv.indexOf("--");
  if (split < 0 || split === argv.length - 1) {
    throw new Error("usage: relay-bin --plan <json> -- <server command> [args...]");
  }
  const before = argv.slice(0, split);
  const valueAfter = (flag: string): string | undefined => {
    const at = before.indexOf(flag);
    return at >= 0 ? before[at + 1] : undefined;
  };
  const raw = valueAfter("--plan");
  const plan: unknown = raw === undefined ? [] : JSON.parse(raw);
  if (!Array.isArray(plan)) throw new Error("--plan must be a JSON array of rules");
  const serverEnvFile = valueAfter("--server-env-file");
  const serverCwd = valueAfter("--server-cwd");
  return {
    plan: plan as TransportRule[],
    command: argv[split + 1] as string,
    args: argv.slice(split + 2),
    ...(serverEnvFile === undefined ? {} : { serverEnvFile }),
    ...(serverCwd === undefined ? {} : { serverCwd }),
  };
}
