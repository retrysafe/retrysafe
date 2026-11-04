import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const SUPPORT = new URL("./", import.meta.url);

export function tempDir(prefix = "retrysafe-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** A clock that runs ahead of real time by an offset a test sets. Shared with child processes. */
export class TestClock {
  readonly file: string;
  #offset = 0;

  constructor(dir: string) {
    this.file = join(dir, "clock-offset-ms");
    writeFileSync(this.file, "0");
  }

  advance(ms: number): void {
    this.#offset += ms;
    writeFileSync(this.file, String(this.#offset));
  }

  now(): number {
    return Date.now() + this.#offset;
  }
}

/** Arguments for `node` that run a TypeScript entry file with the workspace packages as source. */
export function nodeArgsFor(entry: string, options: { fakeClock?: boolean } = {}): string[] {
  return [
    "--experimental-strip-types",
    "--no-warnings",
    "--import",
    fileURLToPath(new URL("register.mjs", SUPPORT)),
    ...(options.fakeClock === true
      ? ["--import", fileURLToPath(new URL("fake-clock.mjs", SUPPORT))]
      : []),
    entry,
  ];
}

export interface ToolReply {
  readonly isError: boolean;
  readonly structured: Record<string, unknown>;
  readonly text: string;
  readonly raw: Record<string, unknown>;
}

interface Pending {
  resolve(reply: Record<string, unknown>): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

/** A client for a server running as a real child process, speaking JSON-RPC over stdio. */
export class StdioClient {
  readonly child: ChildProcess;
  readonly stderr: string[] = [];
  readonly exited: Promise<number | null>;
  readonly #pending = new Map<number, Pending>();
  #next = 1;

  constructor(
    command: string,
    args: readonly string[],
    env: Record<string, string | undefined>,
    options: { readonly cwd?: string } = {},
  ) {
    this.child = spawn(command, [...args], {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr?.setEncoding("utf8");
    this.child.stderr?.on("data", (chunk: string) => this.stderr.push(chunk));
    if (this.child.stdout !== null) {
      createInterface({ input: this.child.stdout }).on("line", (text) => {
        const message = JSON.parse(text) as Record<string, unknown>;
        const id = message.id;
        if (typeof id !== "number") return;
        const waiting = this.#pending.get(id);
        if (waiting === undefined) return;
        this.#pending.delete(id);
        clearTimeout(waiting.timer);
        waiting.resolve(message);
      });
    }
    this.exited = new Promise((resolve) => {
      this.child.on("close", (code) => {
        for (const waiting of this.#pending.values()) {
          clearTimeout(waiting.timer);
          waiting.reject(new Error(`server exited (${code}): ${this.stderr.join("")}`));
        }
        this.#pending.clear();
        resolve(code);
      });
    });
  }

  request(
    method: string,
    params: Record<string, unknown> = { _meta: {} },
    timeoutMs = 30_000,
  ): Promise<Record<string, unknown>> {
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`no reply to ${method} within ${timeoutMs} ms: ${this.stderr.join("")}`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      this.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async initialize(): Promise<Record<string, unknown>> {
    const reply = await this.request("initialize", {
      protocolVersion: "2026-07-28",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
      _meta: {},
    });
    return reply;
  }

  async call(
    name: string,
    args: Record<string, unknown>,
    meta: Record<string, unknown> = {},
  ): Promise<ToolReply> {
    const reply = await this.request("tools/call", { name, arguments: args, _meta: meta });
    const result = reply.result as Record<string, unknown> | undefined;
    if (result === undefined) {
      return { isError: true, structured: { rpcError: reply.error }, text: "", raw: reply };
    }
    const content = result.content as { text?: string }[] | undefined;
    return {
      isError: result.isError === true,
      // What a client reads: the structured result, plus RetrySafe's own answer from
      // `_meta["com.retrysafe/answer"]` (the only place it is when the tool declares a schema).
      structured: {
        ...((result.structuredContent ?? {}) as Record<string, unknown>),
        ...(((result._meta as Record<string, unknown> | undefined)?.["com.retrysafe/answer"] ??
          {}) as Record<string, unknown>),
      },
      text: (content ?? []).map((c) => c.text ?? "").join("\n"),
      raw: reply,
    };
  }

  async close(): Promise<void> {
    this.child.stdin?.end();
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 10_000);
    await this.exited;
    clearTimeout(timer);
  }

  kill(): void {
    this.child.kill("SIGKILL");
  }
}
