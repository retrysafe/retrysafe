import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import {
  FakeProvider,
  fakeServerCommand,
  isJsonRpcFailure,
  type JsonRpcResponse,
  RELEASE_LATE_METHOD,
  type StdioServerConfig,
} from "../src/index.ts";
import { CHARGE } from "./helpers.ts";

class StdioPeer {
  readonly child: ChildProcess;
  readonly #waiting = new Map<number, (r: JsonRpcResponse) => void>();
  readonly #received: JsonRpcResponse[] = [];
  #next = 1;

  constructor(configPath?: string) {
    const { command, args } = fakeServerCommand(configPath);
    this.child = spawn(command, [...args], { stdio: ["pipe", "pipe", "ignore"] });
    if (this.child.stdout === null) throw new Error("no stdout");
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      const response = JSON.parse(line) as JsonRpcResponse;
      this.#received.push(response);
      if (typeof response.id === "number") this.#waiting.get(response.id)?.(response);
    });
  }

  /** Send a request and resolve with its response (never resolves if the server withholds it). */
  request(
    method: string,
    params: Record<string, unknown> = { _meta: {} },
  ): Promise<JsonRpcResponse> & { id: number } {
    const id = this.#next++;
    const promise = new Promise<JsonRpcResponse>((resolve) => this.#waiting.set(id, resolve));
    this.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return Object.assign(promise, { id });
  }

  notify(method: string): void {
    this.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
  }

  get responseCount(): number {
    return this.#received.length;
  }

  exited(): Promise<void> {
    return new Promise((resolve) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) resolve();
      else this.child.once("exit", () => resolve());
    });
  }

  async end(): Promise<void> {
    this.child.stdin?.end();
    await this.exited();
  }
}

const peers: StdioPeer[] = [];
function start(config?: StdioServerConfig): StdioPeer {
  let path: string | undefined;
  if (config !== undefined) {
    path = join(mkdtempSync(join(tmpdir(), "retrysafe-fake-cfg-")), "config.json");
    writeFileSync(path, JSON.stringify(config));
  }
  const peer = new StdioPeer(path);
  peers.push(peer);
  return peer;
}

afterEach(() => {
  for (const peer of peers.splice(0)) peer.child.kill("SIGKILL");
});

function callParams(
  name: string,
  args: Record<string, unknown>,
  meta: Record<string, unknown> = {},
) {
  return { name, arguments: args, _meta: meta };
}

/** Poll until `check` is true. Polling only waits for a file; nothing races against it. */
async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("stdio entry point", () => {
  it("answers initialize and tools/list over newline-delimited JSON-RPC", async () => {
    const peer = start();
    const init = await peer.request("initialize", { protocolVersion: "2026-07-28", _meta: {} });
    expect(isJsonRpcFailure(init)).toBe(false);
    expect((init as { result: { protocolVersion: string } }).result.protocolVersion).toBe(
      "2026-07-28",
    );

    const list = (await peer.request("tools/list")) as {
      result: { tools: Array<{ name: string; annotations?: unknown }> };
    };
    expect(list.result.tools.map((t) => t.name)).toEqual([
      "get_charge",
      "create_charge",
      "send_email",
    ]);
    expect(list.result.tools[0]?.annotations).toEqual({ readOnlyHint: true });
    await peer.end();
  });

  it("applies annotations from its JSON config", async () => {
    const peer = start({ tools: { create_charge: { annotations: { idempotentHint: true } } } });
    const list = (await peer.request("tools/list")) as {
      result: { tools: Array<{ name: string; annotations?: unknown }> };
    };
    expect(list.result.tools.find((t) => t.name === "create_charge")?.annotations).toEqual({
      idempotentHint: true,
    });
    await peer.end();
  });

  it("answers parse errors and ignores notifications", async () => {
    const peer = start();
    peer.child.stdin?.write("not json\n");
    peer.notify("notifications/initialized");
    const ping = await peer.request("ping");
    expect(isJsonRpcFailure(ping)).toBe(false);
    expect(peer.responseCount).toBe(2); // parse error, then ping
    await peer.end();
  });

  it("never answers fail-before-dispatch or commit-then-drop calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "retrysafe-fake-"));
    const stateFile = join(dir, "effects.jsonl");
    const peer = start({
      stateFile,
      faults: [
        { tool: "create_charge", call: 1, fault: { kind: "fail-before-dispatch" } },
        { tool: "create_charge", call: 2, fault: { kind: "commit-then-drop" } },
      ],
    });
    void peer.request("tools/call", callParams("create_charge", CHARGE));
    void peer.request("tools/call", callParams("create_charge", CHARGE));
    // ping is answered after both, so by now both faults have been processed.
    await peer.request("ping");
    expect(peer.responseCount).toBe(1);
    expect(FakeProvider.readEffects(stateFile)).toHaveLength(1);
    await peer.end();
  });

  it("withholds a timeout-after-commit response until told to release it", async () => {
    const stateFile = join(mkdtempSync(join(tmpdir(), "retrysafe-fake-")), "effects.jsonl");
    const peer = start({
      stateFile,
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "timeout-after-commit" } }],
    });
    const late = peer.request("tools/call", callParams("create_charge", CHARGE));
    await peer.request("ping");
    expect(FakeProvider.readEffects(stateFile)).toHaveLength(1);
    expect(peer.responseCount).toBe(1);
    peer.notify(RELEASE_LATE_METHOD);
    expect(isJsonRpcFailure(await late)).toBe(false);
    await peer.end();
  });

  it("rejects latch faults, which cannot cross a process boundary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "retrysafe-fake-cfg-"));
    const configPath = join(dir, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        faults: [
          { tool: "create_charge", call: 1, fault: { kind: "hold-before-commit", latch: {} } },
        ],
      }),
    );
    const peer = new StdioPeer(configPath);
    peers.push(peer);
    await peer.exited();
    expect(peer.child.exitCode).not.toBe(0);
  });
});

describe("cross-process effect observation", () => {
  it("the parent sees an effect committed by a child that is then SIGKILLed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "retrysafe-fake-"));
    const stateFile = join(dir, "effects.jsonl");
    const markerFile = join(dir, "marker.json");
    const config: StdioServerConfig = {
      stateFile,
      operations: { create_charge: { idempotency: "keyed" } },
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "process-kill", markerFile } }],
    };
    const first = start(config);
    const args = { ...CHARGE, idempotency_key: "k1" };
    void first.request("tools/call", callParams("create_charge", args));

    await until(() => existsSync(markerFile));
    first.child.kill("SIGKILL");
    await first.exited();

    // The parent reads what the dead child committed.
    const observer = new FakeProvider({ stateFile });
    expect(observer.count("create_charge")).toBe(1);
    expect(first.responseCount).toBe(0);
    const [effect] = observer.effects();
    expect(effect).toMatchObject({ idempotencyKey: "k1", args: CHARGE });

    // A fresh child on the same state file replays the key instead of repeating the effect.
    const second = start({ stateFile, operations: config.operations ?? {} });
    const replay = (await second.request("tools/call", callParams("create_charge", args))) as {
      result: { structuredContent: { id: string }; _meta: { replayed: boolean } };
    };
    expect(replay.result._meta.replayed).toBe(true);
    expect(replay.result.structuredContent.id).toBe(effect?.id);
    expect(observer.count("create_charge")).toBe(1);

    // Without the key, the same call is a real duplicate and the parent sees both.
    await second.request("tools/call", callParams("create_charge", CHARGE));
    expect(observer.count("create_charge")).toBe(2);
    await second.end();
  });

  it("records _meta received over stdio in effects' source calls", async () => {
    const stateFile = join(mkdtempSync(join(tmpdir(), "retrysafe-fake-")), "effects.jsonl");
    const peer = start({
      stateFile,
      honorMetaKey: true,
      operations: { create_charge: { idempotency: "keyed" } },
    });
    const meta = { idempotencyKey: "m1", "com.retrysafe/operation": { id: "01X", attempt: 1 } };
    await peer.request("tools/call", callParams("create_charge", CHARGE, meta));
    await peer.request("tools/call", callParams("create_charge", CHARGE, meta));
    expect(FakeProvider.readEffects(stateFile)).toHaveLength(1);
    expect(FakeProvider.readEffects(stateFile)[0]?.idempotencyKey).toBe("m1");
    await peer.end();
  });
});
