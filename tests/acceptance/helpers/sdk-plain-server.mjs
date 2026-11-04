// A plain MCP server built with the official TypeScript SDK's server (@modelcontextprotocol/sdk
// 1.32.1, protocol 2025-11-25). It knows nothing about RetrySafe. The runtimes are put in front of
// it for the protocol 2025-11-25 acceptance tests.
//
//   node sdk-plain-server.mjs <dir> stdio [lose]
//   node sdk-plain-server.mjs <dir> http  [lose]
//
// One tool, `create_charge`, with an input and an output schema. Every call makes one charge at
// once: it appends a line to <dir>/charges.jsonl (that file is the provider's record). With
// `lose`, the first call makes its charge and then never answers, as a lost reply does.
//
// In http mode it is a stateful Streamable HTTP server (a session id is issued at initialize, and
// GET and DELETE work), listens on 127.0.0.1, and prints `PORT <number>` on stdout. Every request
// is also recorded, one JSON line each, in <dir>/requests.jsonl.
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  isInitializeRequest,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const [dir, transportKind, ...flags] = process.argv.slice(2);
const lose = flags.includes("lose");
const chargesFile = join(dir, "charges.jsonl");

const TOOL = {
  name: "create_charge",
  description: "Create a charge.",
  inputSchema: {
    type: "object",
    properties: { amount: { type: "integer" }, currency: { type: "string" } },
    required: ["amount", "currency"],
  },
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
};

function chargeCount() {
  return existsSync(chargesFile)
    ? readFileSync(chargesFile, "utf8").split("\n").filter(Boolean).length
    : 0;
}

function createPlainServer() {
  const server = new Server(
    { name: "sdk-plain-server", version: "0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [TOOL] }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const n = chargeCount() + 1;
    const { amount, currency } = request.params.arguments ?? {};
    const charge = { id: `ch_${n}`, amount, currency };
    appendFileSync(chargesFile, `${JSON.stringify(charge)}\n`);
    // The charge is made; the reply never comes.
    if (lose && n === 1) await new Promise(() => {});
    return {
      content: [{ type: "text", text: `charged ${charge.id}` }],
      structuredContent: charge,
    };
  });
  return server;
}

if (transportKind === "stdio") {
  await createPlainServer().connect(new StdioServerTransport());
} else {
  const transports = new Map();
  const readBody = (req) =>
    new Promise((ok, fail) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => ok(Buffer.concat(chunks).toString("utf8")));
      req.on("error", fail);
    });
  const http = createServer(async (req, res) => {
    const text = req.method === "POST" ? await readBody(req) : "";
    let body;
    try {
      body = text === "" ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    appendFileSync(
      join(dir, "requests.jsonl"),
      `${JSON.stringify({ method: req.method, headers: req.headers, body })}\n`,
    );
    const sessionId = req.headers["mcp-session-id"];
    let transport = typeof sessionId === "string" ? transports.get(sessionId) : undefined;
    if (transport === undefined) {
      if (req.method !== "POST" || !isInitializeRequest(body)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32000, message: "No valid session" },
          }),
        );
        return;
      }
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => transports.set(id, transport),
      });
      await createPlainServer().connect(transport);
    }
    await transport.handleRequest(req, res, body);
  });
  http.listen({ host: "127.0.0.1", port: 0 }, () => {
    console.log(`PORT ${http.address().port}`);
  });
}
