/**
 * EG-034, fourth review: a re-issue after a success whose reply never reached the client.
 *
 * A client whose stream broke, or who cancelled, sends the request again as a NEW request (many
 * clients do; the specification does not require it). If the first call then succeeds at the provider, the client never saw that
 * success. Before this fix the runtime treated the client's re-issue as a new intent, sent it,
 * and the provider made a second charge that was reported as a plain success. Now the runtime
 * records the reply as not delivered, and the re-issue gets the original result back with
 * nothing sent. A deliberate identical call after the reply was delivered is still a new intent
 * (EG-003, EG-040).
 *
 * One named test per runtime: the HTTP runtime (the reproduction from review), the stdio runtime
 * (a cancel during the call, and a cancel just after the reply), and the hardened server kit.
 * Each failed before the fix, with a second charge. Every such answer is
 * now also marked as a repeat in plain words, so it is never silent, and these tests check that.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { REPEAT_OF_EARLIER_CALL_TEXT } from "@retrysafe/core";
import { type HttpProxy, startHttpProxy, startStdioProxy } from "@retrysafe/proxy";
import { serveStdio } from "@retrysafe/sdk";
import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeHttpUpstream,
  startFakeHttpUpstream,
} from "../../packages/proxy/test/http-upstream.ts";
import { rpcBody } from "../../packages/proxy/test/rpc-body.ts";
import { createStripeServer } from "../../packages/servers/stripe/src/index.ts";
import { startFakeStripe } from "../../packages/servers/stripe/test/fake-stripe.ts";

const CHARGE = { amount: 500, currency: "usd", customer: "cus_1" } as const;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function sleep(ms: number): Promise<void> {
  return new Promise((ok) => setTimeout(ok, ms));
}

interface Body {
  id?: number | string;
  result?: {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    _meta?: Record<string, unknown>;
    content?: Array<{ text?: string }>;
  };
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

describe("EG-034 re-issue after a success the client never received", () => {
  it("EG-034 HTTP runtime: client hangs up, upstream then succeeds, the re-issue gets the original result and is not charged again", async () => {
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((ok) => {
      releaseFirst = ok;
    });
    let toolCalls = 0;
    const upstream: FakeHttpUpstream = await startFakeHttpUpstream({
      reply: "sse",
      requireMeta: true,
      // The first charge is answered only when the test says so, after the client has gone.
      intercept: async (request) => {
        if (request.body?.method === "tools/call") {
          toolCalls += 1;
          if (toolCalls === 1) await firstHeld;
        }
        return false;
      },
    });
    cleanups.push(() => upstream.close());
    const ledgerPath = join(tempDir("retrysafe-eg034u-"), "ledger.db");
    const proxy: HttpProxy = await startHttpProxy({
      upstreamUrl: upstream.url,
      listen: { port: 0 },
      ledgerPath,
      serverId: "fake-http-mcp",
      shutdownGraceMs: 2_000,
    });
    cleanups.push(() => proxy.stop());

    let nextId = 1;
    const issue = async (signal?: AbortSignal): Promise<{ id: number; body: Body }> => {
      const id = nextId++;
      const response = await fetch(proxy.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": "create_charge",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "create_charge", arguments: CHARGE, _meta: {} },
        }),
        ...(signal === undefined ? {} : { signal }),
      });
      return { id, body: (await rpcBody(response)) as Body };
    };

    // 1. The client calls, and hangs up 100 ms later, before any answer.
    const abort = new AbortController();
    const first = issue(abort.signal).then(
      () => "answered",
      () => "broken",
    );
    await sleep(100);
    abort.abort();
    expect(await first).toBe("broken");
    await sleep(100);

    // 2. The upstream now succeeds: the provider has one charge the client never heard about.
    releaseFirst();

    // 3. The client re-issues the way many clients do: new request id, no operation ID. While the
    //    first call is running it hears "in progress"; after that it must get the first result.
    let reissue: { id: number; body: Body } | undefined;
    for (let i = 0; i < 200; i++) {
      const reply = await issue();
      if (reply.body.error?.data?.code !== "idempotency_key_in_progress") {
        reissue = reply;
        break;
      }
      await sleep(20);
    }
    expect(reissue).toBeDefined();
    expect(reissue?.body.id).toBe(reissue?.id);
    expect(reissue?.body.result?.isError).toBe(false);
    // The original result: the first charge, not a new one, marked as a repeat.
    expect(reissue?.body.result?.structuredContent).toMatchObject({ id: "create_charge_000001" });
    expect(reissue?.body.result?.structuredContent?.retrysafe).toBeUndefined();
    expect(reissue?.body.result?._meta?.["com.retrysafe/repeat"]).toMatchObject({
      repeat_of_earlier_call: true,
    });
    expect(reissue?.body.result?.content?.[0]?.text).toBe(REPEAT_OF_EARLIER_CALL_TEXT);
    expect(upstream.fake.provider.count("create_charge")).toBe(1);
    expect(upstream.toolCalls()).toHaveLength(1);

    // 4. That reply was delivered. A deliberate identical call now is a new action (EG-003,
    //    EG-040): it is sent and makes a second charge, as asked.
    const deliberate = await issue();
    expect(deliberate.body.result?.structuredContent).toMatchObject({ id: "create_charge_000002" });
    expect(upstream.fake.provider.count("create_charge")).toBe(2);
  });

  const SERVER = fileURLToPath(new URL("./helpers/gated-charge-server.mjs", import.meta.url));

  async function stdioRuntime() {
    const dir = tempDir("retrysafe-eg034s-");
    const input = new PassThrough();
    const output = new PassThrough();
    const proxy = await startStdioProxy({
      command: process.execPath,
      args: [SERVER, dir],
      ledgerPath: join(dir, "ledger.db"),
      serverId: "gated",
      input,
      output,
      childStderr: "ignore",
      shutdownGraceMs: 2_000,
    });
    cleanups.push(async () => {
      input.end();
      await proxy.done;
    });
    const replies = new Map<number, Body>();
    const waiting = new Map<number, (body: Body) => void>();
    createInterface({ input: output }).on("line", (text) => {
      const body = JSON.parse(text) as Body;
      if (typeof body.id !== "number") return;
      replies.set(body.id, body);
      waiting.get(body.id)?.(body);
    });
    let nextId = 1;
    const send = (message: unknown) => input.write(`${JSON.stringify(message)}\n`);
    const call = (): { id: number; reply: Promise<Body> } => {
      const id = nextId++;
      const reply = new Promise<Body>((ok) => waiting.set(id, ok));
      send({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "create_charge", arguments: CHARGE, _meta: {} },
      });
      return { id, reply };
    };
    const cancel = (requestId: number) =>
      send({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId, reason: "timed out" },
      });
    const charges = () =>
      existsSync(join(dir, "charges.jsonl"))
        ? readFileSync(join(dir, "charges.jsonl"), "utf8").split("\n").filter(Boolean).length
        : 0;
    const release = (n: number) => writeFileSync(join(dir, `release-${n}`), "");
    const init = new Promise<Body>((ok) => waiting.set(0, ok));
    send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { _meta: {} } });
    await init;
    /** Re-issue until the answer is not "in progress". */
    const reissueUntilAnswered = async (): Promise<Body> => {
      for (let i = 0; i < 200; i++) {
        const body = await call().reply;
        if (body.error?.data?.code !== "idempotency_key_in_progress") return body;
        await sleep(20);
      }
      throw new Error("still in progress");
    };
    return { call, cancel, charges, release, replies, reissueUntilAnswered };
  }

  it("EG-034 stdio runtime: client cancels while the call runs, it then succeeds, the re-issue gets the original result", async () => {
    const rt = await stdioRuntime();
    const first = rt.call();
    while (rt.charges() < 1) await sleep(5);
    // The client gives up and cancels, as MCP clients do on a timeout.
    rt.cancel(first.id);
    // Re-issued while the first is still running: in progress, nothing sent.
    const early = await rt.call().reply;
    expect(early.error?.data?.code).toBe("idempotency_key_in_progress");
    // Now the server answers the first call; the client no longer reads that answer. Any later
    // charge is answered at once, so a forwarded re-issue shows up as a second charge.
    rt.release(1);
    rt.release(2);
    await first.reply;
    const reissue = await rt.reissueUntilAnswered();
    expect(reissue.result?.isError).not.toBe(true);
    expect(reissue.result?.structuredContent).toMatchObject({ id: "ch_1" });
    expect(reissue.result?.structuredContent?.retrysafe).toBeUndefined();
    expect(reissue.result?._meta?.["com.retrysafe/repeat"]).toMatchObject({
      repeat_of_earlier_call: true,
    });
    expect(reissue.result?.content?.[0]?.text).toBe(REPEAT_OF_EARLIER_CALL_TEXT);
    expect(rt.charges()).toBe(1);
    // Delivered now: a deliberate identical call is a new action. The runtime learns that the
    // repeat answer was written from the write callback. This test's client shares the
    // runtime's process and could otherwise answer before that callback runs; a real client is
    // another process and cannot. (If it could, it would get the marked repeat again: safe.)
    await new Promise((ok) => setImmediate(ok));
    const deliberate = await rt.call().reply;
    expect(deliberate.result?.structuredContent).toMatchObject({ id: "ch_2" });
    expect(rt.charges()).toBe(2);
  });

  it("EG-034 stdio runtime: a cancel that crosses the reply means the client ignores it, so the re-issue gets the original result", async () => {
    const rt = await stdioRuntime();
    rt.release(1);
    rt.release(2);
    const first = rt.call();
    const answered = await first.reply;
    expect(answered.result?.structuredContent).toMatchObject({ id: "ch_1" });
    // The client's timeout fired as the reply arrived: it cancels and will ignore the reply.
    rt.cancel(first.id);
    const reissue = await rt.call().reply;
    expect(reissue.result?.structuredContent).toMatchObject({ id: "ch_1" });
    expect(reissue.result?._meta?.["com.retrysafe/repeat"]).toMatchObject({
      repeat_of_earlier_call: true,
    });
    expect(rt.charges()).toBe(1);
  });

  it("EG-034 hardened server: a no-ID re-issue after a cancelled call that then succeeded is not charged again", async () => {
    const fake = await startFakeStripe();
    cleanups.push(() => fake.close());
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((ok) => {
      releaseFirst = ok;
    });
    let posts = 0;
    // Stripe commits at once; the answer to the first POST is held back.
    const fetchHeld = async (url: string, init: RequestInit): Promise<Response> => {
      const response = await fetch(url, init);
      if (init.method === "POST" && ++posts === 1) await firstHeld;
      return response;
    };
    const server = createStripeServer({
      apiKey: fake.apiKey,
      baseUrl: fake.url,
      ledgerPath: join(tempDir("retrysafe-eg034h-"), "ledger.db"),
      fetch: fetchHeld,
    });
    cleanups.push(() => server.close());
    const PI = { amount: 700, currency: "usd" };
    const call = (id: number) =>
      server.server.handle({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "create-payment-intent", arguments: PI, _meta: {} },
      }) as Promise<Body>;

    const first = call(1);
    while (fake.count("create-payment-intent") < 1) await sleep(5);
    await server.server.handle({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 1, reason: "timed out" },
    });
    const early = await call(2);
    expect(early.result?.structuredContent?.code).toBe("idempotency_key_in_progress");
    releaseFirst();
    const firstAnswer = await first;
    const firstId = firstAnswer.result?.structuredContent?.id;
    expect(firstId).toMatch(/^pi_/);

    const reissue = await call(3);
    expect(reissue.result?.isError).not.toBe(true);
    expect(reissue.result?.structuredContent?.id).toBe(firstId);
    expect(reissue.result?.structuredContent?.operation_id).toBe(
      firstAnswer.result?.structuredContent?.operation_id,
    );
    expect(reissue.result?.structuredContent?.retrysafe).toBeUndefined();
    expect(reissue.result?._meta?.["com.retrysafe/repeat"]).toMatchObject({
      repeat_of_earlier_call: true,
    });
    expect(reissue.result?.content?.[0]?.text).toBe(REPEAT_OF_EARLIER_CALL_TEXT);
    expect(fake.count("create-payment-intent")).toBe(1);

    // The transport reports the repeat answer written (here there is no transport, so the test
    // does it). Delivered now: a deliberate identical call is a new payment intent.
    server.server.replyDelivered(3);
    const deliberate = await call(4);
    expect(deliberate.result?.structuredContent?.id).not.toBe(firstId);
    expect(fake.count("create-payment-intent")).toBe(2);
  });

  it("EG-034 hardened server over stdio: the client goes away mid-call, and its re-issue on a new connection gets the original result", async () => {
    const fake = await startFakeStripe();
    cleanups.push(() => fake.close());
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((ok) => {
      releaseFirst = ok;
    });
    let posts = 0;
    const fetchHeld = async (url: string, init: RequestInit): Promise<Response> => {
      const response = await fetch(url, init);
      if (init.method === "POST" && ++posts === 1) await firstHeld;
      return response;
    };
    const server = createStripeServer({
      apiKey: fake.apiKey,
      baseUrl: fake.url,
      ledgerPath: join(tempDir("retrysafe-eg034h-"), "ledger.db"),
      fetch: fetchHeld,
    });
    cleanups.push(() => server.close());
    const PI = { amount: 900, currency: "usd" };
    const request = (id: number) =>
      `${JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "create-payment-intent", arguments: PI, _meta: {} },
      })}\n`;

    // Connection one: the call goes out, then the client closes its side.
    const in1 = new PassThrough();
    const out1 = new PassThrough();
    const served1 = serveStdio(server.server, { input: in1, output: out1 });
    in1.write(request(1));
    while (fake.count("create-payment-intent") < 1) await sleep(5);
    in1.end();
    await sleep(20);
    releaseFirst();
    await served1;

    // Connection two: the same client, restarted, re-issues the call with no operation ID.
    const in2 = new PassThrough();
    const out2 = new PassThrough();
    const lines: string[] = [];
    out2.on("data", (chunk: Buffer) => lines.push(String(chunk)));
    const served2 = serveStdio(server.server, { input: in2, output: out2 });
    in2.end(request(2));
    await served2;
    const reply = JSON.parse(lines.join("").trim()) as Body;
    expect(reply.result?.isError).not.toBe(true);
    expect(reply.result?.content?.[0]?.text).toBe(REPEAT_OF_EARLIER_CALL_TEXT);
    expect(String(reply.result?.content?.[1]?.text)).toContain("already created");
    expect(fake.count("create-payment-intent")).toBe(1);
  });
});
