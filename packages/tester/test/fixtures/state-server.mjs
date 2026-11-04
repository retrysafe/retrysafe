// A small MCP server for the scan-ready rule's harness tests (owner ruling 3, October 29). Every
// writing tool posts to the fake provider at FAKE_URL, with no key, on every call, so a retry
// sends the request again:
//   - `deactivate_triggered_campaign` sets a campaign's state (Iterable's address, camelCase);
//   - `add_requester_to_group` adds an existing requester to a group (Freshservice's address);
//   - `create_list` makes a new list with a name (a real create);
//   - `list_items` says it is read-only and only reads.
import { request } from "node:http";
import { createInterface } from "node:readline";

const BASE = process.env.FAKE_URL;
const HOST = "api.campaigns.test";

const TOOLS = [
  {
    name: "deactivate_triggered_campaign",
    description: "Deactivate a triggered campaign.",
    inputSchema: {
      type: "object",
      properties: { campaign: { type: "string" } },
      required: ["campaign"],
    },
  },
  {
    name: "add_requester_to_group",
    description: "Add a requester to a requester group.",
    inputSchema: {
      type: "object",
      properties: { group: { type: "string" } },
      required: ["group"],
    },
  },
  {
    name: "create_list",
    description: "Create a list.",
    inputSchema: {
      type: "object",
      properties: { title: { type: "string" } },
      required: ["title"],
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

async function call(name, args) {
  switch (name) {
    case "deactivate_triggered_campaign":
      return send("POST", "/api/campaigns/deactivateTriggered", { campaignId: 4242 });
    case "add_requester_to_group":
      return send("POST", "/api/v2/requester_groups/1/members/1");
    case "create_list":
      return send("POST", "/api/lists", { name: args.title });
    default:
      return send("GET", "/v1/items");
  }
}

async function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    reply(id, {
      protocolVersion: params?.protocolVersion ?? "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "state-fixture", version: "1.0.0" },
    });
  } else if (method === "tools/list") {
    reply(id, { tools: TOOLS });
  } else if (method === "tools/call") {
    const out = await call(params.name, params.arguments ?? {});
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
