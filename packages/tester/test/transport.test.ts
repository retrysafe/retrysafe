import { describe, expect, it } from "vitest";
import {
  CallBudget,
  launchDirect,
  McpTestClient,
  relayCommand,
  type TransportPlan,
} from "../src/index.ts";
import { HONOURING, makeTarget } from "./targets.ts";

const CHARGE = { amount: 500, currency: "usd" };
const CHARGES = "create_charge";

async function withRelay(
  plan: TransportPlan,
  body: (client: McpTestClient, count: () => Promise<number>) => Promise<void>,
): Promise<void> {
  const target = await makeTarget({ requireMeta: true });
  const session = await launchDirect({
    server: relayCommand(plan, target.server),
    ledgerPath: "",
    serverId: "test",
  });
  const client = new McpTestClient(session, { budget: new CallBudget(50), timeoutMs: 8000 });
  try {
    await client.initialize();
    await body(client, async () => (await target.provider.observer.effects(CHARGES)).length);
  } finally {
    await client.close();
    target.cleanup();
  }
}

describe("fault-injecting transport", () => {
  it("passes calls through untouched when no rule matches", async () => {
    await withRelay([], async (client, count) => {
      const reply = await client.callTool(CHARGES, CHARGE);
      expect(reply.kind).toBe("reply");
      expect(await count()).toBe(1);
    });
  });

  it("drops a request before the server sees it", async () => {
    await withRelay([{ tool: CHARGES, call: 1, fault: "drop-request" }], async (client, count) => {
      const lost = await client.callTool(CHARGES, CHARGE);
      expect(lost).toMatchObject({ kind: "lost", reason: "request-dropped" });
      expect(await count()).toBe(0);
      expect((await client.callTool(CHARGES, CHARGE)).kind).toBe("reply");
      expect(await count()).toBe(1);
    });
  });

  it("drops a response after the server has acted", async () => {
    await withRelay([{ tool: CHARGES, call: 1, fault: "drop-response" }], async (client, count) => {
      const lost = await client.callTool(CHARGES, CHARGE);
      expect(lost).toMatchObject({ kind: "lost", reason: "response-dropped" });
      expect(await count()).toBe(1);
    });
  });

  it("holds a request until it is released, then reports the late answer", async () => {
    await withRelay([{ tool: CHARGES, call: 1, fault: "hold-request" }], async (client, count) => {
      const lost = await client.callTool(CHARGES, CHARGE);
      expect(lost).toMatchObject({ kind: "lost", reason: "request-held" });
      expect(await count()).toBe(0);
      client.release();
      await client.waitForEvent("response-late");
      expect(await count()).toBe(1);
      expect(client.lateReplies).toEqual([lost.requestId]);
    });
  });

  it("holds a response until it is released", async () => {
    await withRelay([{ tool: CHARGES, call: 1, fault: "hold-response" }], async (client, count) => {
      const lost = await client.callTool(CHARGES, CHARGE);
      expect(lost).toMatchObject({ kind: "lost", reason: "response-held" });
      expect(await count()).toBe(1);
      client.release();
      await client.waitForEvent("response-released");
      expect(client.lateReplies).toEqual([lost.requestId]);
    });
  });

  it("breaks the stream but leaves the server running", async () => {
    await withRelay([{ tool: CHARGES, call: 1, fault: "break-stream" }], async (client, count) => {
      const lost = await client.callTool(CHARGES, CHARGE);
      expect(lost).toMatchObject({ kind: "lost", reason: "stream-broken" });
      expect(await count()).toBe(1);
      expect((await client.callTool(CHARGES, CHARGE)).kind).toBe("reply");
      expect(await count()).toBe(2);
    });
  });

  it("kills the server process after it acted", async () => {
    await withRelay([{ tool: CHARGES, call: 1, fault: "kill-server" }], async (client, count) => {
      const lost = await client.callTool(CHARGES, CHARGE);
      expect(lost).toMatchObject({ kind: "lost", reason: "server-killed" });
      expect(await count()).toBe(1);
      await client.closed;
      expect((await client.callTool(CHARGES, CHARGE)).kind).toBe("lost");
    });
  });

  it("counts calls per tool and honours call lists and 'all'", async () => {
    await withRelay(
      [
        { tool: CHARGES, call: [2, 3], fault: "drop-response" },
        { tool: "send_email", call: "all", fault: "drop-request" },
      ],
      async (client) => {
        expect((await client.callTool(CHARGES, CHARGE)).kind).toBe("reply");
        expect((await client.callTool(CHARGES, CHARGE)).kind).toBe("lost");
        expect((await client.callTool(CHARGES, CHARGE)).kind).toBe("lost");
        expect((await client.callTool(CHARGES, CHARGE)).kind).toBe("reply");
        expect(await client.callTool("send_email", {})).toMatchObject({
          reason: "request-dropped",
        });
      },
    );
  });

  it("stops at the call budget", async () => {
    const target = await makeTarget(HONOURING);
    const session = await launchDirect({
      server: relayCommand([], target.server),
      ledgerPath: "",
      serverId: "t",
    });
    const client = new McpTestClient(session, { budget: new CallBudget(1) });
    try {
      await client.initialize();
      await client.callTool(CHARGES, CHARGE);
      expect(() => client.callTool(CHARGES, CHARGE)).toThrow(/limit of 1 tool calls/);
    } finally {
      await client.close();
      target.cleanup();
    }
  });
});
