import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { newOperationId, openLedger, transition } from "@retrysafe/core";
import { loadProfile } from "@retrysafe/profiles";
import { afterEach, describe, expect, it } from "vitest";
import { isNotSentError, SseEventParser, SseParser } from "../src/http-wire.js";
import { LedgerLockedError, lockPathFor, OPERATION_HEADER, startHttpProxy } from "../src/index.js";
import { CHARGE, ledgerRecords, tempDir } from "./harness.js";
import { answer, cleanup, errorOf, startRig, structured } from "./http-harness.js";

afterEach(cleanup);

/** A record from an unknown value, or an empty one. */
function at(value: unknown): Record<string, unknown> {
  return (value ?? {}) as Record<string, unknown>;
}

const HEADER = OPERATION_HEADER.toLowerCase();

describe("relay", () => {
  it("passes initialize, tools/list and unknown methods through, bytes and headers intact", async () => {
    const rig = await startRig();
    const init = await rig.post("initialize", { protocolVersion: "2026-07-28", _meta: {} });
    expect(at(init.json?.result).protocolVersion).toBe("2026-07-28");
    const list = await rig.post("tools/list", { _meta: {} });
    const tools = at(list.json?.result).tools as Array<{ name: string }>;
    expect(tools.map((t) => t.name)).toEqual(["get_charge", "create_charge", "send_email"]);
    const missing = await rig.post("no/such/method", { _meta: {} });
    expect(errorOf(missing).code).toBe(-32601);

    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 9,
      method: "ping",
      params: { _meta: {}, x: 1.0 },
    });
    await rig.postRaw(body, { "mcp-method": "ping", "x-custom": "yes" });
    const seen = rig.upstream.requests.at(-1);
    expect(seen?.raw).toBe(body);
    expect(seen?.headers["x-custom"]).toBe("yes");
    expect(seen?.headers["mcp-method"]).toBe("ping");
    expect(seen?.headers["mcp-protocol-version"]).toBe("2026-07-28");
    expect(seen?.headers[HEADER]).toBeUndefined();
  });

  it("carries MCP 2025-11-25: the protocol header and session id reach the upstream for both versions, and a session's GET and DELETE are relayed", async () => {
    const rig = await startRig({
      requireMeta: false,
      intercept: async (request, res) => {
        if (request.method !== "GET" && request.method !== "DELETE") return false;
        res.writeHead(request.method === "GET" ? 200 : 204, { "x-from-upstream": "yes" });
        res.end();
        return true;
      },
    });
    for (const version of ["2025-11-25", "2026-07-28"]) {
      const headers = { "mcp-protocol-version": version, "mcp-session-id": `session-${version}` };
      await rig.post("tools/list", { _meta: {} }, { headers });
      await rig.call("create_charge", CHARGE, undefined, { headers });
      for (const seen of rig.upstream.requests.slice(-2)) {
        expect(seen.headers["mcp-protocol-version"]).toBe(version);
        expect(seen.headers["mcp-session-id"]).toBe(`session-${version}`);
      }
    }
    const url = rig.proxy.url;
    const got = await fetch(url, { method: "GET", headers: { "mcp-session-id": "session-x" } });
    expect(got.status).toBe(200);
    expect(got.headers.get("x-from-upstream")).toBe("yes");
    const ended = await fetch(url, {
      method: "DELETE",
      headers: { "mcp-session-id": "session-x" },
    });
    expect(ended.status).toBe(204);
    expect(rig.upstream.requests.slice(-2).map((r) => r.method)).toEqual(["GET", "DELETE"]);
    // With no session id there is nothing to relay: 2026-07-28 has neither.
    const before = rig.upstream.requests.length;
    expect((await fetch(url, { method: "GET" })).status).toBe(405);
    expect((await fetch(url, { method: "DELETE" })).status).toBe(405);
    expect(rig.upstream.requests.length).toBe(before);
  });

  it("forwards an SSE reply for an unguarded call as a stream, untouched", async () => {
    const rig = await startRig({ reply: "sse" }, { trustServerAnnotations: true });
    await rig.post("tools/list", { _meta: {} });
    const created = await rig.call("create_charge", CHARGE);
    const charge = structured(created);
    // Read-only and trusted: not guarded, so the stream with its progress event arrives whole.
    const read = await rig.call("get_charge", { id: String(charge.id) });
    expect(read.headers.get("content-type")).toContain("text/event-stream");
    expect(read.messages).toHaveLength(2);
    expect(read.messages[0]?.method).toBe("notifications/progress");
    const seen = rig.upstream.toolCalls().at(-1);
    expect(seen?.headers[HEADER]).toBeUndefined();
    expect(at(seen?.body?.params)._meta).toEqual({});
  });

  it("caches annotations from a tools/list that came as SSE", async () => {
    const rig = await startRig(
      {
        intercept: async (request, res) => {
          if (request.body?.method !== "tools/list") return false;
          const message = {
            jsonrpc: "2.0",
            id: request.body.id,
            result: { tools: [{ name: "get_charge", annotations: { readOnlyHint: true } }] },
          };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(`: hi\r\nevent: message\r\ndata: ${JSON.stringify(message)}\r\n\r\n`);
          return true;
        },
      },
      { trustServerAnnotations: true },
    );
    await rig.post("tools/list", { _meta: {} });
    await rig.call("get_charge", { id: "x" });
    expect(rig.upstream.toolCalls().at(-1)?.headers[HEADER]).toBeUndefined();
  });

  it("treats a read-only label as untrusted by default and guards the call", async () => {
    const rig = await startRig();
    await rig.post("tools/list", { _meta: {} });
    await rig.call("get_charge", { id: "x" });
    expect(rig.upstream.toolCalls().at(-1)?.headers[HEADER]).toMatch(/^[0-9A-Z]{26}$/);
  });
});

describe("guarded tool calls", () => {
  it("sends the guard _meta and the operation header, keeps the client's _meta, answers under the client's id", async () => {
    const rig = await startRig();
    const operationId = "01KTESTTESTTESTTESTTESTTES";
    const reply = await rig.post(
      "tools/call",
      {
        name: "create_charge",
        arguments: CHARGE,
        _meta: { progressToken: "p1", "com.retrysafe/operation": { id: operationId } },
      },
      { id: 77, headers: { [OPERATION_HEADER]: "forged" } },
    );
    expect(reply.json?.id).toBe(77);
    expect(structured(reply).id).toBe(rig.upstream.fake.provider.effects()[0]?.id);

    const seen = rig.upstream.toolCalls()[0];
    expect(seen?.headers[HEADER]).toBe(operationId);
    expect(seen?.headers["mcp-method"]).toBe("tools/call");
    expect(seen?.headers["mcp-name"]).toBe("create_charge");
    expect(seen?.body?.id).toMatch(/^retrysafe:[0-9A-Z]{26}$/);
    expect(at(seen?.body?.params)._meta).toEqual({
      progressToken: "p1",
      "com.retrysafe/operation": { id: operationId, attempt: 1 },
      idempotencyKey: operationId,
    });
  });

  it("makes a new operation id when the client gave none, and the header matches _meta", async () => {
    const rig = await startRig({ reply: "sse" });
    const reply = await rig.call("create_charge", CHARGE);
    // A streamed upstream reply reaches the client as a stream, its progress
    // event first and RetrySafe's answer last (it was flattened to one JSON reply before).
    expect(reply.headers.get("content-type")).toContain("text/event-stream");
    expect(reply.messages.map((m) => m.method)).toEqual(["notifications/progress", undefined]);
    expect(reply.text).not.toMatch(/^id:/m);
    const seen = rig.upstream.toolCalls()[0];
    const meta = at(at(seen?.body?.params)._meta);
    expect(seen?.headers[HEADER]).toBe(meta.idempotencyKey);
    expect(rig.upstream.fake.provider.count("create_charge")).toBe(1);
  });

  it("same operation id twice is one effect; changed arguments are refused without sending", async () => {
    const rig = await startRig();
    const id = "01KTESTTESTTESTTESTTESTTES";
    await rig.call("create_charge", CHARGE, id);
    const again = await rig.call("create_charge", CHARGE, id);
    expect(structured(again).retrysafe).toBeUndefined();
    expect(
      (again.json?.result as { _meta?: Record<string, unknown> } | undefined)?._meta?.[
        "com.retrysafe/repeat"
      ],
    ).toMatchObject({ deduplicated: true });
    const changed = await rig.call("create_charge", { ...CHARGE, amount: 999 }, id);
    expect(errorOf(changed).data?.code).toBe("idempotency_key_conflict");
    expect(rig.upstream.toolCalls()).toHaveLength(1);
    expect(rig.upstream.fake.provider.count("create_charge")).toBe(1);
  });

  it("records the receipt and key lifetime from an Effect Profile", async () => {
    const profile = loadProfile(
      join(import.meta.dirname, "../../../profiles/resend/emails.send.yaml"),
    );
    const rig = await startRig(
      {},
      { profiles: { resend: profile }, toolProfileMap: { send_email: "resend" } },
    );
    const reply = await rig.call("send_email", { to: "a@example.com", subject: "s", body: "b" });
    await rig.proxy.stop();
    const [record] = ledgerRecords(rig.ledgerPath);
    expect(record?.state).toBe("CONFIRMED");
    expect(record?.classification.source).toBe("profile");
    expect(record?.receipt).toMatchObject({ field: "id", value: structured(reply).id });
  });
});

describe("how upstream replies map", () => {
  it("a reset connection after the provider committed is uncertain, and a re-issue is stopped", async () => {
    const rig = await startRig({
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "commit-then-drop" } }],
    });
    const first = await rig.call("create_charge", CHARGE);
    expect(first.status).toBe(200);
    expect(answer(first).code).toBe("retrysafe.uncertain");
    const second = await rig.call("create_charge", CHARGE);
    expect(answer(second).code).toBe("retrysafe.uncertain");
    expect(answer(second).operation_id).toBe(answer(first).operation_id);
    expect(rig.upstream.fake.provider.count("create_charge")).toBe(1);
    expect(rig.upstream.toolCalls()).toHaveLength(1);
  });

  it("an SSE stream that breaks mid-way is uncertain", async () => {
    const rig = await startRig({
      reply: "sse",
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "commit-then-drop" } }],
    });
    const first = await rig.call("create_charge", CHARGE);
    expect(answer(first).code).toBe("retrysafe.uncertain");
    expect(rig.upstream.fake.provider.count("create_charge")).toBe(1);
  });

  it("an SSE stream that ends cleanly before the final reply is uncertain", async () => {
    const rig = await startRig({
      intercept: (request, res) => {
        if (request.body?.method !== "tools/call") return false;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}\n\n`,
        );
        return true;
      },
    });
    const first = await rig.call("create_charge", CHARGE);
    expect(answer(first).code).toBe("retrysafe.uncertain");
  });

  it("a final reply with no closing blank line still counts", async () => {
    const rig = await startRig({
      intercept: (request, res) => {
        if (request.body?.method !== "tools/call") return false;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ jsonrpc: "2.0", id: request.body.id, result: { content: [] } })}`,
        );
        return true;
      },
    });
    const reply = await rig.call("create_charge", CHARGE);
    expect(reply.json?.result).toMatchObject({ content: [] });
  });

  it("a connection refused before anything is sent is a safe failure and may be retried", async () => {
    const dead = createServer();
    await new Promise<void>((ok) => dead.listen({ host: "127.0.0.1", port: 0 }, ok));
    const port = (dead.address() as AddressInfo).port;
    await new Promise<void>((ok) => dead.close(() => ok()));
    const rig = await startRig({}, { upstreamUrl: `http://127.0.0.1:${port}/mcp` });
    const id = "01KTESTTESTTESTTESTTESTTES";
    const reply = await rig.call("create_charge", CHARGE, id);
    expect(errorOf(reply).data?.code).toBe("retrysafe.not_sent");
    expect(errorOf(reply).message).toContain("did not run");
    await rig.proxy.stop();
    expect(ledgerRecords(rig.ledgerPath)[0]).toMatchObject({ state: "FAILED_SAFE" });
  });

  it.each([
    ["ECONNREFUSED", "failed_safe"],
    ["ENOTFOUND", "failed_safe"],
    ["EAI_AGAIN", "failed_safe"],
    ["UND_ERR_CONNECT_TIMEOUT", "failed_safe"],
    ["ECONNRESET", "UNCERTAIN"],
    ["EPIPE", "UNCERTAIN"],
    ["UND_ERR_SOCKET", "UNCERTAIN"],
    ["SOMETHING_ELSE", "UNCERTAIN"],
  ])("a fetch failure with cause %s ends %s", async (code, expected) => {
    const rig = await startRig(
      {},
      {
        fetch: async () => {
          throw new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code }) });
        },
      },
    );
    const reply = await rig.call("create_charge", CHARGE);
    await rig.proxy.stop();
    const [record] = ledgerRecords(rig.ledgerPath);
    if (expected === "failed_safe") {
      expect(errorOf(reply).data?.code).toBe("retrysafe.not_sent");
      expect(record?.state).toBe("FAILED_SAFE");
    } else {
      expect(answer(reply).code).toBe("retrysafe.uncertain");
      expect(record?.state).toBe("UNCERTAIN");
    }
  });

  it("a connect failure on only some addresses still counts as possibly sent", () => {
    const refused = Object.assign(new Error("r"), { code: "ECONNREFUSED" });
    const reset = Object.assign(new Error("r"), { code: "ECONNRESET" });
    expect(isNotSentError(Object.assign(new AggregateError([refused, refused])))).toBe(true);
    expect(isNotSentError(Object.assign(new AggregateError([refused, reset])))).toBe(false);
  });

  it.each([
    [500, "plain"],
    [502, "plain"],
    [503, "rpc"],
    [429, "plain"],
    [401, "plain"],
    [403, "plain"],
    [302, "redirect"],
    [400, "plain"],
    [400, "header-mismatch"],
    [400, "not-json"],
    [404, "plain"],
    [500, "invalid-request"],
  ])("HTTP %i (%s) is uncertain", async (status, flavor) => {
    const rig = await startRig({
      intercept: (request, res) => {
        if (request.body?.method !== "tools/call") return false;
        const headers: Record<string, string> =
          flavor === "redirect"
            ? { location: "http://127.0.0.1:1/never", "content-type": "text/plain" }
            : flavor === "not-json"
              ? { "content-type": "text/html" }
              : { "content-type": "application/json" };
        res.writeHead(status, headers);
        const code =
          flavor === "header-mismatch" ? -32020 : flavor === "invalid-request" ? -32600 : -32603;
        res.end(
          flavor === "plain" || flavor === "redirect"
            ? ""
            : flavor === "not-json"
              ? "<html>bad gateway</html>"
              : JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message: "x" } }),
        );
        return true;
      },
    });
    const reply = await rig.call("create_charge", CHARGE);
    expect(answer(reply).code).toBe("retrysafe.uncertain");
    await rig.proxy.stop();
    expect(ledgerRecords(rig.ledgerPath)[0]?.state).toBe("UNCERTAIN");
  });

  it.each([
    [400, -32700],
    [400, -32600],
    [404, -32601],
    [405, -32600],
    [400, -32602],
  ])(
    "HTTP %i with JSON-RPC error %i proves the tool never ran: safe failure, status and error passed on",
    async (status, code) => {
      const rig = await startRig({
        intercept: (request, res) => {
          if (request.body?.method !== "tools/call") return false;
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message: "nope" } }));
          return true;
        },
      });
      const reply = await rig.call("create_charge", CHARGE);
      expect(reply.status).toBe(status);
      expect(reply.json).toMatchObject({ jsonrpc: "2.0", id: 1, error: { code, message: "nope" } });
      await rig.proxy.stop();
      expect(ledgerRecords(rig.ledgerPath)[0]?.state).toBe("FAILED_SAFE");
    },
  );

  it("a 200 reply that is a tool error, or not a reply to this request, is uncertain", async () => {
    const flavors = ["tool-error", "wrong-id", "garbage", "empty-202", "not-an-object"] as const;
    for (const flavor of flavors) {
      const rig = await startRig({
        intercept: (request, res) => {
          if (request.body?.method !== "tools/call") return false;
          if (flavor === "empty-202") {
            res.writeHead(202).end();
            return true;
          }
          res.writeHead(200, { "content-type": "application/json" });
          if (flavor === "garbage") res.end("{not json");
          else if (flavor === "not-an-object") res.end("[1,2]");
          else if (flavor === "wrong-id") {
            res.end(JSON.stringify({ jsonrpc: "2.0", id: "other", result: { content: [] } }));
          } else {
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: request.body.id,
                result: { isError: true, content: [] },
              }),
            );
          }
          return true;
        },
      });
      const reply = await rig.call("create_charge", CHARGE);
      expect(answer(reply).code, flavor).toBe("retrysafe.uncertain");
      await cleanup();
    }
  });

  it("no reply within the call timeout is uncertain; a late reply changes nothing", async () => {
    const rig = await startRig(
      { faults: [{ tool: "create_charge", call: 1, fault: { kind: "timeout-after-commit" } }] },
      { callTimeoutMs: 150 },
    );
    const first = await rig.call("create_charge", CHARGE);
    expect(answer(first).code).toBe("retrysafe.uncertain");
    rig.upstream.fake.releaseLateResponses();
    const second = await rig.call("create_charge", CHARGE);
    expect(answer(second).code).toBe("retrysafe.uncertain");
    expect(rig.upstream.fake.provider.count("create_charge")).toBe(1);
  });
});

describe("a client that goes away", () => {
  it("does not cancel a guarded call: the outcome is still recorded", async () => {
    const rig = await startRig({
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "timeout-after-commit" } }],
    });
    const controller = new AbortController();
    const gone = rig.call("create_charge", CHARGE, undefined, { signal: controller.signal });
    await rig.upstream.whenWithheld(1);
    controller.abort();
    await expect(gone).rejects.toThrow();
    // The upstream request is still open: the proxy did not cancel it.
    expect(rig.upstream.withheld).toBe(1);
    await new Promise((ok) => setTimeout(ok, 100));
    expect(rig.upstream.disconnected).toBe(0);
    rig.upstream.fake.releaseLateResponses();
    await rig.proxy.stop();
    const [record] = ledgerRecords(rig.ledgerPath);
    expect(record?.state).toBe("CONFIRMED");
    expect(record?.receipt?.value).toBeUndefined();
    // The client never got that answer, so the ledger says so.
    expect(record?.replyUndelivered).toBe(true);
    expect(rig.upstream.fake.provider.count("create_charge")).toBe(1);
  });

  it("a cancel notification for a running guarded call marks its reply as not delivered", async () => {
    const rig = await startRig({
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "timeout-after-commit" } }],
    });
    const first = rig.post(
      "tools/call",
      { name: "create_charge", arguments: CHARGE, _meta: {} },
      { id: 41 },
    );
    await rig.upstream.whenWithheld(1);
    // The cancel is relayed (202) and noted.
    const relayed = await rig.postRaw(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 41, reason: "timeout" },
      }),
    );
    expect(relayed.status).toBeLessThan(500);
    rig.upstream.fake.releaseLateResponses();
    await first;
    const reissue = await rig.call("create_charge", CHARGE);
    expect(structured(reissue).id).toBe("create_charge_000001");
    expect(rig.upstream.fake.provider.count("create_charge")).toBe(1);
    expect(rig.upstream.toolCalls()).toHaveLength(1);
  });

  it("cancels an unguarded stream upstream when the client closes it", async () => {
    let upstreamClosed: () => void = () => {};
    const closed = new Promise<void>((ok) => {
      upstreamClosed = ok;
    });
    const rig = await startRig({
      intercept: (request, res) => {
        if (request.body?.method !== "subscriptions/listen") return false;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": open\n\n");
        res.once("close", () => upstreamClosed());
        return true;
      },
    });
    const controller = new AbortController();
    const pending = rig.post("subscriptions/listen", { _meta: {} }, { signal: controller.signal });
    await new Promise((ok) => setTimeout(ok, 100));
    controller.abort();
    await expect(pending).rejects.toThrow();
    await closed;
  });
});

describe("the local endpoint", () => {
  it("answers GET and DELETE with 405, and ignores nothing else about the request", async () => {
    const rig = await startRig();
    for (const method of ["GET", "DELETE"]) {
      const response = await fetch(rig.proxy.url, { method });
      expect(response.status).toBe(405);
    }
    expect(rig.upstream.requests).toHaveLength(0);
  });

  it("refuses a request from a web page on another origin, and accepts a local one", async () => {
    const rig = await startRig();
    const bad = await rig.post(
      "ping",
      { _meta: {} },
      { headers: { origin: "https://evil.example" } },
    );
    expect(bad.status).toBe(403);
    const opaque = await rig.post("ping", { _meta: {} }, { headers: { origin: "null" } });
    expect(opaque.status).toBe(403);
    expect(rig.upstream.requests).toHaveLength(0);
    const ok = await rig.post(
      "ping",
      { _meta: {} },
      { headers: { origin: "http://localhost:3000" } },
    );
    expect(ok.status).toBe(200);
  });

  it("does not forward what it cannot read, batched tool calls, or malformed tool calls", async () => {
    const rig = await startRig();
    const garbage = await rig.postRaw("{nope");
    expect(garbage.status).toBe(400);
    expect(errorOf(garbage).code).toBe(-32700);
    const batch = await rig.postRaw(
      JSON.stringify([
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "create_charge", arguments: CHARGE },
        },
      ]),
    );
    expect(batch.status).toBe(400);
    expect(errorOf(batch).code).toBe(-32600);
    for (const bad of [
      {
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "create_charge", arguments: CHARGE },
      },
      {
        jsonrpc: "2.0",
        id: null,
        method: "tools/call",
        params: { name: "create_charge", arguments: CHARGE },
      },
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { arguments: CHARGE } },
      { jsonrpc: "2.0", id: 1, method: "tools/call" },
    ]) {
      const reply = await rig.postRaw(JSON.stringify(bad));
      expect(reply.status).toBe(400);
    }
    expect(rig.upstream.requests).toHaveLength(0);
    expect(rig.upstream.fake.provider.count("create_charge")).toBe(0);
  });

  it("relays a notification and its 202", async () => {
    const rig = await startRig();
    const reply = await rig.postRaw(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/x", params: {} }),
    );
    expect(reply.status).toBe(202);
  });
});

describe("lifecycle", () => {
  it("reports its address, and a second proxy on the same ledger refuses to start", async () => {
    const rig = await startRig();
    expect(rig.proxy.host).toBe("127.0.0.1");
    expect(rig.proxy.port).toBeGreaterThan(0);
    expect(rig.proxy.url).toBe(`http://127.0.0.1:${rig.proxy.port}/mcp`);
    await expect(
      startHttpProxy({
        upstreamUrl: rig.upstream.url,
        listen: { port: 0 },
        serverId: "other",
        ledgerPath: rig.ledgerPath,
      }),
    ).rejects.toBeInstanceOf(LedgerLockedError);
    expect((await rig.post("ping", { _meta: {} })).status).toBe(200);
  });

  it("stop() releases the lock and the port, and a call cut off by it is uncertain", async () => {
    const rig = await startRig({
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "timeout-after-commit" } }],
    });
    const pending = rig.call("create_charge", CHARGE).catch(() => undefined);
    await rig.upstream.whenWithheld(1);
    await rig.proxy.stop();
    await rig.proxy.done;
    await pending;
    expect(existsSync(lockPathFor(rig.ledgerPath))).toBe(false);
    expect(ledgerRecords(rig.ledgerPath)[0]?.state).toBe("UNCERTAIN");
    // A new proxy starts on the same ledger, and the re-issue is still stopped.
    const again = await startHttpProxy({
      upstreamUrl: rig.upstream.url,
      listen: { port: 0 },
      serverId: "test-server",
      ledgerPath: rig.ledgerPath,
    });
    expect(again.recovered).toEqual([]);
    const reply = await fetch(again.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "create_charge", arguments: CHARGE, _meta: {} },
      }),
    });
    const json = (await reply.json()) as {
      result: { _meta: { "com.retrysafe/answer": { code: string } } };
    };
    expect(json.result._meta["com.retrysafe/answer"].code).toBe("retrysafe.uncertain");
    await again.stop();
    expect(rig.upstream.fake.provider.count("create_charge")).toBe(1);
  });

  it("fails fast on a bad upstream URL, an unknown profile, or a busy port, leaving no lock behind", async () => {
    const dir = tempDir();
    const ledgerPath = join(dir, "ledger.db");
    const base = { listen: { port: 0 }, serverId: "s", ledgerPath };
    await expect(startHttpProxy({ ...base, upstreamUrl: "not a url" })).rejects.toThrow(
      /valid URL/,
    );
    await expect(startHttpProxy({ ...base, upstreamUrl: "ftp://x/y" })).rejects.toThrow(
      /http or https/,
    );
    await expect(
      startHttpProxy({ ...base, upstreamUrl: "http://x/y", toolProfileMap: { t: "missing" } }),
    ).rejects.toThrow(/unknown profile/);
    const forever = loadProfile(
      join(import.meta.dirname, "../../../profiles/stripe/refunds.create.yaml"),
    );
    await expect(
      startHttpProxy({
        ...base,
        upstreamUrl: "http://x/y",
        profiles: {
          p: { ...forever, idempotency: { ...forever.idempotency, ttl: "9007199254740991ms" } },
        },
        toolProfileMap: { t: "p" },
      }),
    ).rejects.toThrow(/more than 100 years/);
    const busy = createServer();
    await new Promise<void>((ok) => busy.listen({ host: "127.0.0.1", port: 0 }, ok));
    const port = (busy.address() as AddressInfo).port;
    await expect(
      startHttpProxy({ ...base, upstreamUrl: "http://x/y", listen: { host: "127.0.0.1", port } }),
    ).rejects.toThrow(/Could not listen/);
    await new Promise<void>((ok) => busy.close(() => ok()));
    expect(existsSync(lockPathFor(ledgerPath))).toBe(false);
  });

  it("marks calls cut off by an earlier crash as uncertain when it starts", async () => {
    const rig = await startRig();
    await rig.proxy.stop();
    const ledger = openLedger(rig.ledgerPath);
    const operationId = newOperationId();
    // The runtime freezes a tool's identity rule before its first operation.
    ledger.freezeIdentityRule("test-server", "create_charge", { kind: "none" }, "first_call");
    const planned = ledger.plan({
      operationId,
      serverId: "test-server",
      toolName: "create_charge",
      argumentHash: "h",
      classification: {
        mutating: true,
        effectClass: "irreversible",
        policy: "fail_closed",
        carrier: "none",
        source: "default",
        trustLevel: "UNKNOWN",
      },
      checkDeadline: null,
    });
    ledger.apply(
      transition({
        operationId,
        from: planned.record.state,
        fromOutcome: null,
        to: "DISPATCHED",
        attempt: 0,
        reason: "test",
        at: new Date().toISOString(),
      }),
    );
    ledger.close();
    const next = await startHttpProxy({
      upstreamUrl: rig.upstream.url,
      listen: { port: 0 },
      serverId: "test-server",
      ledgerPath: rig.ledgerPath,
    });
    expect(next.recovered).toEqual([operationId]);
    await next.stop();
  });
});

describe("SseEventParser", () => {
  it("handles chunk boundaries anywhere, CRLF, comments and multi-line data", () => {
    const text =
      ': keep-alive\r\nevent: message\r\ndata: {"a":\r\ndata: 1}\r\n\r\ndata: two\n\n:c\n\ndata:three';
    for (let split = 0; split <= text.length; split++) {
      const parser = new SseEventParser();
      const events = [
        ...parser.push(text.slice(0, split)),
        ...parser.push(text.slice(split)),
        ...parser.flush(),
      ];
      expect(events).toEqual(['{"a":\n1}', "two", "three"]);
    }
  });
});

describe("SseParser", () => {
  it("keeps the id, event and retry fields, and reports an event with no data", () => {
    const parser = new SseParser();
    const events = [
      ...parser.push("id: e1\nretry: 50\ndata: \n\nevent: message\nid: e2\ndata: {}\n\nretry: x\n"),
      ...parser.flush(),
    ];
    expect(events).toEqual([
      { data: "", hasData: true, id: "e1", retry: 50 },
      { data: "{}", hasData: true, event: "message", id: "e2" },
    ]);
  });
});

describe("MCP 2025-11-25: an ended session", () => {
  const SESSION = { "mcp-session-id": "s-1", "mcp-protocol-version": "2025-11-25" };

  it.each([
    [404, ""],
    [404, '{"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"Session not found"}}'],
    [404, '{"jsonrpc":"2.0","id":null,"error":{"code":-32601,"message":"Not found"}}'],
    [400, '{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"No valid session"}}'],
  ])(
    "HTTP %i (%s) to a call that carried a session id was refused unread: not sent, passed on unchanged",
    async (status, body) => {
      const rig = await startRig({
        intercept: (request, res) => {
          if (request.body?.method !== "tools/call") return false;
          res.writeHead(status, { "content-type": "application/json", "x-from-upstream": "yes" });
          res.end(body);
          return true;
        },
      });
      const reply = await rig.call("create_charge", CHARGE, undefined, { headers: SESSION });
      expect(reply.status).toBe(status);
      expect(reply.text).toBe(body);
      expect(reply.headers.get("x-from-upstream")).toBe("yes");
      await rig.proxy.stop();
      expect(ledgerRecords(rig.ledgerPath)[0]?.state).toBe("FAILED_SAFE");
    },
  );

  it("a refusal body that names RetrySafe's own request id gets the client's id instead", async () => {
    const rig = await startRig({
      intercept: (request, res) => {
        if (request.body?.method !== "tools/call") return false;
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: request.body.id, error: { code: -32001 } }));
        return true;
      },
    });
    const reply = await rig.call("create_charge", CHARGE, undefined, { headers: SESSION });
    expect(reply.status).toBe(404);
    expect(reply.json).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32001 } });
  });

  it.each([
    ["a 400 with no JSON-RPC error", 400, ""],
    ["a 400 that is a JSON-RPC result", 400, '{"jsonrpc":"2.0","id":null,"result":{}}'],
    ["a 500", 500, '{"jsonrpc":"2.0","id":null,"error":{"code":-32000}}'],
  ])("with a session id, %s is still uncertain", async (_label, status, body) => {
    const rig = await startRig({
      intercept: (request, res) => {
        if (request.body?.method !== "tools/call") return false;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(body);
        return true;
      },
    });
    const reply = await rig.call("create_charge", CHARGE, undefined, { headers: SESSION });
    expect(answer(reply).code).toBe("retrysafe.uncertain");
    await rig.proxy.stop();
    expect(ledgerRecords(rig.ledgerPath)[0]?.state).toBe("UNCERTAIN");
  });

  it("with a session id, a 400 with a rejection code keeps the rejection rule (the client's id)", async () => {
    const rig = await startRig({
      intercept: (request, res) => {
        if (request.body?.method !== "tools/call") return false;
        res.writeHead(400, { "content-type": "application/json" });
        res.end('{"jsonrpc":"2.0","id":null,"error":{"code":-32602,"message":"nope"}}');
        return true;
      },
    });
    const reply = await rig.call("create_charge", CHARGE, undefined, { headers: SESSION });
    expect(reply.status).toBe(400);
    expect(reply.json).toMatchObject({ id: 1, error: { code: -32602 } });
  });

  it("an empty session id counts as none: a 404 is uncertain", async () => {
    const rig = await startRig({
      intercept: (request, res) => {
        if (request.body?.method !== "tools/call") return false;
        res.writeHead(404).end();
        return true;
      },
    });
    const reply = await rig.call("create_charge", CHARGE, undefined, {
      headers: { "mcp-session-id": "" },
    });
    expect(answer(reply).code).toBe("retrysafe.uncertain");
  });
});

describe("a guarded call's reply stream", () => {
  it("a client that accepts only JSON gets one JSON reply from a streamed answer, as before", async () => {
    const rig = await startRig({ reply: "sse" });
    const reply = await rig.call("create_charge", CHARGE, undefined, {
      headers: { accept: "application/json" },
    });
    expect(reply.headers.get("content-type")).toContain("application/json");
    expect(reply.messages).toHaveLength(1);
    expect(structured(reply).id).toBe("create_charge_000001");
  });

  it("a stream that ends after an event id is resumed with a GET carrying Last-Event-ID and the session id", async () => {
    let callId: unknown;
    const note = { jsonrpc: "2.0", method: "notifications/message", params: { data: "working" } };
    const rig = await startRig({
      intercept: (request, res) => {
        if (request.body?.method === "tools/call") {
          callId = request.body.id;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(`id: e1\nretry: 10\ndata: \n\nid: e2\ndata: ${JSON.stringify(note)}\n\n`);
          return true;
        }
        if (request.method === "GET" && request.headers["last-event-id"] === "e2") {
          const done = { jsonrpc: "2.0", id: callId, result: { content: [{ type: "text" }] } };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(`id: e3\ndata: ${JSON.stringify(done)}\n\n`);
          return true;
        }
        return false;
      },
    });
    const reply = await rig.call("create_charge", CHARGE, undefined, {
      headers: { "mcp-session-id": "s-1" },
    });
    expect(reply.headers.get("content-type")).toContain("text/event-stream");
    expect(reply.messages.map((m) => m.method)).toEqual(["notifications/message", undefined]);
    expect(reply.json?.result).toMatchObject({ content: [{ type: "text" }] });
    expect(reply.text).not.toMatch(/^(id|retry):/m);
    const resume = rig.upstream.requests.find((r) => r.method === "GET");
    expect(resume?.headers["last-event-id"]).toBe("e2");
    expect(resume?.headers["mcp-session-id"]).toBe("s-1");
    expect(resume?.headers.accept).toBe("text/event-stream");
    expect(resume?.headers[HEADER]).toBeUndefined();
  });

  it("a resume the server refuses is uncertain", async () => {
    const rig = await startRig({
      intercept: (request, res) => {
        if (request.body?.method === "tools/call") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end("id: e1\nretry: 10\ndata: \n\n");
          return true;
        }
        return false;
      },
    });
    const reply = await rig.call("create_charge", CHARGE);
    expect(answer(reply).code).toBe("retrysafe.uncertain");
    // The fake server answers a GET with 405.
    expect(rig.upstream.requests.filter((r) => r.method === "GET")).toHaveLength(1);
    await rig.proxy.stop();
    expect(ledgerRecords(rig.ledgerPath)[0]?.state).toBe("UNCERTAIN");
  });

  it("the idle timeout counts from the server's last message, not from the send", async () => {
    const note = JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: {} });
    const rig = await startRig(
      {
        intercept: async (request, res) => {
          if (request.body?.method !== "tools/call") return false;
          res.writeHead(200, { "content-type": "text/event-stream" });
          for (let i = 0; i < 4; i += 1) {
            res.write(`data: ${note}\n\n`);
            await new Promise((ok) => setTimeout(ok, 150));
          }
          const done = { jsonrpc: "2.0", id: request.body.id, result: { content: [] } };
          res.end(`data: ${JSON.stringify(done)}\n\n`);
          return true;
        },
      },
      { callTimeoutMs: 400 },
    );
    // 600 ms in all, never more than 150 ms between messages.
    const reply = await rig.call("create_charge", CHARGE);
    expect(reply.json?.result).toMatchObject({ content: [] });
    expect(reply.messages).toHaveLength(5);
  });
});
