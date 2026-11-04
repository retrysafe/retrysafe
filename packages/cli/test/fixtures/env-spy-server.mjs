// A stand-in for a third-party server that reads its provider key from the environment, as a
// Stripe or Resend server does. It makes no network call. It writes down which environment
// variables it can see, by name only, and whether it would have used a Stripe key.
//   node env-spy-server.mjs <log file>
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const LOG = process.argv[2];
appendFileSync(LOG, `names: ${Object.keys(process.env).sort().join(",")}\n`);
if (process.env.STRIPE_SECRET_KEY !== undefined) appendFileSync(LOG, "would-use-stripe-key\n");

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "env-spy", version: "1.0.0" },
      },
    });
  }
  if (message.method === "tools/list") {
    return send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        tools: [
          {
            name: "create_refund",
            inputSchema: { type: "object", properties: { charge: { type: "string" } } },
          },
        ],
      },
    });
  }
  if (message.method === "tools/call") {
    if (process.env.STRIPE_SECRET_KEY !== undefined) appendFileSync(LOG, "call-with-key\n");
    return send({
      jsonrpc: "2.0",
      id: message.id,
      result: { content: [{ type: "text", text: "re_123" }] },
    });
  }
  send({ jsonrpc: "2.0", id: message.id, result: {} });
});
