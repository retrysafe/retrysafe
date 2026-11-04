/**
 * Stdio entry point for the fake MCP server: newline-delimited JSON-RPC on stdin/stdout.
 *
 * Over stdio, transport faults (fail-before-dispatch, commit-then-drop) and withheld responses
 * (timeout-after-commit, process-kill) all look the same to the peer: no response line.
 * Send the notification `retrysafe-fake/release-late-responses` to let withheld responses out.
 *
 * Configuration is a JSON file (`--config <path>` or env FAKE_SERVER_CONFIG). Latch-based
 * faults (hold-before-commit) and callbacks need in-process use and are rejected here.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { FakeProvider, type OperationConfig } from "./fake-provider.ts";
import {
  type CallRecord,
  FakeServer,
  type FakeServerConfig,
  type FakeToolConfig,
  type FakeToolName,
} from "./fake-server.ts";
import { FakeTransportError, type FaultRule } from "./faults.ts";

export const RELEASE_LATE_METHOD = "retrysafe-fake/release-late-responses";

/**
 * Environment variable naming a provider state file. Used when the config file does not set
 * `stateFile`, so a test harness can watch the effects of any fake server it starts.
 */
export const FAKE_PROVIDER_STATE_ENV = "RETRYSAFE_FAKE_PROVIDER_STATE";

/** The JSON-serialisable subset of server and provider configuration. */
export interface StdioServerConfig {
  readonly name?: string;
  readonly version?: string;
  readonly stateFile?: string;
  readonly operations?: Readonly<Record<string, OperationConfig>>;
  readonly defaultOperation?: OperationConfig;
  readonly tools?: Readonly<Partial<Record<FakeToolName, FakeToolConfig>>>;
  readonly honorArgumentKey?: boolean;
  readonly honorMetaKey?: boolean;
  readonly requireMeta?: boolean;
  readonly faults?: readonly FaultRule[];
  /**
   * Append one JSON line (a CallRecord) to this file for every tools/call that reaches the
   * server, so a test can see exactly what was sent, and how often, from outside the process.
   */
  readonly callLogFile?: string;
}

export function serverFromStdioConfig(config: StdioServerConfig): FakeServer {
  for (const rule of config.faults ?? []) {
    if (rule.fault.kind === "hold-before-commit") {
      throw new Error("hold-before-commit needs an in-process latch and cannot run over stdio");
    }
  }
  const provider = new FakeProvider({
    ...(config.operations === undefined ? {} : { operations: config.operations }),
    ...(config.defaultOperation === undefined ? {} : { defaultOperation: config.defaultOperation }),
    ...(config.stateFile === undefined ? {} : { stateFile: config.stateFile }),
  });
  const callLog = config.callLogFile;
  const serverConfig: FakeServerConfig = {
    provider,
    ...(config.name === undefined ? {} : { name: config.name }),
    ...(config.version === undefined ? {} : { version: config.version }),
    ...(config.tools === undefined ? {} : { tools: config.tools }),
    ...(config.honorArgumentKey === undefined ? {} : { honorArgumentKey: config.honorArgumentKey }),
    ...(config.honorMetaKey === undefined ? {} : { honorMetaKey: config.honorMetaKey }),
    ...(config.requireMeta === undefined ? {} : { requireMeta: config.requireMeta }),
    ...(config.faults === undefined ? {} : { faults: config.faults }),
    ...(callLog === undefined
      ? {}
      : {
          onCall: (record: CallRecord) => appendFileSync(callLog, `${JSON.stringify(record)}\n`),
        }),
  };
  return new FakeServer(serverConfig);
}

/** Serve JSON-RPC lines from `input` to `output` until `input` ends. */
export async function runStdioServer(
  server: FakeServer,
  input: Readable,
  output: Writable,
): Promise<void> {
  const inFlight = new Set<Promise<void>>();
  const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });

  const write = (message: unknown): void => {
    output.write(`${JSON.stringify(message)}\n`);
  };

  const serve = async (line: string): Promise<void> => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (
      typeof message === "object" &&
      message !== null &&
      (message as { method?: unknown }).method === RELEASE_LATE_METHOD
    ) {
      server.releaseLateResponses();
      return;
    }
    // Settled via onWithheld: a withheld response will not finish on its own.
    let release: () => void = () => {};
    const parked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const work = (async () => {
      try {
        const response = await server.handleMessage(message, { onWithheld: release });
        if (response !== null) write(response);
      } catch (error) {
        if (!(error instanceof FakeTransportError)) throw error;
        // Not sent or dropped: the peer simply never hears back.
      }
    })();
    const tracked = Promise.race([work, parked]).then(
      () => undefined,
      () => undefined,
    );
    inFlight.add(tracked);
    tracked.finally(() => inFlight.delete(tracked));
    // Keep `work` rejections visible instead of silently losing them.
    work.catch((error: unknown) => {
      process.stderr.write(`fake server error: ${String(error)}\n`);
    });
  };

  for await (const line of lines) {
    if (line.trim() !== "") void serve(line);
  }
  while (inFlight.size > 0) await Promise.all([...inFlight]);
}

export function loadStdioConfig(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): StdioServerConfig {
  const flag = argv.indexOf("--config");
  const path = flag >= 0 ? argv[flag + 1] : env.FAKE_SERVER_CONFIG;
  const config =
    path === undefined || path === ""
      ? {}
      : (JSON.parse(readFileSync(path, "utf8")) as StdioServerConfig);
  const stateFile = env[FAKE_PROVIDER_STATE_ENV];
  if (config.stateFile === undefined && stateFile !== undefined && stateFile !== "") {
    return { ...config, stateFile };
  }
  return config;
}

export interface FakeServerCommand {
  readonly command: string;
  readonly args: readonly string[];
}

/**
 * Command line that starts the stdio fake server, for spawning from tests. Works from source
 * (Node strips the types) and from the built package.
 */
export function fakeServerCommand(configPath?: string): FakeServerCommand {
  const fromSource = import.meta.url.endsWith(".ts");
  const bin = fileURLToPath(
    new URL(fromSource ? "./fake-server-bin.ts" : "./fake-server-bin.js", import.meta.url),
  );
  const args = [
    ...(fromSource ? ["--experimental-strip-types", "--no-warnings"] : []),
    bin,
    ...(configPath === undefined ? [] : ["--config", configPath]),
  ];
  return { command: process.execPath, args };
}
