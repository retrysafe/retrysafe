/**
 * The stdio runtime's call time limit behaves like the HTTP runtime's.
 * `callTimeoutMs` is an idle limit that starts again at each message the server sends about the
 * call and stops counting while the server's question to the client is unanswered; `callMaxMs`
 * is an overall cap that counts while paused. (The HTTP runtime's own tests are PX-7, PX-11 and
 * PX-14 in protocol-2025-11-25-http.test.ts.)
 *
 * The server is a bare JSON-RPC script (helpers/stdio-ask-server.mjs) that answers `initialize`
 * with the version the client asked for, so each case runs under 2026-07-28 and under
 * 2025-11-25. The question is the server's own request to the client: elicitation, sampling or
 * roots. Times are small real times (an idle limit of 200 ms, an answer after 600 ms).
 *
 *   SL-1   a question answered after the idle limit: the call is not uncertain, the client gets
 *          "charged", exactly one charge (3 kinds of question x 2 protocol versions)
 *   SL-1b  the same with the official TypeScript client (2025-11-25) answering its own handler
 *   SL-2   once the client has answered, the idle limit runs again: a server that then goes quiet
 *          makes the call uncertain
 *   SL-3   the overall cap (callMaxMs) counts while a question waits: a question nobody answers
 *          ends the call uncertain at the cap, and the same operation ID is then blocked
 *   SL-4   the cap also ends a server that keeps sending progress for the call's own token
 *   SL-5   progress for some other call's token does not keep the call alive
 *   SL-6   a server that stays silent, with no question open, ends the call at the idle limit
 *   SL-7   a client that goes away: its unanswered questions no longer pause anything
 *   SL-8   callMaxMs must be a number above zero
 *   SL-9   a client that answers the question with an error still ends the pause (the call goes
 *          on and ends correctly, or ends at the idle limit if the server then goes quiet)
 *   SL-10  two calls sharing one question: both are held while it is open, both end "charged"
 *   SL-11  --call-max-ms on the run command reaches the stdio runtime
 *   SL-12  a server that withdraws its own question with a cancel notice holds the call until
 *          the cap (a longer wait, never a wrong result)
 *   SL-13  a client answer sent inside a JSON-RPC batch holds the call until the cap
 *   SL-14  once the cap has passed a profile's re-send with the same key is not sent: the
 *          server is not asked a second time
 *   LIMIT-STDIO-QUESTION-ID-1  two open server questions with the same id: one answer
 *          releases both, and the unanswered call ends uncertain (docs/limits.md)
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { type OperationRecord, type OperationState, openLedger } from "@retrysafe/core";
import { loadProfile } from "@retrysafe/profiles";
import { startStdioProxy } from "@retrysafe/proxy";
import { afterEach, describe, expect, it } from "vitest";
import { ReferenceTransport, StreamTransport } from "./helpers/sdk-client.js";

const SERVER = fileURLToPath(new URL("./helpers/stdio-ask-server.mjs", import.meta.url));
const CLI_BIN = fileURLToPath(new URL("../../packages/cli/dist/bin.js", import.meta.url));
const STRIPE_CREATE_PROFILE = fileURLToPath(
  new URL("../../profiles/stripe/payment_intents.create.yaml", import.meta.url),
);
const VERSIONS = ["2026-07-28", "2025-11-25"] as const;
const QUESTIONS = ["elicitation/create", "sampling/createMessage", "roots/list"] as const;
const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Message {
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function answerTo(method: string | undefined): Record<string, unknown> {
  if (method === "roots/list") return { roots: [] };
  if (method === "sampling/createMessage") {
    return { role: "assistant", model: "m", content: { type: "text", text: "yes" } };
  }
  return { action: "accept", content: {} };
}

/** A bare client: writes lines, reads lines, and answers the server's questions on a schedule. */
class RawClient {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly messages: Message[] = [];
  readonly #waiting = new Map<number, (reply: Message) => void>();
  #next = 1;

  /**
   * `answerAfterMs` undefined: never answer. `how.error`: answer with a JSON-RPC error. `how.batch`:
   * send the answer inside a one-item batch. `how.max`: stop answering after this many questions.
   */
  constructor(
    answerAfterMs: number | undefined,
    how: { error?: boolean; batch?: boolean; max?: number } = {},
  ) {
    let answered = 0;
    createInterface({ input: this.output }).on("line", (text) => {
      const message = JSON.parse(text) as Message;
      this.messages.push(message);
      if (message.method !== undefined && message.id !== undefined && message.id !== null) {
        const id = message.id;
        if (answerAfterMs === undefined) return;
        if (how.max !== undefined && answered >= how.max) return;
        answered += 1;
        void sleep(answerAfterMs).then(() => {
          const answer =
            how.error === true
              ? {
                  jsonrpc: "2.0",
                  id,
                  error: { code: -32603, message: "the user closed the dialog" },
                }
              : { jsonrpc: "2.0", id, result: answerTo(message.method) };
          this.send(how.batch === true ? [answer] : answer);
        });
        return;
      }
      if (typeof message.id === "number") this.#waiting.get(message.id)?.(message);
    });
  }

  send(message: unknown): void {
    this.input.write(`${JSON.stringify(message)}\n`);
  }

  request(method: string, params: Record<string, unknown>): Promise<Message> {
    const id = this.#next++;
    const reply = new Promise<Message>((ok) => this.#waiting.set(id, ok));
    this.send({ jsonrpc: "2.0", id, method, params });
    return reply;
  }

  call(operationId: string, behavior?: string): Promise<Message> {
    return this.request("tools/call", {
      name: "create_charge",
      arguments: behavior === undefined ? { amount: 1 } : { amount: 1, behavior },
      _meta: { "com.retrysafe/operation": { id: operationId }, progressToken: "pt-1" },
    });
  }
}

interface Rig {
  readonly client: RawClient;
  readonly dir: string;
  readonly ledgerPath: string;
  charges(): number;
  /** Ends the client's side and waits for the runtime to finish. */
  finish(): Promise<void>;
}

function charges(dir: string): number {
  const file = join(dir, "charges.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
}

async function startRig(
  mode: string,
  options: {
    version?: string;
    question?: string;
    answerAfterMs?: number;
    answer?: { error?: boolean; batch?: boolean; max?: number };
    /** Guard the tool with a keyed Effect Profile, so a lost reply can be recovered by a re-send. */
    keyed?: boolean;
    callTimeoutMs: number;
    callMaxMs?: number;
    shutdownGraceMs?: number;
  },
): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), "retrysafe-sl-"));
  const client = new RawClient(options.answerAfterMs, options.answer);
  const proxy = await startStdioProxy({
    command: process.execPath,
    args: [SERVER, dir, mode, ...(options.question === undefined ? [] : [options.question])],
    ledgerPath: join(dir, "ledger.db"),
    serverId: "stdio-limit",
    input: client.input,
    output: client.output,
    childStderr: "ignore",
    callTimeoutMs: options.callTimeoutMs,
    ...(options.callMaxMs === undefined ? {} : { callMaxMs: options.callMaxMs }),
    ...(options.keyed === true
      ? {
          profiles: { "stripe/payment_intents.create": loadProfile(STRIPE_CREATE_PROFILE) },
          toolProfileMap: { create_charge: "stripe/payment_intents.create" },
          keyCarriers: { create_charge: { kind: "arg", name: "idempotency_key" } },
        }
      : {}),
    shutdownGraceMs: options.shutdownGraceMs ?? 300,
  });
  let finished: Promise<void> | undefined;
  const finish = (): Promise<void> => {
    finished ??= (async () => {
      client.input.end();
      await proxy.done;
    })();
    return finished;
  };
  cleanups.push(finish);
  await client.request("initialize", {
    protocolVersion: options.version ?? "2026-07-28",
    _meta: {},
  });
  await client.request("tools/list", { _meta: {} });
  return { client, dir, ledgerPath: join(dir, "ledger.db"), charges: () => charges(dir), finish };
}

const STATES: readonly OperationState[] = [
  "PLANNED",
  "DISPATCHED",
  "CONFIRMED",
  "FAILED_SAFE",
  "UNCERTAIN",
  "RECONCILING",
  "RECONCILED",
  "COMPENSATED",
];

function record(ledgerPath: string, id: string): OperationRecord | undefined {
  const ledger = openLedger(ledgerPath);
  try {
    return STATES.flatMap((s) => ledger.listByState(s)).find((r) => r.operationId === id);
  } finally {
    ledger.close();
  }
}

/** Why each recorded step happened, as the ledger wrote it. */
function reasons(ledgerPath: string, id: string): string {
  const ledger = openLedger(ledgerPath);
  try {
    return ledger
      .events(id)
      .map((e) => e.reason)
      .join(" | ");
  } finally {
    ledger.close();
  }
}

function textOf(reply: Message): string {
  const content = reply.result?.content as Array<{ text: string }> | undefined;
  return content?.[0]?.text ?? "";
}

/** RetrySafe's own machine-readable answer, if the reply is one. */
function answerOf(reply: Message): Record<string, unknown> | undefined {
  const meta = reply.result?._meta as Record<string, unknown> | undefined;
  return meta?.["com.retrysafe/answer"] as Record<string, unknown> | undefined;
}

describe("the stdio runtime's call time limit: an idle limit that a question pauses, and an overall cap", () => {
  for (const version of VERSIONS) {
    for (const question of QUESTIONS) {
      it(`SL-1 ${version}: a ${question} question answered after longer than the idle limit: the call is not uncertain, one charge, the client gets "charged"`, async () => {
        // Wide margins: on a busy two-core CI runner, 200 ms of idle limit was once not enough for
        // the server to send its question or to reply after the answer (public CI, 27 December).
        // The answer still comes well after the idle limit, which is what this test is about.
        const rig = await startRig("ask", {
          version,
          question,
          answerAfterMs: 2_500,
          callTimeoutMs: 1_000,
        });
        const reply = await rig.client.call("OP-ASK");
        expect(answerOf(reply)).toBeUndefined();
        expect(reply.result?.isError).not.toBe(true);
        expect(textOf(reply)).toBe("charged ch_1");
        expect(rig.charges()).toBe(1);
        // The server's question reached the client as it was, and the client's answer the server.
        expect(rig.client.messages.filter((m) => m.method === question)).toHaveLength(1);
        await rig.finish();
        expect(record(rig.ledgerPath, "OP-ASK")?.state).toBe("CONFIRMED");
      });
    }
  }

  it("SL-1b the official TypeScript client (2025-11-25): the user confirms after longer than the idle limit, the client gets 'charged', one charge", async () => {
    const dir = mkdtempSync(join(tmpdir(), "retrysafe-sl-sdk-"));
    const input = new PassThrough();
    const output = new PassThrough();
    const proxy = await startStdioProxy({
      command: process.execPath,
      args: [SERVER, dir, "ask"],
      ledgerPath: join(dir, "ledger.db"),
      serverId: "stdio-limit-sdk",
      input,
      output,
      childStderr: "ignore",
      callTimeoutMs: 200,
      shutdownGraceMs: 300,
    });
    cleanups.push(async () => {
      input.end();
      await proxy.done;
    });
    const client = new Client(
      { name: "sl-client", version: "0" },
      { capabilities: { elicitation: { form: {} } } },
    );
    let asked = 0;
    client.setRequestHandler(ElicitRequestSchema, async () => {
      asked += 1;
      await sleep(600);
      return { action: "accept", content: {} };
    });
    const transport = new ReferenceTransport(new StreamTransport(input, output));
    await client.connect(transport);
    cleanups.push(() => client.close());
    expect(transport.negotiatedVersion).toBe("2025-11-25");
    const result = (await client.callTool({
      name: "create_charge",
      arguments: { amount: 1 },
      _meta: { idempotencyKey: "OP-SDK" },
    })) as { isError?: boolean; content: Array<{ text: string }>; _meta?: Record<string, unknown> };
    expect(asked).toBe(1);
    expect(result._meta?.["com.retrysafe/answer"]).toBeUndefined();
    expect(result.isError).not.toBe(true);
    expect(result.content[0]?.text).toBe("charged ch_1");
    expect(charges(dir)).toBe(1);
  });

  it("SL-2 once the client has answered, the idle limit runs again: a server that then goes quiet makes the call uncertain", async () => {
    const rig = await startRig("ask-quiet", { answerAfterMs: 500, callTimeoutMs: 200 });
    const started = performance.now();
    const reply = await rig.client.call("OP-QUIET");
    const took = performance.now() - started;
    expect(answerOf(reply)).toMatchObject({ code: "retrysafe.uncertain" });
    // The answer came at about 500 ms; the idle limit then ran for 200 ms more.
    expect(took).toBeGreaterThan(650);
    expect(took).toBeLessThan(2_000);
    expect(rig.charges()).toBe(1);
    await rig.finish();
    expect(record(rig.ledgerPath, "OP-QUIET")?.state).toBe("UNCERTAIN");
  });

  it("SL-3 the overall cap (callMaxMs) counts while a question waits: a question nobody answers ends the call uncertain at the cap, and the same operation ID is then blocked", async () => {
    const rig = await startRig("ask-late", { callTimeoutMs: 200, callMaxMs: 700 });
    const started = performance.now();
    const reply = await rig.client.call("OP-CAP");
    const took = performance.now() - started;
    expect(answerOf(reply)).toMatchObject({ code: "retrysafe.uncertain" });
    // Held past the idle limit by the open question, ended by the cap and not before.
    expect(took).toBeGreaterThan(650);
    expect(took).toBeLessThan(1_600);
    // The client's answer is the usual "may or may not have happened" one.
    expect(textOf(reply)).toContain("may or may not have happened");
    expect(rig.charges()).toBe(1);
    // Blocked from a blind resend, as any uncertain call is.
    const again = await rig.client.call("OP-CAP");
    expect(answerOf(again)).toMatchObject({ code: "retrysafe.uncertain" });
    expect(rig.charges()).toBe(1);
    await rig.finish();
    expect(record(rig.ledgerPath, "OP-CAP")?.state).toBe("UNCERTAIN");
    // The ledger says the cap ended it, not the idle limit.
    expect(reasons(rig.ledgerPath, "OP-CAP")).toContain(
      "the call ran past the 700 ms overall limit",
    );
  });

  it("SL-4 the cap also ends a server that keeps sending progress for the call's own token: uncertain at the cap, blocked afterwards", async () => {
    const rig = await startRig("chatty", { callTimeoutMs: 300, callMaxMs: 900 });
    const started = performance.now();
    const reply = await rig.client.call("OP-CHATTY");
    const took = performance.now() - started;
    expect(answerOf(reply)).toMatchObject({ code: "retrysafe.uncertain" });
    // Progress every 100 ms kept it past the 300 ms idle limit.
    expect(took).toBeGreaterThan(850);
    expect(took).toBeLessThan(1_800);
    // The progress messages reached the client as they came.
    expect(
      rig.client.messages.filter((m) => m.method === "notifications/progress").length,
    ).toBeGreaterThan(4);
    const again = await rig.client.call("OP-CHATTY");
    expect(answerOf(again)).toMatchObject({ code: "retrysafe.uncertain" });
    expect(rig.charges()).toBe(1);
    await rig.finish();
    expect(reasons(rig.ledgerPath, "OP-CHATTY")).toContain(
      "the call ran past the 900 ms overall limit",
    );
  });

  it("SL-5 progress for some other call's token does not keep the call alive: it ends at the idle limit", async () => {
    const rig = await startRig("chatty-other", { callTimeoutMs: 300, callMaxMs: 5_000 });
    const started = performance.now();
    const reply = await rig.client.call("OP-OTHER");
    const took = performance.now() - started;
    expect(answerOf(reply)).toMatchObject({ code: "retrysafe.uncertain" });
    expect(took).toBeGreaterThan(250);
    expect(took).toBeLessThan(1_200);
    await rig.finish();
    expect(reasons(rig.ledgerPath, "OP-OTHER")).toContain("the server went quiet for 300 ms");
  });

  for (const version of VERSIONS) {
    it(`SL-6 ${version}: a server that stays silent with no question open ends the call at the idle limit, uncertain, blocked afterwards`, async () => {
      const rig = await startRig("quiet", { version, callTimeoutMs: 250 });
      const started = performance.now();
      const reply = await rig.client.call("OP-SILENT");
      const took = performance.now() - started;
      expect(answerOf(reply)).toMatchObject({ code: "retrysafe.uncertain" });
      expect(took).toBeGreaterThan(200);
      expect(took).toBeLessThan(1_200);
      const again = await rig.client.call("OP-SILENT");
      expect(answerOf(again)).toMatchObject({ code: "retrysafe.uncertain" });
      expect(rig.charges()).toBe(1);
      await rig.finish();
      expect(record(rig.ledgerPath, "OP-SILENT")?.state).toBe("UNCERTAIN");
      expect(reasons(rig.ledgerPath, "OP-SILENT")).toContain("the server went quiet for 250 ms");
    });
  }

  it("SL-7 a client that goes away: its unanswered question no longer pauses the call, which ends at the idle limit and not at the cap", async () => {
    const rig = await startRig("ask-late", {
      callTimeoutMs: 300,
      callMaxMs: 60_000,
      shutdownGraceMs: 2_000,
    });
    void rig.client.call("OP-GONE");
    await sleep(100);
    expect(rig.client.messages.some((m) => m.method === "elicitation/create")).toBe(true);
    rig.client.input.end();
    // The idle limit starts again once nobody can answer; the record shows it well before the
    // server is stopped (the grace is 2 s) and long before the 60 s cap.
    await sleep(900);
    expect(record(rig.ledgerPath, "OP-GONE")?.state).toBe("UNCERTAIN");
    await rig.finish();
  });

  it("SL-9 a client that answers the question with an error still ends the pause: the server goes on, one charge, the client gets 'charged'", async () => {
    const rig = await startRig("ask", {
      answerAfterMs: 600,
      answer: { error: true },
      callTimeoutMs: 200,
    });
    const reply = await rig.client.call("OP-ERR");
    expect(answerOf(reply)).toBeUndefined();
    expect(textOf(reply)).toBe("charged ch_1");
    expect(rig.charges()).toBe(1);
    await rig.finish();
    expect(record(rig.ledgerPath, "OP-ERR")?.state).toBe("CONFIRMED");
  });

  it("SL-9b an error answer ends the pause, so a server that then goes quiet makes the call uncertain at the answer plus the idle limit", async () => {
    const rig = await startRig("ask-quiet", {
      answerAfterMs: 600,
      answer: { error: true },
      callTimeoutMs: 200,
      callMaxMs: 5_000,
    });
    const started = performance.now();
    const reply = await rig.client.call("OP-ERR-QUIET");
    const took = performance.now() - started;
    expect(answerOf(reply)).toMatchObject({ code: "retrysafe.uncertain" });
    // The answer came at about 600 ms; the idle limit ran 200 ms more; the cap (5 s) was far off.
    expect(took).toBeGreaterThan(750);
    expect(took).toBeLessThan(2_000);
    expect(rig.charges()).toBe(1);
    await rig.finish();
    expect(record(rig.ledgerPath, "OP-ERR-QUIET")?.state).toBe("UNCERTAIN");
    expect(reasons(rig.ledgerPath, "OP-ERR-QUIET")).toContain("the server went quiet for 200 ms");
  });

  it("SL-10 two calls share one question: both are held while it is open and both end 'charged', one charge each", async () => {
    // Call A asks and the user answers after 1.5 s. Call B's server says nothing for 700 ms; on its
    // own that is longer than the 300 ms idle limit, but A's open question holds B too.
    const rig = await startRig("quiet", {
      answerAfterMs: 1_500,
      callTimeoutMs: 300,
      callMaxMs: 10_000,
    });
    const [a, b] = await Promise.all([
      rig.client.call("OP-SHARE-A", "ask"),
      rig.client.call("OP-SHARE-B", "slow"),
    ]);
    expect(answerOf(a)).toBeUndefined();
    expect(answerOf(b)).toBeUndefined();
    expect(textOf(a)).toMatch(/^charged ch_\d$/);
    expect(textOf(b)).toMatch(/^charged ch_\d$/);
    expect(rig.charges()).toBe(2);
    expect(rig.client.messages.filter((m) => m.method === "elicitation/create")).toHaveLength(1);
    await rig.finish();
    expect(record(rig.ledgerPath, "OP-SHARE-A")?.state).toBe("CONFIRMED");
    expect(record(rig.ledgerPath, "OP-SHARE-B")?.state).toBe("CONFIRMED");
  });

  it("SL-11 --call-max-ms on the run command reaches the stdio runtime: two calls held by a question nobody answers both end uncertain at the cap", async () => {
    if (!existsSync(CLI_BIN)) {
      execFileSync("pnpm", ["--filter", "retrysafe...", "run", "build"], {
        cwd: fileURLToPath(new URL("../..", import.meta.url)),
        stdio: "ignore",
      });
    }
    const dir = mkdtempSync(join(tmpdir(), "retrysafe-sl-cli-"));
    const ledgerPath = join(dir, "ledger.db");
    const child = spawn(
      process.execPath,
      [
        CLI_BIN,
        "run",
        "--ledger",
        ledgerPath,
        "--server-id",
        "sl-cli",
        "--call-timeout-ms",
        "300",
        "--call-max-ms",
        "1500",
        "--",
        process.execPath,
        SERVER,
        dir,
        "quiet",
      ],
      { stdio: ["pipe", "pipe", "ignore"] },
    );
    const exited = new Promise<void>((ok) => child.once("exit", () => ok()));
    cleanups.push(async () => {
      child.stdin.end();
      await exited;
    });
    const client = new RawClient(undefined);
    client.input.pipe(child.stdin);
    child.stdout.pipe(client.output);
    await client.request("initialize", { protocolVersion: "2025-11-25", _meta: {} });
    await client.request("tools/list", { _meta: {} });
    const started = performance.now();
    const [a, b] = await Promise.all([
      client.call("OP-CLI-A", "ask"),
      client.call("OP-CLI-B", "quiet"),
    ]);
    const took = performance.now() - started;
    expect(answerOf(a)).toMatchObject({ code: "retrysafe.uncertain" });
    expect(answerOf(b)).toMatchObject({ code: "retrysafe.uncertain" });
    // Held past the 300 ms idle limit by the open question, ended by the 1500 ms cap and not by
    // the 10 minute default.
    expect(took).toBeGreaterThan(1_400);
    expect(took).toBeLessThan(3_500);
    client.input.end();
    await exited;
    expect(reasons(ledgerPath, "OP-CLI-A")).toContain(
      "the call ran past the 1500 ms overall limit",
    );
    expect(reasons(ledgerPath, "OP-CLI-B")).toContain(
      "the call ran past the 1500 ms overall limit",
    );
  }, 20_000);

  it("SL-12 a server that withdraws its own question with a cancel notice holds the call until the cap, not the idle limit: a longer wait, never a wrong result", async () => {
    const rig = await startRig("ask-cancel", { callTimeoutMs: 200, callMaxMs: 1_200 });
    const started = performance.now();
    const reply = await rig.client.call("OP-WITHDRAWN");
    const took = performance.now() - started;
    expect(answerOf(reply)).toMatchObject({ code: "retrysafe.uncertain" });
    // The idle limit alone would have ended it near 500 ms (the cancel came at 300 ms).
    expect(took).toBeGreaterThan(1_100);
    expect(took).toBeLessThan(2_500);
    expect(rig.charges()).toBe(1);
    await rig.finish();
    expect(record(rig.ledgerPath, "OP-WITHDRAWN")?.state).toBe("UNCERTAIN");
    expect(reasons(rig.ledgerPath, "OP-WITHDRAWN")).toContain(
      "the call ran past the 1200 ms overall limit",
    );
  });

  it("SL-13 an answer sent inside a JSON-RPC batch does not end the pause: the call is held until the cap, never a wrong result", async () => {
    const rig = await startRig("ask-quiet", {
      answerAfterMs: 400,
      answer: { batch: true },
      callTimeoutMs: 200,
      callMaxMs: 1_200,
    });
    const started = performance.now();
    const reply = await rig.client.call("OP-BATCH");
    const took = performance.now() - started;
    expect(answerOf(reply)).toMatchObject({ code: "retrysafe.uncertain" });
    // Unbatched, the answer at 400 ms plus the idle limit would end it near 600 ms.
    expect(took).toBeGreaterThan(1_100);
    expect(took).toBeLessThan(2_500);
    // The server did get the answer (the batch was relayed as it came), so it charged once.
    expect(rig.charges()).toBe(1);
    await rig.finish();
    expect(record(rig.ledgerPath, "OP-BATCH")?.state).toBe("UNCERTAIN");
  });

  it("SL-14 once the overall limit has passed, a profile's re-send with the same key is not sent: the server is asked nothing a second time, the call ends uncertain", async () => {
    const rig = await startRig("ask-late", { keyed: true, callTimeoutMs: 300, callMaxMs: 800 });
    const started = performance.now();
    const reply = await rig.client.call("OP-NO-RESEND");
    const took = performance.now() - started;
    expect(answerOf(reply)).toMatchObject({ code: "retrysafe.uncertain" });
    expect(took).toBeGreaterThan(700);
    expect(took).toBeLessThan(2_000);
    // Give a send that should not happen time to show itself.
    await sleep(400);
    const calls = readFileSync(join(rig.dir, "calls.jsonl"), "utf8").split("\n").filter(Boolean);
    expect(calls).toHaveLength(1);
    expect(rig.client.messages.filter((m) => m.method === "elicitation/create")).toHaveLength(1);
    expect(rig.charges()).toBe(1);
    await rig.finish();
    expect(record(rig.ledgerPath, "OP-NO-RESEND")?.state).toBe("UNCERTAIN");
    expect(reasons(rig.ledgerPath, "OP-NO-RESEND")).toContain(
      "the call ran past the 800 ms overall limit",
    );
    // The re-send was recorded as not sent (one that went out and was given up on reads
    // "replay ambiguous").
    const ledger = openLedger(rig.ledgerPath);
    try {
      expect(ledger.attempts("OP-NO-RESEND").map((a) => a.endReason)).toContain("replay not_sent");
    } finally {
      ledger.close();
    }
  });

  it("LIMIT-STDIO-QUESTION-ID-1 two open server questions with the same id: one answer releases both, and the unanswered call ends uncertain; nothing runs twice", async () => {
    // Both calls' servers ask with the request id "dup-1" (JSON-RPC says ids must be unique). The
    // user answers once, after 500 ms. The runtime knows questions only by id, so that one answer
    // ends the pause for both calls; the server wakes only the first call, and the other call,
    // whose question is still open as far as the server is concerned, runs out its idle limit.
    const rig = await startRig("ask-same-id", {
      answerAfterMs: 500,
      answer: { max: 1 },
      callTimeoutMs: 300,
      callMaxMs: 10_000,
    });
    const replies = await Promise.all([rig.client.call("OP-DUP-A"), rig.client.call("OP-DUP-B")]);
    // The server wakes the first call that asked; which of the two that is does not matter here.
    const done = replies.filter((r) => answerOf(r) === undefined);
    const unclear = replies.filter((r) => answerOf(r)?.code === "retrysafe.uncertain");
    expect(done).toHaveLength(1);
    expect(unclear).toHaveLength(1);
    expect(textOf(done[0] as Message)).toMatch(/^charged ch_\d$/);
    // Two calls, two charges, and nothing sent again.
    expect(rig.charges()).toBe(2);
    expect(
      readFileSync(join(rig.dir, "calls.jsonl"), "utf8").split("\n").filter(Boolean),
    ).toHaveLength(2);
    expect(rig.client.messages.filter((m) => m.method === "elicitation/create")).toHaveLength(2);
    await rig.finish();
    const states = ["OP-DUP-A", "OP-DUP-B"].map((id) => record(rig.ledgerPath, id)?.state);
    expect([...states].sort()).toEqual(["CONFIRMED", "UNCERTAIN"]);
  });

  it("SL-8 callMaxMs must be a number above zero", async () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const dir = mkdtempSync(join(tmpdir(), "retrysafe-sl-bad-"));
      await expect(
        startStdioProxy({
          command: process.execPath,
          args: [SERVER, dir, "quiet"],
          ledgerPath: join(dir, "ledger.db"),
          serverId: "stdio-limit-bad",
          input: new PassThrough(),
          output: new PassThrough(),
          callMaxMs: bad,
        }),
      ).rejects.toThrow(/callMaxMs/);
    }
  });
});
