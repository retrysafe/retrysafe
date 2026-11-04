import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { type OperationRecord, type OperationState, openLedger } from "@retrysafe/core";
import { fakeServerCommand, type StdioServerConfig } from "@retrysafe/tester";
import {
  type StdioProxy,
  type StdioProxyExit,
  type StdioProxyOptions,
  startStdioProxy,
} from "../src/index.js";

export interface Reply {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: Record<string, unknown> };
  method?: string;
  params?: Record<string, unknown>;
}

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "retrysafe-proxy-"));
}

/** Writes a fake-server config file and returns the command that runs the server with it. */
export function fakeServer(dir: string, config: StdioServerConfig) {
  const path = join(dir, `fake-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(path, JSON.stringify(config));
  return fakeServerCommand(path);
}

export function mockServerCommand(logPath: string, extraArgs: readonly string[] = []) {
  const script = fileURLToPath(new URL("./mock-server.ts", import.meta.url));
  return {
    command: process.execPath,
    args: ["--experimental-strip-types", "--no-warnings", script, "--log", logPath, ...extraArgs],
  };
}

/** The client side of a proxy: writes requests, reads every line the proxy sends back. */
export class Client {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  /** Every line the proxy wrote, exactly as written. */
  readonly rawLines: string[] = [];
  readonly messages: Reply[] = [];
  readonly #waiting = new Map<number | string, (reply: Reply) => void>();
  readonly #matchers: Array<{ test: (r: Reply) => boolean; resolve: (r: Reply) => void }> = [];
  #next = 1;

  constructor() {
    createInterface({ input: this.output }).on("line", (text) => {
      this.rawLines.push(text);
      const reply = JSON.parse(text) as Reply;
      this.messages.push(reply);
      if (reply.id !== null && reply.method === undefined) this.#waiting.get(reply.id)?.(reply);
      for (const matcher of this.#matchers) if (matcher.test(reply)) matcher.resolve(reply);
    });
  }

  sendRaw(text: string): void {
    this.input.write(`${text}\n`);
  }

  send(message: unknown): void {
    this.sendRaw(JSON.stringify(message));
  }

  request(method: string, params: Record<string, unknown> = { _meta: {} }): Promise<Reply> {
    return this.requestWithId(this.#next++, method, params);
  }

  requestWithId(
    id: number | string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<Reply> {
    const reply = new Promise<Reply>((resolve) => this.#waiting.set(id, resolve));
    this.send({ jsonrpc: "2.0", id, method, params });
    return reply;
  }

  /** `tools/call` for `tool`. `operationId` goes in `_meta` the way a client that supports it would. */
  call(tool: string, args: Record<string, unknown>, operationId?: string): Promise<Reply> {
    return this.request("tools/call", {
      name: tool,
      arguments: args,
      _meta: operationId === undefined ? {} : { "com.retrysafe/operation": { id: operationId } },
    });
  }

  /** Resolves with the first message (past or future) that matches. */
  when(test: (r: Reply) => boolean): Promise<Reply> {
    const past = this.messages.find(test);
    if (past !== undefined) return Promise.resolve(past);
    return new Promise((resolve) => this.#matchers.push({ test, resolve }));
  }

  end(): void {
    this.input.end();
  }
}

export interface Started {
  readonly client: Client;
  readonly proxy: StdioProxy;
  readonly ledgerPath: string;
  /** Closes the client's input and waits for the proxy to finish cleanly. */
  finish(): Promise<StdioProxyExit>;
}

const running: Started[] = [];

export async function startProxy(
  server: { command: string; args: readonly string[] },
  options: Partial<StdioProxyOptions> & { dir: string },
): Promise<Started> {
  const { dir, ...rest } = options;
  const client = new Client();
  const ledgerPath = rest.ledgerPath ?? join(dir, "ledger.db");
  mkdirSync(dir, { recursive: true });
  const proxy = await startStdioProxy({
    command: server.command,
    args: server.args,
    ledgerPath,
    serverId: "test-server",
    childStderr: "ignore",
    shutdownGraceMs: 10_000,
    ...rest,
    input: client.input,
    output: client.output,
  });
  const started: Started = {
    client,
    proxy,
    ledgerPath,
    async finish() {
      client.end();
      return proxy.done;
    },
  };
  running.push(started);
  return started;
}

/** Start a proxy and warm it up with an initialize round trip, so the server is surely ready. */
export async function startReady(
  server: { command: string; args: readonly string[] },
  options: Partial<StdioProxyOptions> & { dir: string },
): Promise<Started> {
  const started = await startProxy(server, options);
  await started.client.request("initialize", { protocolVersion: "2026-07-28", _meta: {} });
  return started;
}

export async function cleanup(): Promise<void> {
  for (const started of running.splice(0)) {
    started.client.end();
    await started.proxy.done.catch(() => undefined);
  }
}

export function readLog(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

export const CHARGE = { amount: 500, currency: "usd", customer: "cus_1" } as const;

const ALL_STATES: readonly OperationState[] = [
  "PLANNED",
  "DISPATCHED",
  "CONFIRMED",
  "FAILED_SAFE",
  "UNCERTAIN",
  "RECONCILING",
  "RECONCILED",
  "COMPENSATED",
];

/** Every operation in a ledger, read after the proxy has shut down. */
export function ledgerRecords(path: string): OperationRecord[] {
  const ledger = openLedger(path);
  try {
    return ALL_STATES.flatMap((s) => ledger.listByState(s));
  } finally {
    ledger.close();
  }
}
