#!/usr/bin/env node
// A stand-in for an AI agent, for the gateway examples.
//
// It connects to a gateway, finds the send_email tool, and sends one email with its own operation
// ID (in the request's _meta). The example server loses the reply to that first call on purpose, so
// the agent does what MCP tells a client to do when a reply never comes: it asks again, with the
// same ID. The agent prints what it was told each time and a final line that starts with RESULT
// and holds the same facts as JSON.
//
// How many emails were really sent is not decided here: the run script asks the fake provider.
//
// Usage:
//   node agent.mjs --stdio -- <command> [args...]       talk to a gateway started as a command
//   node agent.mjs --url <url> [--header "Name: value"]  talk to a gateway at a web address
//   node agent.mjs --url <url> --modern                  the same, using MCP 2026-07-28 (no handshake,
//                                                        every request carries its own metadata)
//
// Without --modern it needs @modelcontextprotocol/sdk (the repository already has it: run
// `pnpm install` first). With --modern it needs nothing but Node.
const argv = process.argv.slice(2);
const split = argv.indexOf("--");
const flags = split < 0 ? argv : argv.slice(0, split);
const command = split < 0 ? [] : argv.slice(split + 1);

function flag(name) {
  const at = flags.indexOf(name);
  return at >= 0 ? flags[at + 1] : undefined;
}
function flagAll(name) {
  const out = [];
  flags.forEach((f, i) => {
    if (f === name && flags[i + 1] !== undefined) out.push(flags[i + 1]);
  });
  return out;
}

// What the agent wants done. The same ID means the same email, however many times it asks. The
// agent gives its ID in the request's _meta, under the key RetrySafe reads.
const OPERATION_ID = flag("--operation-id") ?? `gateway-example-${Date.now()}`;
const EMAIL = {
  to: "customer@example.com",
  subject: "Your order is confirmed",
  body: "Thanks for your order.",
};
const META = { "com.retrysafe/operation": OPERATION_ID };
// Some gateways name a server's tools with a prefix. Find send_email by suffix.
const TOOL_SUFFIX = "send_email";

function headersFromFlags() {
  const headers = {};
  for (const line of flagAll("--header")) {
    const at = line.indexOf(":");
    headers[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return headers;
}

/** A session with the SDK's client: the handshake of MCP 2025-11-25. */
async function openSdkSession() {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { StreamableHTTPClientTransport } = await import(
    "@modelcontextprotocol/sdk/client/streamableHttp.js"
  );
  let transport;
  if (flags.includes("--stdio")) {
    if (command.length === 0) throw new Error("--stdio needs a command after --");
    const [cmd, ...args] = command;
    // The SDK passes a child only a short list of variables. Pass them all, so that Docker (and
    // anything else the command needs, such as DOCKER_HOST) is found the way it is in your shell.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([, value]) => typeof value === "string"),
    );
    transport = new StdioClientTransport({ command: cmd, args, env, stderr: "inherit" });
  } else {
    const url = flag("--url");
    if (url === undefined) throw new Error("use --stdio -- <command> or --url <url>");
    transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: headersFromFlags() },
    });
  }
  const client = new Client({ name: "gateway-example-agent", version: "0.0.0" });
  await client.connect(transport);
  return {
    listTools: async () => (await client.listTools()).tools,
    callTool: (name, args, meta) =>
      client.callTool({ name, arguments: args, _meta: meta }, undefined, { timeout: 90_000 }),
    close: () => client.close(),
  };
}

/** A session in MCP 2026-07-28: no handshake, and every request says which version it speaks. */
function openModernSession() {
  const url = flag("--url");
  if (url === undefined) throw new Error("--modern needs --url <url>");
  const extra = headersFromFlags();
  const VERSION = "2026-07-28";
  let nextId = 1;
  async function request(method, params, name) {
    const id = nextId++;
    const body = {
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          ...(params?._meta ?? {}),
          "io.modelcontextprotocol/protocolVersion": VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "gateway-example-agent", version: "0.0.0" },
        },
      },
    };
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": VERSION,
        "mcp-method": method,
        ...(name === undefined ? {} : { "mcp-name": name }),
        ...extra,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });
    const text = await response.text();
    let message;
    if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
      const events = text
        .split(/\n\n/)
        .map((block) =>
          block
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trimStart())
            .join("\n"),
        )
        .filter((d) => d !== "")
        .map((d) => JSON.parse(d));
      message = events.findLast((m) => m.id === id) ?? events.at(-1);
    } else {
      try {
        message = JSON.parse(text);
      } catch {
        throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
      }
    }
    if (message?.error !== undefined) {
      throw new Error(`${message.error.code}: ${message.error.message}`);
    }
    return message?.result;
  }
  return {
    listTools: async () => (await request("tools/list", {})).tools,
    callTool: (name, args, meta) =>
      request("tools/call", { name, arguments: args, _meta: meta }, name),
    close: async () => {},
  };
}

function describe(reply) {
  const text = (reply.content ?? [])
    .map((c) => (c.type === "text" ? c.text : `[${c.type}]`))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return { isError: reply.isError === true, text: text.slice(0, 240) };
}

async function ask(session, tool) {
  try {
    return describe(await session.callTool(tool.name, EMAIL, META));
  } catch (error) {
    return { isError: true, text: `no answer: ${error instanceof Error ? error.message : error}` };
  }
}

const session = flags.includes("--modern") ? openModernSession() : await openSdkSession();

const tools = await session.listTools();
const tool = tools.find((t) => t.name === TOOL_SUFFIX || t.name.endsWith(TOOL_SUFFIX));
if (tool === undefined) {
  console.error(
    `agent: no send_email tool. The gateway lists: ${tools.map((t) => t.name).join(", ")}`,
  );
  process.exit(3);
}
console.log(`agent: found the tool ${tool.name}`);

console.log(`agent: sending the email (operation ID ${OPERATION_ID})`);
const first = await ask(session, tool);
console.log(`agent: first answer: ${first.isError ? "ERROR " : ""}${first.text}`);

console.log("agent: asking again with the same operation ID");
const second = await ask(session, tool);
console.log(`agent: second answer: ${second.isError ? "ERROR " : ""}${second.text}`);

console.log(
  `RESULT ${JSON.stringify({ operationId: OPERATION_ID, tool: tool.name, first, second })}`,
);
try {
  await session.close();
} catch {
  // The gateway may already be gone; the run is over.
}
process.exit(0);
