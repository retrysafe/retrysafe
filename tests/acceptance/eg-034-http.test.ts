/**
 * EG-034 for real: MCP 2026-07-28 removed resumable streams.
 * A broken stream loses the request, and the client must send it again as a NEW JSON-RPC request
 * with a new request id. The client knows nothing about the first attempt: no operation ID.
 *
 * These tests break a real HTTP stream on a real local socket, through the real HTTP proxy, in
 * front of an upstream whose tool commits. The existing EG-034 test in spec-11-1.test.ts proves
 * the state machine; these prove the transport hands the re-issue to it instead of forwarding it.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Ledger, openLedger } from "@retrysafe/core";
import { type HttpProxy, startHttpProxy } from "@retrysafe/proxy";
import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeHttpUpstream,
  startFakeHttpUpstream,
} from "../../packages/proxy/test/http-upstream.ts";
import { rpcBody } from "../../packages/proxy/test/rpc-body.ts";

/** RetrySafe's own machine-readable answer: always in `_meta["com.retrysafe/answer"]`. */
function answerIn(
  result: { _meta?: Record<string, unknown> } | undefined,
): Record<string, unknown> {
  return (result?._meta?.["com.retrysafe/answer"] ?? {}) as Record<string, unknown>;
}

const CHARGE = { amount: 500, currency: "usd", customer: "cus_1" } as const;

interface Rpc {
  readonly status: number;
  readonly body: {
    id?: number | string;
    result?: {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      _meta?: Record<string, unknown>;
    };
    error?: { code: number; message: string; data?: Record<string, unknown> };
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup(fault: "park" | "drop") {
  const upstream: FakeHttpUpstream = await startFakeHttpUpstream({
    reply: "sse",
    requireMeta: true,
    faults: [
      {
        tool: "create_charge",
        call: 1,
        // park: the effect commits, then the response never comes until the test cuts the stream.
        fault: fault === "park" ? { kind: "process-kill" } : { kind: "commit-then-drop" },
      },
    ],
  });
  const ledgerPath = join(mkdtempSync(join(tmpdir(), "retrysafe-eg034-")), "ledger.db");
  const proxy: HttpProxy = await startHttpProxy({
    upstreamUrl: upstream.url,
    listen: { port: 0 },
    ledgerPath,
    serverId: "fake-http-mcp",
    shutdownGraceMs: 2_000,
  });
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await proxy.stop();
  };
  cleanups.push(async () => {
    await stop();
    await upstream.close();
  });
  let nextId = 1;
  /** A fresh MCP request: new request id, no operation ID, same arguments. */
  const issue = async (init: { signal?: AbortSignal } = {}): Promise<Rpc & { id: number }> => {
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
      ...(init.signal === undefined ? {} : { signal: init.signal }),
    });
    return { id, status: response.status, body: (await rpcBody(response)) as Rpc["body"] };
  };
  const records = (): Array<{ state: string; events: string[] }> => {
    const ledger: Ledger = openLedger(ledgerPath);
    try {
      return (
        ["PLANNED", "DISPATCHED", "CONFIRMED", "FAILED_SAFE", "UNCERTAIN", "RECONCILED"] as const
      ).flatMap((state) =>
        ledger.listByState(state).map((r) => ({
          state: r.state,
          events: ledger.events(r.operationId).map((e) => e.to),
        })),
      );
    } finally {
      ledger.close();
    }
  };
  return { upstream, proxy, stop, issue, records };
}

describe("spec 11.1 protocol re-issue over streamable HTTP", () => {
  it("EG-034 protocol re-issue after a real broken HTTP stream is intercepted", async () => {
    const { upstream, stop, issue, records } = await setup("park");

    // 1. The agent calls the tool. The upstream starts an SSE stream, the provider commits, and
    //    the final reply never comes.
    const abort = new AbortController();
    const first = issue({ signal: abort.signal });
    const firstSettled = first.then(
      () => "answered",
      () => "broken",
    );
    await upstream.whenWithheld(1);
    expect(upstream.fake.provider.count("create_charge")).toBe(1);

    // 2. The client's stream breaks (it gives up and hangs up).
    abort.abort();
    expect(await firstSettled).toBe("broken");

    // 3. The protocol says: send it again as a new request. New request id, no operation ID.
    //    The first call is still dispatched, so the proxy refuses to start a second one.
    const reissueWhileDispatched = await issue();
    expect(reissueWhileDispatched.id).toBe(2);
    expect(reissueWhileDispatched.body.id).toBe(2);
    expect(reissueWhileDispatched.body.error?.data?.code).toBe("idempotency_key_in_progress");

    // 4. Now the upstream stream breaks for real (connection destroyed mid-stream).
    expect(upstream.dropWithheld()).toBe(1);

    // 5. Re-issue once more, as a new request. The first call has ended as unknown, so the
    //    client gets the uncertain answer, naming the same operation. (The first call's end is
    //    recorded a moment after the drop; an in-progress answer until then is expected.)
    let uncertain: Awaited<ReturnType<typeof issue>> | undefined;
    for (let attempt = 0; attempt < 100 && uncertain === undefined; attempt++) {
      const reissue = await issue();
      if (answerIn(reissue.body.result).code === "retrysafe.uncertain") {
        uncertain = reissue;
      } else {
        expect(reissue.body.error?.data?.code).toBe("idempotency_key_in_progress");
        await new Promise((ok) => setTimeout(ok, 20));
      }
    }
    expect(uncertain).toBeDefined();
    expect(uncertain?.body.result?.isError).toBe(true);
    expect(uncertain?.body.id).toBe(uncertain?.id);

    // 6. Never forwarded blind: the provider has one effect, the upstream saw one tools/call,
    //    and every answer named the one operation.
    expect(upstream.fake.provider.count("create_charge")).toBe(1);
    const calls = upstream.toolCalls();
    expect(calls).toHaveLength(1);
    const operationId = calls[0]?.headers["mcp-param-retrysafe-operation"];
    expect(operationId).toMatch(/^[0-9A-Z]{26}$/);
    expect(answerIn(uncertain?.body.result).operation_id).toBe(operationId);
    expect(reissueWhileDispatched.body.error?.data?.operation_id).toBe(operationId);
    expect(calls[0]?.body?.id).toMatch(/^retrysafe:/);

    // One more re-issue, long after: still stopped.
    const later = await issue();
    expect(answerIn(later.body.result).code).toBe("retrysafe.uncertain");
    expect(upstream.toolCalls()).toHaveLength(1);

    await stop();
    expect(records()).toEqual([
      { state: "UNCERTAIN", events: ["PLANNED", "DISPATCHED", "UNCERTAIN"] },
    ]);
  });

  it("EG-034 the same holds when the upstream stream breaks and the client is still waiting", async () => {
    const { upstream, stop, issue, records } = await setup("drop");

    // The stream opens with a progress event, the provider commits, then the socket dies.
    const first = await issue();
    expect(first.status).toBe(200);
    expect(answerIn(first.body.result).code).toBe("retrysafe.uncertain");
    expect(upstream.fake.provider.count("create_charge")).toBe(1);

    // The agent re-issues blind: new request id, no operation ID. Call 2 would commit if it got through.
    const second = await issue();
    expect(second.id).not.toBe(first.id);
    expect(answerIn(second.body.result).code).toBe("retrysafe.uncertain");
    expect(answerIn(second.body.result).operation_id).toBe(
      answerIn(first.body.result).operation_id,
    );

    expect(upstream.fake.provider.count("create_charge")).toBe(1);
    expect(upstream.toolCalls()).toHaveLength(1);
    await stop();
    expect(records()).toEqual([
      { state: "UNCERTAIN", events: ["PLANNED", "DISPATCHED", "UNCERTAIN"] },
    ]);
  });
});
