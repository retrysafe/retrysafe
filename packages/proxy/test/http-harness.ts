import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type HttpProxy, type HttpProxyOptions, startHttpProxy } from "../src/index.js";
import { tempDir } from "./harness.js";
import {
  type FakeHttpUpstream,
  type FakeHttpUpstreamOptions,
  startFakeHttpUpstream,
} from "./http-upstream.js";

export interface Reply {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  /** The JSON-RPC message, or the last JSON-RPC message of an SSE stream. */
  readonly json: Record<string, unknown> | undefined;
  /** Every JSON-RPC message in the body (several for an SSE stream). */
  readonly messages: Array<Record<string, unknown>>;
}

export function structured(reply: Reply): Record<string, unknown> {
  const result = reply.json?.result as Record<string, unknown> | undefined;
  // What a client reads: the structured result, plus RetrySafe's own answer from
  // `_meta["com.retrysafe/answer"]` (the only place it is when the tool declares a schema).
  return {
    ...((result?.structuredContent ?? {}) as Record<string, unknown>),
    ...(((result?._meta as Record<string, unknown> | undefined)?.["com.retrysafe/answer"] ??
      {}) as Record<string, unknown>),
  };
}

/** RetrySafe's own machine-readable answer, which is always in `_meta["com.retrysafe/answer"]`. */
export function answer(reply: Reply): Record<string, unknown> {
  const result = reply.json?.result as Record<string, unknown> | undefined;
  const meta = result?._meta as Record<string, unknown> | undefined;
  return (meta?.["com.retrysafe/answer"] ?? {}) as Record<string, unknown>;
}

export function errorOf(reply: Reply): {
  code: number;
  message: string;
  data?: Record<string, unknown>;
} {
  return reply.json?.error as { code: number; message: string; data?: Record<string, unknown> };
}

function parseBody(contentType: string, text: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  if (contentType.includes("text/event-stream")) {
    for (const block of text.split(/\n\n/)) {
      const data = block
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (data !== "") out.push(JSON.parse(data) as Record<string, unknown>);
    }
  } else if (text.trim() !== "") {
    try {
      out.push(JSON.parse(text) as Record<string, unknown>);
    } catch {
      // not JSON
    }
  }
  return out;
}

export interface Rig {
  readonly dir: string;
  readonly upstream: FakeHttpUpstream;
  readonly proxy: HttpProxy;
  readonly ledgerPath: string;
  /** POST a JSON-RPC request to the proxy. */
  post(
    method: string,
    params?: Record<string, unknown>,
    init?: { id?: number | string; headers?: Record<string, string>; signal?: AbortSignal },
  ): Promise<Reply>;
  /** POST a raw body. */
  postRaw(body: string, headers?: Record<string, string>): Promise<Reply>;
  call(
    tool: string,
    args: Record<string, unknown>,
    operationId?: string,
    init?: { headers?: Record<string, string>; signal?: AbortSignal },
  ): Promise<Reply>;
}

const running: Array<() => Promise<void>> = [];

export async function cleanup(): Promise<void> {
  for (const stop of running.splice(0)) await stop();
}

async function toReply(response: Response): Promise<Reply> {
  const text = await response.text();
  const messages = parseBody(response.headers.get("content-type") ?? "", text);
  return {
    status: response.status,
    headers: response.headers,
    text,
    json: messages.at(-1),
    messages,
  };
}

export async function startRig(
  upstreamOptions: FakeHttpUpstreamOptions = {},
  proxyOptions: Partial<Omit<HttpProxyOptions, "upstreamUrl" | "listen">> & {
    dir?: string;
    upstreamUrl?: string;
  } = {},
): Promise<Rig> {
  const dir = proxyOptions.dir ?? tempDir();
  mkdirSync(dir, { recursive: true });
  const upstream = await startFakeHttpUpstream({ requireMeta: true, ...upstreamOptions });
  const { dir: _dir, upstreamUrl, ...rest } = proxyOptions;
  const ledgerPath = rest.ledgerPath ?? join(dir, "ledger.db");
  const proxy = await startHttpProxy({
    upstreamUrl: upstreamUrl ?? upstream.url,
    listen: { port: 0 },
    serverId: "test-server",
    shutdownGraceMs: 2_000,
    ...rest,
    ledgerPath,
  });
  running.push(async () => {
    await proxy.stop();
    await upstream.close();
  });
  let next = 1;
  const send = async (body: string, headers: Record<string, string>, signal?: AbortSignal) =>
    toReply(
      await fetch(proxy.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          ...headers,
        },
        body,
        ...(signal === undefined ? {} : { signal }),
      }),
    );
  const rig: Rig = {
    dir,
    upstream,
    proxy,
    ledgerPath,
    post(method, params = { _meta: {} }, init = {}) {
      const id = init.id ?? next++;
      return send(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        init.headers ?? {},
        init.signal,
      );
    },
    postRaw: (body, headers = {}) => send(body, headers),
    call(tool, args, operationId, init = {}) {
      return rig.post(
        "tools/call",
        {
          name: tool,
          arguments: args,
          _meta:
            operationId === undefined ? {} : { "com.retrysafe/operation": { id: operationId } },
        },
        init,
      );
    },
  };
  return rig;
}
