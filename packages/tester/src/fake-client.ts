/**
 * Client adapter for the fake MCP server. `callTool` is the dispatch function
 * the core guard calls: it maps each way a call can end to exactly one DispatchOutcome kind.
 */
import type { DispatchOutcome, Receipt } from "@retrysafe/core";
import { classifyProviderErrorCode } from "./fake-provider.ts";
import {
  type FakeServer,
  isJsonRpcFailure,
  type JsonRpcId,
  type JsonRpcRequest,
} from "./fake-server.ts";
import { FakeTransportError } from "./faults.ts";

export interface FakeClientOptions {
  /** Used for `Receipt.observedAt`. Default: the current time. */
  readonly clock?: () => Date;
}

export interface CallToolOptions {
  /**
   * Resolves when the client's own timeout has elapsed. Supply a promise you resolve by hand
   * to keep tests free of real timers. A response withheld by timeout-after-commit also counts
   * as a timeout, without needing this.
   */
  readonly timeout?: Promise<unknown>;
}

export type DispatchFn = (
  name: string,
  args: Readonly<Record<string, unknown>>,
  meta?: Readonly<Record<string, unknown>>,
  options?: CallToolOptions,
) => Promise<DispatchOutcome>;

export interface FakeClient {
  readonly callTool: DispatchFn;
  /** Every request the client put on the wire, including ones that never arrived. */
  readonly requests: readonly JsonRpcRequest[];
}

const TIMED_OUT = { timedOut: true } as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createFakeClient(server: FakeServer, options: FakeClientOptions = {}): FakeClient {
  const clock = options.clock ?? (() => new Date());
  const requests: JsonRpcRequest[] = [];
  let nextId = 1;

  const callTool: DispatchFn = async (name, args, meta = {}, callOptions = {}) => {
    const id: JsonRpcId = nextId++;
    const request: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args, _meta: meta },
    };
    requests.push(request);

    let signalTimeout: () => void = () => {};
    const withheld = new Promise<typeof TIMED_OUT>((resolve) => {
      signalTimeout = () => resolve(TIMED_OUT);
    });
    const external = callOptions.timeout?.then(() => TIMED_OUT);

    const pending = server.handle(request, { onWithheld: signalTimeout });
    // If we give up, the late settlement must not surface as an unhandled rejection.
    pending.catch(() => {});

    let settled: Awaited<typeof pending> | typeof TIMED_OUT;
    try {
      settled = await Promise.race(
        external === undefined ? [pending, withheld] : [pending, withheld, external],
      );
    } catch (error) {
      if (error instanceof FakeTransportError) {
        return error.kind === "not_sent"
          ? { kind: "not_sent", error: error.message }
          : { kind: "ambiguous", error: error.message };
      }
      throw error;
    }

    if ("timedOut" in settled) {
      return { kind: "ambiguous", error: `timeout waiting for ${name}` };
    }
    // NOTE: mapping tool errors and JSON-RPC errors to "rejected" (safe to re-send) is valid
    // only because this fake server's rejections happen before commit, by construction. A real
    // proxy must treat an unexplained tool error after the request was sent as ambiguous: a
    // provider can return a 5xx or error result after it has already committed the effect.
    if (isJsonRpcFailure(settled)) {
      return { kind: "rejected", error: settled.error.message, result: settled.error };
    }

    const result = settled.result;
    if (isRecord(result) && result.isError === true) {
      const structured = isRecord(result.structuredContent) ? result.structuredContent : {};
      const providerError = isRecord(structured.error) ? structured.error : {};
      const code = typeof providerError.code === "string" ? providerError.code : "unknown_error";
      const message = typeof providerError.message === "string" ? providerError.message : code;
      const error = `${code}: ${message}`;
      switch (classifyProviderErrorCode(code)) {
        case "key_mismatch":
          return { kind: "key_mismatch", error };
        case "key_in_progress":
          return { kind: "key_in_progress", error };
        default:
          return { kind: "rejected", error, result };
      }
    }

    return { kind: "success", result, receipt: receiptFrom(result, clock()) };
  };

  return { callTool, requests };
}

function receiptFrom(result: unknown, now: Date): Receipt | null {
  if (!isRecord(result) || !isRecord(result.structuredContent)) return null;
  const id = result.structuredContent.id;
  if (typeof id !== "string") return null;
  return { field: "id", value: id, observedAt: now.toISOString() };
}
