/**
 * Fifth review regressions, acceptance level. The fifth review found that through the HTTP
 * runtime one client's cancel could flag another client's delivered call, so a deliberate
 * identical repeat was swallowed and reported as a plain success, and that a repeat
 * answer carried nothing to say it was a repeat. It also showed that two
 * re-issues at once, a crash between handing out a stored result and writing it, and a flag that
 * never expired could each turn into a second charge or a silent swallow.
 *
 * Two rules every test here checks: RetrySafe never causes a second charge, and it never answers
 * a call with an earlier result without saying so. R5-1 to R5-10 failed before the fix. R5-9 is a late
 * cancel that names a recently finished call. A cancel that names several guarded calls is
 * applied to all of them (R5-2, R5-3, R5-4): a wrong match yields only a marked repeat.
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
  type SeenRequest,
  startFakeHttpUpstream,
} from "../../packages/proxy/test/http-upstream.ts";
import { rpcBody } from "../../packages/proxy/test/rpc-body.ts";
import { createStripeServer } from "../../packages/servers/stripe/src/index.ts";
import { startFakeStripe } from "../../packages/servers/stripe/test/fake-stripe.ts";

const CHARGE = { amount: 500, currency: "usd", customer: "cus_1" } as const;
const EMAIL = { to: "a@example.com", subject: "hi", body: "hello" } as const;
const DAY = 86_400_000;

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

/** True when the reply hands back an earlier result and says so. */
function markedRepeat(body: Body | undefined): boolean {
  const marker = body?.result?._meta?.["com.retrysafe/repeat"] as
    | { repeat_of_earlier_call?: unknown }
    | undefined;
  return (
    marker?.repeat_of_earlier_call === true &&
    body?.result?.structuredContent?.retrysafe === undefined
  );
}

// ---------------------------------------------------------------------------------------------
// HTTP runtime: several clients, each choosing its own request ids.

interface HttpRig {
  readonly upstream: FakeHttpUpstream;
  readonly proxy: HttpProxy;
  /** Releases calls held by `hold`, in order. */
  release(tool: string): void;
  post(body: unknown, signal?: AbortSignal): Promise<Body>;
  charge(id: number): Promise<Body>;
  email(id: number): Promise<Body>;
  cancel(requestId: number): Promise<Body>;
  count(tool: string): number;
}

/** `hold` names tools whose next calls wait at the upstream until released. */
async function httpRig(
  hold: Record<string, number> = {},
  extra: { recentCallRetentionMs?: number } = {},
): Promise<HttpRig> {
  const holds = new Map<string, Array<() => void>>();
  const remaining = new Map(Object.entries(hold));
  const upstream = await startFakeHttpUpstream({
    reply: "sse",
    requireMeta: true,
    intercept: async (request: SeenRequest) => {
      const body = request.body;
      const params = body?.params as { name?: string } | undefined;
      if (body?.method === "tools/call" && typeof params?.name === "string") {
        const left = remaining.get(params.name) ?? 0;
        if (left > 0) {
          remaining.set(params.name, left - 1);
          await new Promise<void>((ok) => {
            const queue = holds.get(params.name as string) ?? [];
            queue.push(ok);
            holds.set(params.name as string, queue);
          });
        }
      }
      return false;
    },
  });
  cleanups.push(() => upstream.close());
  const proxy = await startHttpProxy({
    upstreamUrl: upstream.url,
    listen: { port: 0 },
    ledgerPath: join(tempDir("retrysafe-r5-http-"), "ledger.db"),
    serverId: "fake-http-mcp",
    shutdownGraceMs: 2_000,
    ...extra,
  });
  cleanups.push(() => proxy.stop());
  const post = async (body: unknown, signal?: AbortSignal): Promise<Body> => {
    const message = body as { method?: string; params?: { name?: string } };
    const response = await fetch(proxy.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": message.method ?? "",
        ...(message.params?.name === undefined ? {} : { "mcp-name": message.params.name }),
      },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    });
    return (await rpcBody(response)) as Body;
  };
  const call = (id: number, name: string, args: object) =>
    post({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args, _meta: {} },
    });
  return {
    upstream,
    proxy,
    release(tool) {
      holds.get(tool)?.shift()?.();
    },
    post,
    charge: (id) => call(id, "create_charge", CHARGE),
    email: (id) => call(id, "send_email", EMAIL),
    cancel: (requestId) =>
      post({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId, reason: "timed out" },
      }),
    count: (tool) => upstream.fake.provider.count(tool),
  };
}

/** Waits until the upstream has seen `n` calls of `tool`. */
async function whenCalls(rig: HttpRig, tool: string, n: number): Promise<void> {
  const seen = () =>
    rig.upstream
      .toolCalls()
      .filter((r) => (r.body?.params as { name?: string } | undefined)?.name === tool).length;
  while (seen() < n) await sleep(5);
}

describe("fifth review: HTTP cancels apply to every running or recently finished call with that request id", () => {
  it("R5-1 two clients share request id 1 and only one guarded call recently finished with it: another client's cancel lands there, and the deliberate repeat is marked, never silent (the reviewer's H5-2)", async () => {
    const rig = await httpRig();
    // Client A charges with request id 1, and gets its answer.
    const a1 = await rig.charge(1);
    expect(a1.result?.structuredContent).toMatchObject({ id: "create_charge_000001" });
    // Client B, whose ids also start at 1, cancels its own unguarded request 1. The runtime
    // cannot tell clients apart; the one guarded call with id 1 is A's, so it counts as
    // discarded. That is wrong here, but safe.
    await rig.cancel(1);
    // Client A deliberately charges the same customer the same amount again. It is not run, and
    // the answer says so in plain words, with how to do it a second time.
    const a2 = await rig.charge(2);
    expect(markedRepeat(a2)).toBe(true);
    expect(a2.result?.content?.[0]?.text).toBe(REPEAT_OF_EARLIER_CALL_TEXT);
    expect(a2.result?.structuredContent).toMatchObject({ id: "create_charge_000001" });
    expect(rig.count("create_charge")).toBe(1);
  });

  it("R5-9 H5-4: one client's cancel that arrives after its reply was written means it discarded that reply, so its re-issue gets the first charge back, marked", async () => {
    const rig = await httpRig();
    const a1 = await rig.charge(1);
    expect(a1.result?.structuredContent).toMatchObject({ id: "create_charge_000001" });
    // The client's timeout fired as the reply arrived: it cancels and ignores the reply.
    await rig.cancel(1);
    const a2 = await rig.charge(2);
    expect(rig.count("create_charge")).toBe(1);
    expect(a2.result?.structuredContent).toMatchObject({ id: "create_charge_000001" });
    expect(markedRepeat(a2)).toBe(true);
    // That answer was written: a deliberate identical charge after it is a new one.
    const a3 = await rig.charge(3);
    expect(markedRepeat(a3)).toBe(false);
    expect(rig.count("create_charge")).toBe(2);
  });

  it("R5-10 a late cancel is remembered only for the retention time", async () => {
    const rig = await httpRig({}, { recentCallRetentionMs: 50 });
    await rig.charge(1);
    await sleep(120);
    await rig.cancel(1);
    const a2 = await rig.charge(2);
    expect(markedRepeat(a2)).toBe(false);
    expect(rig.count("create_charge")).toBe(2);
  });

  it("R5-2 H5-3: A's late cancel while B's guarded call with the same id runs names two calls, so both count as not delivered: A is not charged twice, and B's repeat is marked, never silent", async () => {
    const rig = await httpRig({ send_email: 1 });
    // A: charge, request id 1. The reply is fully written; A's own timeout fired at that
    // moment, so A ignores it.
    const a1 = await rig.charge(1);
    expect(a1.result?.structuredContent).toMatchObject({ id: "create_charge_000001" });
    // B: an unrelated guarded call that also uses request id 1, still running.
    const b1 = rig.email(1);
    await whenCalls(rig, "send_email", 1);
    // A's cancel for its request 1 arrives now. It matches A's finished charge and B's running
    // email; the runtime cannot tell which was meant, so delivery of both is in doubt.
    await rig.cancel(1);
    rig.release("send_email");
    expect((await b1).result?.isError).toBe(false);
    // A re-issues with no operation ID: it gets its first charge back, marked. No second charge.
    const a2 = await rig.charge(2);
    expect(rig.count("create_charge")).toBe(1);
    expect(a2.result?.structuredContent).toMatchObject({ id: "create_charge_000001" });
    expect(markedRepeat(a2)).toBe(true);
    // B deliberately sends the same email again. It is not sent; the answer says so and says
    // how to do it deliberately: send it with a new operation ID.
    const b2 = await rig.email(2);
    expect(rig.count("send_email")).toBe(1);
    expect(markedRepeat(b2)).toBe(true);
    expect(b2.result?.content?.[0]?.text).toBe(REPEAT_OF_EARLIER_CALL_TEXT);
    expect(REPEAT_OF_EARLIER_CALL_TEXT).toContain("it will run again as a new action");
  });

  it("R5-3 two clients' calls run with the same request id and one cancel arrives: both count as not delivered, so neither is charged twice and both repeats are marked", async () => {
    const rig = await httpRig({ create_charge: 1, send_email: 1 });
    const a = rig.charge(7);
    const b = rig.email(7);
    await whenCalls(rig, "create_charge", 1);
    await whenCalls(rig, "send_email", 1);
    await rig.cancel(7);
    rig.release("create_charge");
    rig.release("send_email");
    expect((await a).result?.isError).toBe(false);
    expect((await b).result?.isError).toBe(false);
    // Whichever client sent the cancel, its re-issue gets its first result back. The other
    // client's identical call gets a marked repeat it can override with a new operation ID.
    const a2 = await rig.charge(8);
    const b2 = await rig.email(8);
    expect(markedRepeat(a2)).toBe(true);
    expect(markedRepeat(b2)).toBe(true);
    expect(rig.count("create_charge")).toBe(1);
    expect(rig.count("send_email")).toBe(1);
  });

  it("R5-4 a cancel while one client's call runs and another client's call with the same id recently finished: both count as not delivered, so the canceller is not charged twice", async () => {
    const rig = await httpRig({ create_charge: 1 });
    // A's charge, request id 1, is running at the upstream.
    const a1 = rig.charge(1).catch(() => ({}) as Body);
    await whenCalls(rig, "create_charge", 1);
    // B's email, also request id 1, starts and finishes; B gets its answer.
    expect((await rig.email(1)).result?.isError).toBe(false);
    // A gives up and cancels its request 1, keeping the connection open; then it succeeds.
    await rig.cancel(1);
    rig.release("create_charge");
    const firstId = (await a1).result?.structuredContent?.id;
    expect(firstId).toMatch(/^create_charge_/);
    // A's re-issue gets its first charge back, marked; nothing is sent.
    const a2 = await rig.charge(2);
    expect(rig.count("create_charge")).toBe(1);
    expect(a2.result?.structuredContent?.id).toBe(firstId);
    expect(markedRepeat(a2)).toBe(true);
    // B's identical email is answered with B's first email, marked, not silently.
    const b2 = await rig.email(2);
    expect(markedRepeat(b2)).toBe(true);
    expect(rig.count("send_email")).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------
// Stdio runtime: two identical re-issues at once.

const GATED = fileURLToPath(new URL("./helpers/gated-charge-server.mjs", import.meta.url));

describe("fifth review: a stored result is handed out until it is written", () => {
  it("R5-5 stdio runtime: two identical re-issues at once both get the stored result, marked, and neither sends", async () => {
    const dir = tempDir("retrysafe-r5-stdio-");
    const input = new PassThrough();
    const output = new PassThrough();
    const proxy = await startStdioProxy({
      command: process.execPath,
      args: [GATED, dir],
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
    const waiting = new Map<number, (body: Body) => void>();
    createInterface({ input: output }).on("line", (text) => {
      const body = JSON.parse(text) as Body;
      if (typeof body.id === "number") waiting.get(body.id)?.(body);
    });
    const reply = (id: number) => new Promise<Body>((ok) => waiting.set(id, ok));
    const line = (message: unknown) => `${JSON.stringify(message)}\n`;
    const charge = (id: number) =>
      line({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "create_charge", arguments: CHARGE, _meta: {} },
      });
    const charges = () =>
      existsSync(join(dir, "charges.jsonl"))
        ? readFileSync(join(dir, "charges.jsonl"), "utf8").split("\n").filter(Boolean).length
        : 0;
    for (let n = 1; n <= 3; n++) writeFileSync(join(dir, `release-${n}`), "");

    const init = reply(0);
    input.write(line({ jsonrpc: "2.0", id: 0, method: "initialize", params: { _meta: {} } }));
    await init;
    // The first charge succeeds, but the client's cancel crossed the reply: it ignores it.
    const first = reply(1);
    input.write(charge(1));
    expect((await first).result?.structuredContent).toMatchObject({ id: "ch_1" });
    input.write(
      line({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }),
    );
    // Two re-issues at once, in one write.
    const two = reply(2);
    const three = reply(3);
    input.write(charge(2) + charge(3));
    const answers = [await two, await three];
    expect(charges()).toBe(1);
    for (const answer of answers) {
      expect(answer.result?.structuredContent).toMatchObject({ id: "ch_1" });
      expect(markedRepeat(answer)).toBe(true);
      expect(answer.result?.content?.[0]?.text).toBe(REPEAT_OF_EARLIER_CALL_TEXT);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Hardened server: a crash before the stored result is written, and the flag's bounded life.

async function stripeRig(options: { ledgerPath?: string; clock?: () => Date } = {}) {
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
  const ledgerPath = options.ledgerPath ?? join(tempDir("retrysafe-r5-stripe-"), "ledger.db");
  const open = () =>
    createStripeServer({
      apiKey: fake.apiKey,
      baseUrl: fake.url,
      ledgerPath,
      fetch: fetchHeld,
      ...(options.clock === undefined ? {} : { clock: options.clock }),
    });
  return { fake, open, releaseFirst: () => releaseFirst(), ledgerPath };
}

const PI = { amount: 700, currency: "usd" };
function piCall(server: ReturnType<typeof createStripeServer>, id: number): Promise<Body> {
  return server.server.handle({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "create-payment-intent", arguments: PI, _meta: {} },
  }) as Promise<Body>;
}

/** The first payment intent succeeds after the client cancelled: its reply is not delivered. */
async function lostFirstIntent(rig: Awaited<ReturnType<typeof stripeRig>>) {
  const server = rig.open();
  const first = piCall(server, 1);
  while (rig.fake.count("create-payment-intent") < 1) await sleep(5);
  await server.server.handle({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 1, reason: "timed out" },
  });
  rig.releaseFirst();
  const answer = await first;
  return { server, firstId: answer.result?.structuredContent?.id };
}

describe("fifth review: the hardened server kit", () => {
  it("R5-6 a crash after the stored result is handed out and before it is written: the re-issue after restart gets it again, marked, no second charge", async () => {
    const rig = await stripeRig();
    const { server, firstId } = await lostFirstIntent(rig);
    expect(firstId).toMatch(/^pi_/);
    // The re-issue is answered from the ledger, and the process dies before the reply leaves:
    // no transport ever reports it written.
    const handedOut = await piCall(server, 2);
    expect(handedOut.result?.structuredContent?.id).toBe(firstId);
    server.close();
    // Restart on the same ledger. The client re-issues again.
    const restarted = rig.open();
    cleanups.push(() => restarted.close());
    const again = await piCall(restarted, 3);
    expect(again.result?.isError).not.toBe(true);
    expect(again.result?.structuredContent?.id).toBe(firstId);
    expect(markedRepeat(again)).toBe(true);
    expect(again.result?.content?.[0]?.text).toBe(REPEAT_OF_EARLIER_CALL_TEXT);
    expect(rig.fake.count("create-payment-intent")).toBe(1);
  });

  it("R5-7 the flag ends with the key lifetime: a deliberate identical payment intent two days later is a new one", async () => {
    let now = Date.now();
    const rig = await stripeRig({ clock: () => new Date(now) });
    const { server, firstId } = await lostFirstIntent(rig);
    cleanups.push(() => server.close());
    // The client never came back. Two days later, past Stripe's 24-hour key lifetime, someone
    // deliberately creates the same payment intent: it is a new action, not a silent swallow.
    now += 2 * DAY;
    const later = await piCall(server, 2);
    expect(later.result?.isError).not.toBe(true);
    expect(later.result?.structuredContent?.id).not.toBe(firstId);
    expect(markedRepeat(later)).toBe(false);
    expect(rig.fake.count("create-payment-intent")).toBe(2);
  });

  it("R5-8 over stdio, two connections to one server keep their request ids apart: one client's cancel never flags the other's call", async () => {
    const rig = await stripeRig();
    rig.releaseFirst();
    const server = rig.open();
    cleanups.push(() => server.close());
    const request = (id: number) =>
      `${JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "create-payment-intent", arguments: PI, _meta: {} },
      })}\n`;
    const connection = () => {
      const input = new PassThrough();
      const output = new PassThrough();
      const replies = new Map<number, (body: Body) => void>();
      createInterface({ input: output }).on("line", (text) => {
        const body = JSON.parse(text) as Body;
        if (typeof body.id === "number") replies.get(body.id)?.(body);
      });
      const served = serveStdio(server.server, { input, output });
      return {
        input,
        served,
        call(id: number) {
          const reply = new Promise<Body>((ok) => replies.set(id, ok));
          input.write(request(id));
          return reply;
        },
      };
    };
    const a = connection();
    const b = connection();
    const aFirst = await a.call(1);
    expect(aFirst.result?.structuredContent?.id).toMatch(/^pi_/);
    // Client B cancels its own request 1, which is not A's.
    b.input.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } })}\n`,
    );
    await sleep(20);
    // A deliberately creates the same payment intent again: a new one.
    const aSecond = await a.call(2);
    expect(markedRepeat(aSecond)).toBe(false);
    expect(aSecond.result?.structuredContent?.id).not.toBe(aFirst.result?.structuredContent?.id);
    expect(rig.fake.count("create-payment-intent")).toBe(2);
    a.input.end();
    b.input.end();
    await Promise.all([a.served, b.served]);
  });
});
