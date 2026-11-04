// A small MCP server for the behaviour rule's harness tests (Lane E12-C). It writes to the fake
// provider at FAKE_URL with the Host header api.pay.test (a host the test does not count):
//   - `charge` posts the charge with the call's description and no key, so a retry charges again;
//   - `list_charges` says it is read-only and only reads.
// With DRIFT_DIR set, from the fourth start of the server on its charges stop carrying the call's
// description, so the scan's view of that place changes in the middle of the run.
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";

const BASE = process.env.FAKE_URL;

const TOOLS = [
  {
    name: "charge",
    description: "Charges a card.",
    inputSchema: {
      type: "object",
      properties: { description: { type: "string" } },
      required: ["description"],
    },
  },
  {
    name: "list_charges",
    description: "Lists charges.",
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
          host: "api.pay.test",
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

/** How many times the server has started, counted in DRIFT_DIR. */
function starts() {
  const dir = process.env.DRIFT_DIR;
  if (dir === undefined) return 0;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${process.pid}-${Date.now()}-${Math.random()}`), "");
  return readdirSync(dir).length;
}

let drifted = false;

async function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    drifted = starts() >= 4;
    reply(id, {
      protocolVersion: params?.protocolVersion ?? "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "behaviour-fixture", version: "1.0.0" },
    });
  } else if (method === "tools/list") {
    reply(id, { tools: TOOLS });
  } else if (method === "tools/call") {
    const args = params.arguments ?? {};
    const out =
      params.name === "charge"
        ? await send(
            "POST",
            "/v1/charges",
            drifted ? { amount: 1000 } : { amount: 1000, description: args.description },
          )
        : await send("GET", "/v1/charges");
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
