/**
 * The hardened Stripe server has no Events check. Two ways of matching a Stripe event to a call
 * both failed review, and the check was never run against
 * real Stripe as a recovery path. Reconciliation is replay with the same key, inside the key's
 * 24 hours, and nothing else. A lost write that cannot be replayed stays uncertain until a person
 * resolves it with `retrysafe ops resolve`.
 *
 * These tests plant events a check could be fooled by and require two things: the result is
 * uncertain (or a key conflict), never done, and Stripe's events list is never read.
 */
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../../sdk/test/support/child.js";
import { createStripeServer, type StripeServer } from "../src/index.js";

const PROFILES = fileURLToPath(new URL("../../../../profiles", import.meta.url));
const HOUR_MS = 3_600_000;
const KEY_MISMATCH_BODY = {
  error: {
    type: "idempotency_error",
    message:
      "Keys for idempotent requests can only be used with the same parameters they were first used with.",
  },
};

interface Reply {
  isError?: boolean;
  content?: { text?: string }[];
  structuredContent?: Record<string, unknown>;
}

function refundEvent(id: string, key: string, createdSeconds: number, object: object) {
  return {
    id: `evt_${id}`,
    object: "event",
    type: "refund.created",
    created: createdSeconds,
    request: { id: `req_${id}`, idempotency_key: key },
    data: { object: { id: `re_${id}`, object: "refund", ...object } },
  };
}

/**
 * A Stripe whose events list holds `events` (read through `events`, so a test can change it).
 * A POST goes to `onPost` with its number (1 is the first); "drop" resets the connection.
 */
function rig(options: {
  events: () => unknown[];
  onPost?: (n: number) => Response | "drop";
  ledgerPath?: string;
  clock: () => number;
}) {
  let posts = 0;
  let eventReads = 0;
  const onPost = options.onPost ?? (() => "drop");
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      posts++;
      const answer = onPost(posts);
      if (answer === "drop") throw new Error("ECONNRESET network down");
      return answer;
    }
    if (String(url).includes("/v1/events")) eventReads++;
    return new Response(
      JSON.stringify({ object: "list", has_more: false, data: options.events() }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const ledgerPath = options.ledgerPath ?? join(tempDir("retrysafe-stripe-noevents-"), "ledger.db");
  const open = (): StripeServer =>
    createStripeServer({
      apiKey: "sk_test_noevents",
      ledgerPath,
      fetch,
      clock: () => new Date(options.clock()),
      profilesDir: PROFILES,
    });
  return {
    open,
    posts: () => posts,
    eventReads: () => eventReads,
    async call(running: StripeServer, name: string, args: Record<string, unknown>) {
      const reply = (await running.server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args, _meta: {} },
      })) as { result: Reply };
      return reply.result;
    },
  };
}

function notDone(running: StripeServer, operationId: string) {
  const record = running.ledger.get(operationId);
  expect(record?.receipt ?? null).toBeNull();
  expect(record?.outcome ?? null).not.toBe("confirmed");
  expect(record?.state).not.toBe("CONFIRMED");
  return record;
}

describe("hardened Stripe server: no Events check", () => {
  it("NE-1 a key-mismatch answer, a restart and a day's wait: another request's refund is never taken as ours (reviewer probe 2)", async () => {
    let nowMs = Date.now();
    const t0 = Math.floor(nowMs / 1000);
    // Same key, same charge, same amount, a different reason: the shape that fooled the last check.
    const foreign = refundEvent("FOREIGN", "refund-2", t0 + 60, {
      amount: 500,
      charge: "ch_shared",
      reason: "requested_by_customer",
    });
    const r = rig({
      events: () => [foreign],
      clock: () => nowMs,
      onPost: (n) =>
        n === 1
          ? "drop"
          : new Response(JSON.stringify(KEY_MISMATCH_BODY), {
              status: 400,
              headers: { "content-type": "application/json" },
            }),
    });
    const args = {
      charge: "ch_shared",
      amount: 500,
      reason: "duplicate",
      operation_id: "refund-2",
    };
    const first = r.open();
    try {
      const reply = await r.call(first, "create-refund", args);
      expect(reply.isError).toBe(true);
      expect(reply.structuredContent?.code).toBe("idempotency_key_conflict");
      notDone(first, "refund-2");
    } finally {
      first.close();
    }
    nowMs += 24 * HOUR_MS;
    const second = r.open();
    try {
      const postsBefore = r.posts();
      const reply = await r.call(second, "create-refund", args);
      expect(reply.isError).toBe(true);
      expect(reply.structuredContent?.code).toBe("retrysafe.uncertain");
      expect(r.posts()).toBe(postsBefore);
      notDone(second, "refund-2");
    } finally {
      second.close();
    }
    expect(r.eventReads()).toBe(0);
  });

  it("NE-2 a refund with no amount is not confirmed by someone else's partial refund with the same key (reviewer probe 1)", async () => {
    let nowMs = Date.now();
    const t0 = Math.floor(nowMs / 1000);
    let events: unknown[] = [];
    const r = rig({ events: () => events, clock: () => nowMs });
    const running = r.open();
    try {
      const call = () =>
        r.call(running, "create-refund", { charge: "ch_shared", operation_id: "refund-1" });
      const first = await call();
      expect(first.structuredContent?.code).toBe("retrysafe.uncertain");
      events = [
        refundEvent("FOREIGN_PARTIAL", "refund-1", t0 + 600, { amount: 100, charge: "ch_shared" }),
      ];
      nowMs += 30 * HOUR_MS;
      const postsBefore = r.posts();
      const retry = await call();
      expect(retry.isError).toBe(true);
      expect(retry.structuredContent?.code).toBe("retrysafe.uncertain");
      expect(r.posts()).toBe(postsBefore);
      notDone(running, "refund-1");
    } finally {
      running.close();
    }
    expect(r.eventReads()).toBe(0);
  });

  it("NE-3 an event that matches the call in every way is still not read, for every write tool", async () => {
    let nowMs = Date.now();
    const t0 = Math.floor(nowMs / 1000);
    const cases = [
      {
        tool: "create-refund",
        args: { charge: "ch_1", amount: 500, operation_id: "ne3-refund" },
        event: refundEvent("ours", "ne3-refund", t0, { amount: 500, charge: "ch_1" }),
      },
      {
        tool: "create-payment-intent",
        args: { amount: 2000, currency: "usd", operation_id: "ne3-intent" },
        event: {
          ...refundEvent("pi", "ne3-intent", t0, { amount: 2000, currency: "usd" }),
          type: "payment_intent.created",
        },
      },
      {
        tool: "create-customer",
        args: { email: "a@example.com", name: "Ann", operation_id: "ne3-customer" },
        event: {
          ...refundEvent("cus", "ne3-customer", t0, { email: "a@example.com", name: "Ann" }),
          type: "customer.created",
        },
      },
    ];
    for (const c of cases) {
      const r = rig({ events: () => [c.event], clock: () => nowMs });
      const running = r.open();
      try {
        const first = await r.call(running, c.tool, c.args);
        expect(first.structuredContent?.code).toBe("retrysafe.uncertain");
        nowMs += 25 * HOUR_MS;
        const postsBefore = r.posts();
        const retry = await r.call(running, c.tool, c.args);
        expect(retry.isError).toBe(true);
        expect(retry.structuredContent?.code).toBe("retrysafe.uncertain");
        expect(r.posts()).toBe(postsBefore);
        notDone(running, String(c.args.operation_id));
      } finally {
        running.close();
      }
      expect(r.eventReads()).toBe(0);
    }
  });

  it("NE-4 Stripe's key-mismatch answer during a replay is still reported as idempotency_key_conflict, in our own words", async () => {
    const nowMs = Date.now();
    const r = rig({
      events: () => [],
      clock: () => nowMs,
      onPost: (n) =>
        n === 1
          ? "drop"
          : new Response(JSON.stringify(KEY_MISMATCH_BODY), {
              status: 400,
              headers: { "content-type": "application/json" },
            }),
    });
    const running = r.open();
    try {
      const reply = await r.call(running, "create-refund", {
        charge: "ch_1",
        amount: 500,
        operation_id: "ne4",
      });
      expect(r.posts()).toBe(2);
      expect(reply.isError).toBe(true);
      expect(reply.structuredContent?.code).toBe("idempotency_key_conflict");
      const text = reply.content?.map((c) => c.text).join(" ") ?? "";
      expect(text).toContain("idempotency_error");
      // Stripe's own sentence is not repeated.
      expect(text).not.toContain("Keys for idempotent requests");
      notDone(running, "ne4");
    } finally {
      running.close();
    }
    expect(r.eventReads()).toBe(0);
  });
});
