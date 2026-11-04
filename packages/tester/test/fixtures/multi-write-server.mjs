// A stand-in MCP server for tests. One tool call is one action that makes several provider
// writes (for example create an order, then confirm it). Settings come from the environment:
//   EFFECTS_PER_CALL   writes per action (default 2)
//   HONOUR_KEY         "0" to ignore idempotency keys (default: honour them, across restarts)
//   UNSTABLE           "1": the second action in a process makes one write fewer than the first
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const STATE = process.env.RETRYSAFE_FAKE_PROVIDER_STATE;
const KEYS = `${STATE}.keys.json`;
const PER_CALL = Number(process.env.EFFECTS_PER_CALL ?? "2");
const HONOUR = process.env.HONOUR_KEY !== "0";
const UNSTABLE = process.env.UNSTABLE === "1";
const readKeys = () => (existsSync(KEYS) ? JSON.parse(readFileSync(KEYS, "utf8")) : {});
let actions = 0;

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    return reply(message.id, {
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "multi-write", version: "1.0.0" },
    });
  }
  if (message.method === "tools/list") {
    return reply(message.id, {
      tools: [
        {
          name: "create_order",
          inputSchema: {
            type: "object",
            properties: { idempotencyKey: { type: "string" }, amount: { type: "number" } },
          },
        },
      ],
    });
  }
  if (message.method === "tools/call") {
    const key =
      message.params.arguments?.idempotencyKey ?? message.params._meta?.idempotencyKey ?? null;
    const seen = readKeys();
    if (HONOUR && key !== null && seen[key]) {
      return reply(message.id, { content: [{ type: "text", text: seen[key] }] });
    }
    actions += 1;
    const order = `ord_${process.pid}_${actions}`;
    const writes = UNSTABLE && actions > 1 ? Math.max(1, PER_CALL - 1) : PER_CALL;
    for (let i = 0; i < writes; i++) {
      const effect = {
        id: `${order}_w${i}`,
        operation: "create_order",
        args: {},
        idempotencyKey: key,
        committedAt: new Date().toISOString(),
        committedAtMs: Date.now(),
        object: {},
      };
      appendFileSync(STATE, `${JSON.stringify({ type: "effect", effect })}\n`);
    }
    if (HONOUR && key !== null) {
      seen[key] = order;
      writeFileSync(KEYS, JSON.stringify(seen));
    }
    return reply(message.id, { content: [{ type: "text", text: order }] });
  }
  reply(message.id, {});
});
