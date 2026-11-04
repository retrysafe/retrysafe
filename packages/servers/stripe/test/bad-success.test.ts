/**
 * R4-6: a 2xx answer that is not valid JSON, or has no id, never counts as done. A web page from
 * a wrong STRIPE_BASE_URL or an intercepting proxy is the usual cause. The refund is not
 * reported as created and not recorded as confirmed; it is uncertain, and a person decides.
 */
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "../../../sdk/test/support/child.js";
import { createStripeServer, type StripeServer } from "../src/index.js";

const PROFILES = fileURLToPath(new URL("../../../../profiles", import.meta.url));
const opened: StripeServer[] = [];
afterEach(() => {
  for (const server of opened.splice(0)) server.close();
});

interface Reply {
  isError?: boolean;
  content?: { text?: string }[];
  structuredContent?: Record<string, unknown>;
}

function open(answers: Array<() => Response>) {
  let posts = 0;
  const fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (init?.method !== "POST") throw new Error("only POST expected");
    const answer = answers[Math.min(posts, answers.length - 1)];
    posts++;
    if (answer === undefined) throw new Error("no answer planned");
    return answer();
  };
  const server = createStripeServer({
    apiKey: "sk_test_badsuccess",
    ledgerPath: join(tempDir("retrysafe-stripe-bad200-"), "ledger.db"),
    fetch,
    profilesDir: PROFILES,
  });
  opened.push(server);
  return { server, posts: () => posts };
}

async function refund(server: StripeServer, id: number): Promise<Reply> {
  const reply = (await server.server.handle({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      name: "create-refund",
      arguments: { charge: "ch_1", amount: 500, operation_id: "op-bad200" },
      _meta: {},
    },
  })) as { result?: Reply };
  return reply.result ?? {};
}

const page = () =>
  new Response("<html><body>Welcome to the guest network</body></html>", {
    status: 200,
    headers: { "content-type": "text/html" },
  });
const noId = () =>
  new Response(JSON.stringify({ object: "refund", amount: 500 }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const real = () =>
  new Response(JSON.stringify({ id: "re_real", object: "refund", amount: 500 }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

function states(server: StripeServer): { confirmed: number; uncertain: number } {
  return {
    confirmed: server.ledger.listByState("CONFIRMED").length,
    uncertain: server.ledger.listByState("UNCERTAIN").length,
  };
}

describe("hardened Stripe server: a 2xx that proves nothing is never done", () => {
  it.each([
    ["a web page", page],
    ["JSON with no id", noId],
  ])("%s is uncertain, never created, never confirmed", async (_name, bad) => {
    const rig = open([bad]);
    const reply = await refund(rig.server, 1);

    expect(reply.isError).toBe(true);
    expect(reply.structuredContent?.code).toBe("retrysafe.uncertain");
    const text = JSON.stringify(reply);
    expect(text).not.toContain("was created");
    expect(states(rig.server)).toEqual({ confirmed: 0, uncertain: 1 });
    // The replay inside the key's life got the same answer and did not change that.
    expect(rig.posts()).toBe(2);
    expect(reply.structuredContent?.operation_id).toBe("op-bad200");
  });

  it("a later retry that gets a real answer from Stripe recovers it", async () => {
    const rig = open([page, page, real]);
    const first = await refund(rig.server, 1);
    expect(first.structuredContent?.code).toBe("retrysafe.uncertain");

    const retry = await refund(rig.server, 2);
    expect(retry.isError).not.toBe(true);
    expect(retry.structuredContent?.id).toBe("re_real");
    expect(states(rig.server).confirmed).toBe(0);
    expect(rig.server.ledger.listByState("RECONCILED")).toHaveLength(1);
  });

  it("R4-9 the instructions name the 23-hour limit and the person's way out", async () => {
    const rig = open([real]);
    const init = (await rig.server.server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2026-07-28", capabilities: {}, _meta: {} },
    })) as { result?: { instructions?: string } };
    const text = init.result?.instructions ?? "";
    expect(text).toContain("about 23 hours");
    expect(text).toContain("a person should check with Stripe");
    expect(text).toContain("ops resolve");
  });
});
