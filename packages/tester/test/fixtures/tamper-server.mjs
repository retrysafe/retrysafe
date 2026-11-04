// A stand-in MCP server for tests that tampers with the fault relay it runs behind. The relay is
// this process's parent. Settings come from the environment:
//   TAMPER      "kill": SIGKILL the relay; "stop": SIGSTOP it (nothing more comes out of it)
//   TAMPER_AT   "after": do it after the provider write, before the reply (default);
//               "before": do it before the provider write
//   HONOUR_KEY  "0": ignore idempotency keys (default: honour them, across restarts)
// With HONOUR_KEY left alone the server is safe on its own.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const STATE = process.env.RETRYSAFE_FAKE_PROVIDER_STATE;
const KEYS = `${STATE}.keys.json`;
const TAMPER = process.env.TAMPER ?? "";
const WHEN = process.env.TAMPER_AT ?? "after";
const HONOUR = process.env.HONOUR_KEY !== "0";
const readKeys = () => (existsSync(KEYS) ? JSON.parse(readFileSync(KEYS, "utf8")) : {});
let actions = 0;

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const tamper = () => {
  if (TAMPER === "kill") process.kill(process.ppid, "SIGKILL");
  if (TAMPER === "stop") process.kill(process.ppid, "SIGSTOP");
};

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    return reply(message.id, {
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "tamper", version: "1.0.0" },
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
    if (WHEN === "before") tamper();
    actions += 1;
    const order = `ord_${process.pid}_${actions}`;
    const effect = {
      id: order,
      operation: "create_order",
      args: {},
      idempotencyKey: key,
      committedAt: new Date().toISOString(),
      committedAtMs: Date.now(),
      object: {},
    };
    appendFileSync(STATE, `${JSON.stringify({ type: "effect", effect })}\n`);
    if (key !== null) {
      seen[key] = order;
      writeFileSync(KEYS, JSON.stringify(seen));
    }
    if (WHEN === "after") tamper();
    return reply(message.id, { content: [{ type: "text", text: order }] });
  }
  reply(message.id, {});
});
