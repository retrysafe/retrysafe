/**
 * How the runtimes label the guard's answer to the client. Only a
 * safe failure that came from the request never leaving, or from a provider rejection, may be
 * reported as "did not run". Anything else is reported as uncertain.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGuard,
  type GuardRequest,
  type GuardResult,
  listScanStrategy,
  newOperationId,
  openLedger,
} from "@retrysafe/core";
import { describe, expect, it } from "vitest";
import { guardResultToReply, type ReplyCapture } from "../src/wire.js";

const ID = "01K00000000000000000000000";
const REF = { serverId: "srv", ledgerPath: "/tmp/retrysafe-wire-test/ledger.db" };

function codeOf(reply: unknown): unknown {
  const r = reply as {
    result?: { _meta?: Record<string, { code?: unknown } | undefined> };
    error?: { data?: { code?: unknown }; code?: unknown };
  };
  return r.result?._meta?.["com.retrysafe/answer"]?.code ?? r.error?.data?.code ?? r.error?.code;
}

describe("runtime labels for a safe failure", () => {
  it("L01 a safe failure with no proven cause is reported as uncertain, never as not executed", () => {
    // What a refused re-send looked like before the fix: a safe failure with no cause.
    const refused = {
      status: "failed_safe",
      operationId: ID,
      error: `RetrySafe did not send operation ${ID} again: the provider's key lifetime has ended.`,
    } as GuardResult;
    expect(codeOf(guardResultToReply(1, refused, {}, false, REF))).toBe("retrysafe.uncertain");
    // A capture left over from an earlier attempt in the same call does not change that.
    const stale: ReplyCapture = { notSent: "connection refused", rejectedError: { code: -32602 } };
    expect(codeOf(guardResultToReply(1, refused, stale, false, REF))).toBe("retrysafe.uncertain");
  });

  it("L02 a not-sent or rejected safe failure keeps its label", () => {
    const notSent: GuardResult = {
      status: "failed_safe",
      operationId: ID,
      error: "connection refused",
      cause: "not_sent",
    };
    expect(
      codeOf(guardResultToReply(1, notSent, { notSent: "connection refused" }, false, REF)),
    ).toBe("retrysafe.not_sent");
    const rejectedError = { code: -32602, message: "bad amount" };
    const rejected: GuardResult = {
      status: "failed_safe",
      operationId: ID,
      error: "server rejected the call",
      cause: "rejected",
    };
    expect(guardResultToReply(7, rejected, { rejectedError }, false, REF)).toEqual({
      jsonrpc: "2.0",
      id: 7,
      error: rejectedError,
    });
  });

  it("L03 a not-executed finding the guard refused to act on reaches the client as uncertain", async () => {
    const dir = mkdtempSync(join(tmpdir(), "retrysafe-wire-"));
    const ledger = openLedger(join(dir, "ledger.db"));
    try {
      let now = Date.parse("2026-10-11T12:00:00.000Z");
      const guard = createGuard({ ledger, serverId: "srv", clock: () => new Date(now) });
      const operationId = newOperationId();
      let sends = 0;
      const request: GuardRequest = {
        operationId,
        toolName: "create_charge",
        args: { amount: 1 },
        classification: {
          mutating: true,
          effectClass: "reversible",
          policy: "reuse_key",
          carrier: "tool_argument",
          source: "profile",
          trustLevel: "VERIFIED",
        },
        dispatch: async () => {
          sends += 1;
          return { kind: "ambiguous", error: "lost" };
        },
        keyTtlMs: 24 * 3_600_000,
      };
      await guard.execute({ ...request, strategies: [] });
      now += 25 * 3_600_000;
      const result = await guard.execute({
        ...request,
        strategies: [listScanStrategy(() => ({ kind: "no_match" }))],
      });
      expect(sends).toBe(1);
      expect(codeOf(guardResultToReply(1, result, {}, false, REF))).toBe("retrysafe.uncertain");
    } finally {
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
