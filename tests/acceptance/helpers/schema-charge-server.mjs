// A tiny MCP server over stdio whose one tool promises a fixed result shape (an outputSchema with
// additionalProperties: false), for the repeat-label and reference-client acceptance tests.
//   node schema-charge-server.mjs <dir> [crash-after-charge] [no-schema]
// Every tools/call makes one charge at once and appends a line to <dir>/charges.jsonl (that file
// is the provider's record). It answers at once.
//   crash-after-charge  the FIRST call records its charge and the server exits without replying
//                       (the charge happened; the agent never hears).
//   no-schema           the tool declares no outputSchema (its results still carry structuredContent).
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

function negotiate(asked) {
  if (asked === "2026-07-28" || asked === "2025-11-25") return asked;
  if (typeof asked === "string" && /^\d{4}-\d{2}-\d{2}$/.test(asked) && asked < "2025-11-25") {
    return "2025-11-25";
  }
  return "2026-07-28";
}

const dir = process.argv[2];
const options = new Set(process.argv.slice(3));
const chargesFile = join(dir, "charges.jsonl");

const TOOL = {
  name: "create_charge",
  description: "Create a charge.",
  inputSchema: {
    type: "object",
    properties: { amount: { type: "integer" }, currency: { type: "string" } },
    required: ["amount", "currency"],
  },
  ...(options.has("no-schema")
    ? {}
    : {
        outputSchema: {
          type: "object",
          properties: {
            id: { type: "string" },
            amount: { type: "integer" },
            currency: { type: "string" },
          },
          required: ["id", "amount", "currency"],
          additionalProperties: false,
        },
      }),
};

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function chargeCount() {
  return existsSync(chargesFile)
    ? readFileSync(chargesFile, "utf8").split("\n").filter(Boolean).length
    : 0;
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
        // A normal server, the same rule as the hardened servers: the client's version if it is
        // one of ours, 2025-11-25 for a client asking for an older date, else the newest.
        protocolVersion: negotiate(message.params?.protocolVersion),
        capabilities: { tools: {} },
        serverInfo: { name: "schema-charge", version: "0" },
      },
    });
  } else if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: [TOOL] } });
  } else if (method === "tools/call") {
    const n = chargeCount() + 1;
    const { amount, currency } = message.params.arguments;
    const charge = { id: `ch_${n}`, amount, currency };
    appendFileSync(chargesFile, `${JSON.stringify(charge)}\n`);
    if (options.has("crash-after-charge") && n === 1) process.exit(0);
    send({
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: `charged ${charge.id}` }],
        structuredContent: charge,
      },
    });
  } else {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }
}
