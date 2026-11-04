// A tiny MCP server over stdio for the undelivered-reply acceptance tests.
//   node gated-charge-server.mjs <dir>
// Every tools/call makes one charge at once: it appends a line to <dir>/charges.jsonl (that file
// is the provider's record). It answers only once the file <dir>/release-<n> exists, where n is
// the charge number, so a test can hold the reply back while the charge has already happened.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const dir = process.argv[2];
const ledgerOfCharges = join(dir, "charges.jsonl");

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function chargeCount() {
  return existsSync(ledgerOfCharges)
    ? readFileSync(ledgerOfCharges, "utf8").split("\n").filter(Boolean).length
    : 0;
}

async function waitFor(path) {
  while (!existsSync(path)) await new Promise((ok) => setTimeout(ok, 5));
}

for await (const raw of createInterface({ input: process.stdin })) {
  if (raw.trim() === "") continue;
  const message = JSON.parse(raw);
  const { id, method } = message;
  if (id === undefined) continue;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2026-07-28",
        capabilities: { tools: {} },
        serverInfo: { name: "gated", version: "0" },
      },
    });
  } else if (method === "tools/call") {
    const n = chargeCount() + 1;
    const charge = { id: `ch_${n}`, ...message.params.arguments };
    appendFileSync(ledgerOfCharges, `${JSON.stringify(charge)}\n`);
    void waitFor(join(dir, `release-${n}`)).then(() =>
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `charged ${charge.id}` }],
          structuredContent: charge,
        },
      }),
    );
  } else {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }
}
