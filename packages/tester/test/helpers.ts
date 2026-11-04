import type { DispatchOutcome } from "@retrysafe/core";
import {
  type FakeServer,
  isJsonRpcFailure,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "../src/index.ts";

let counter = 0;

export function rpc(
  server: FakeServer,
  method: string,
  params?: Record<string, unknown>,
): Promise<JsonRpcResponse> {
  counter += 1;
  const request: JsonRpcRequest =
    params === undefined
      ? { jsonrpc: "2.0", id: counter, method }
      : { jsonrpc: "2.0", id: counter, method, params };
  return server.handle(request);
}

export function resultOf(response: JsonRpcResponse): Record<string, unknown> {
  if (isJsonRpcFailure(response)) throw new Error(`unexpected error: ${response.error.message}`);
  return response.result as Record<string, unknown>;
}

export function expectKind<K extends DispatchOutcome["kind"]>(
  outcome: DispatchOutcome,
  kind: K,
): Extract<DispatchOutcome, { kind: K }> {
  if (outcome.kind !== kind) throw new Error(`expected ${kind}, got ${JSON.stringify(outcome)}`);
  return outcome as Extract<DispatchOutcome, { kind: K }>;
}

export const CHARGE = { amount: 500, currency: "usd", customer: "cus_1" } as const;
export const EMAIL = { to: "a@example.com", subject: "hi", body: "hello" } as const;
