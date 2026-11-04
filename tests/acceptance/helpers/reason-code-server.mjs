// A tiny MCP server over stdio whose one tool always answers with an error that carries a
// reason code of the test's choosing.
//   node reason-code-server.mjs <code>
import { createInterface } from "node:readline";

const code = process.argv[2];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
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
        serverInfo: { name: "reason-code", version: "0" },
      },
    });
  } else if (method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: { tools: [{ name: "act", inputSchema: { type: "object" } }] },
    });
  } else if (method === "tools/call") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        isError: true,
        content: [{ type: "text", text: "Refused, free text that must not be passed on." }],
        structuredContent: { code },
      },
    });
  } else {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }
}
