// A small MCP server for the cost line's harness tests (owner ruling 2, October 28). Its only
// writing tool, `ask_model`, posts a model call (a JSON body naming a model beside messages) to the
// fake provider at FAKE_URL with the Host header MODEL_HOST, and posts it again on every call, with
// no key, so a retry is a repeated paid call. `list_items` says it is read-only and only reads.
import { request } from "node:http";
import { createInterface } from "node:readline";

const BASE = process.env.FAKE_URL;
const HOST = process.env.MODEL_HOST ?? "api.openai.com";

const TOOLS = [
  {
    name: "ask_model",
    description: "Answers a question.",
    inputSchema: {
      type: "object",
      properties: { question: { type: "string" } },
      required: ["question"],
    },
  },
  {
    name: "list_items",
    description: "Lists items.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
];

function send(method, path, body) {
  const url = new URL(path, BASE);
  const data = body === undefined ? "" : JSON.stringify(body);
  return new Promise((ok, fail) => {
    const req = request(
      {
        host: url.hostname,
        port: Number(url.port),
        method,
        path: url.pathname,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(data),
          host: HOST,
        },
      },
      (res) => {
        const parts = [];
        res.on("data", (c) => parts.push(c));
        res.on("end", () => ok(Buffer.concat(parts).toString("utf8")));
      },
    );
    req.on("error", fail);
    req.end(data);
  });
}

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

async function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    reply(id, {
      protocolVersion: params?.protocolVersion ?? "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "model-call-fixture", version: "1.0.0" },
    });
  } else if (method === "tools/list") {
    reply(id, { tools: TOOLS });
  } else if (method === "tools/call") {
    const args = params.arguments ?? {};
    const out =
      params.name === "ask_model"
        ? await send("POST", "/v1/chat/completions", {
            model: "gpt-4o",
            max_tokens: 64,
            messages: [{ role: "user", content: args.question }],
          })
        : await send("GET", "/v1/items");
    reply(id, { content: [{ type: "text", text: out }] });
  } else if (id !== undefined) {
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "not found" } })}\n`,
    );
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  void handle(JSON.parse(line));
});
