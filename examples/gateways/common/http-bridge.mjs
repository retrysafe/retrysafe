#!/usr/bin/env node
// A small bridge from a web address to a server that talks over stdin and stdout.
//
// Some gateways (Obot's containerized servers, the Microsoft MCP gateway) reach a server over HTTP.
// RetrySafe's runtime wraps a server that starts from a command. This script lets the two meet:
// it starts the command (here, `retrysafe run -- <your server>`), and turns each HTTP POST of one
// JSON-RPC message into one line on the command's stdin, and the matching reply line into the
// HTTP answer. It adds nothing of its own to the messages.
//
// It keeps no session. One command is started and kept, because RetrySafe's runtime holds the
// record of what was sent in a file, and a lost reply is noticed by the process that sent it.
//
// Usage: node http-bridge.mjs [--port 8080] [--path /mcp] -- <command> [args...]
//   POST <path>     one JSON-RPC message (a request gets its reply, a notification gets 202)
//   GET  /healthz   200 when the command is running
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const split = argv.indexOf("--");
if (split < 0 || split === argv.length - 1) {
  console.error("usage: http-bridge.mjs [--port N] [--path /mcp] -- <command> [args...]");
  process.exit(2);
}
const options = argv.slice(0, split);
const [command, ...args] = argv.slice(split + 1);
const pick = (name, fallback) => {
  const at = options.indexOf(name);
  return at >= 0 && options[at + 1] !== undefined ? options[at + 1] : fallback;
};
const port = Number(pick("--port", "8080"));
const path = pick("--path", "/mcp");
const REPLY_WAIT_MS = Number(process.env.BRIDGE_REPLY_WAIT_MS ?? "120000");

const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
let running = true;
child.on("exit", (code) => {
  running = false;
  console.error(`bridge: the command ended (${code ?? "signal"})`);
  process.exit(code ?? 1);
});

/** Replies waiting for the command, by JSON-RPC id. */
const waiting = new Map();
const lines = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
lines.on("line", (line) => {
  if (line.trim() === "") return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const key = JSON.stringify(message.id);
  const resolve = message.method === undefined ? waiting.get(key) : undefined;
  if (resolve !== undefined) {
    waiting.delete(key);
    resolve(line);
  }
  // Anything else the command says on its own (a notification, or a question for the client) has
  // no request to answer here. It is dropped, not invented.
});

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) {
        reject(new Error("body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function send(response, status, body, type = "application/json") {
  response.writeHead(status, { "content-type": type });
  response.end(body);
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://bridge");
  if (url.pathname === "/healthz") {
    send(
      response,
      running ? 200 : 503,
      running ? "ok" : "the command is not running",
      "text/plain",
    );
    return;
  }
  if (url.pathname !== path) {
    send(response, 404, JSON.stringify({ error: "not found" }));
    return;
  }
  if (request.method !== "POST") {
    response.setHeader("allow", "POST");
    send(response, 405, JSON.stringify({ error: "POST only" }));
    return;
  }
  let message;
  try {
    message = JSON.parse(await readBody(request));
  } catch {
    send(response, 400, JSON.stringify({ error: "not JSON" }));
    return;
  }
  if (typeof message !== "object" || message === null || Array.isArray(message)) {
    send(response, 400, JSON.stringify({ error: "send one JSON-RPC message" }));
    return;
  }
  if (message.id === undefined || message.method === undefined) {
    // A notification, or the client's answer to a question: nothing to wait for.
    child.stdin.write(`${JSON.stringify(message)}\n`);
    response.writeHead(202);
    response.end();
    return;
  }
  const key = JSON.stringify(message.id);
  const reply = new Promise((resolve) => {
    waiting.set(key, resolve);
  });
  // The client may hang up before the reply comes. The bridge does not tell the command: a lost
  // reply is for RetrySafe's runtime to deal with, not for this script.
  child.stdin.write(`${JSON.stringify(message)}\n`);
  let timer;
  const line = await Promise.race([
    reply,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), REPLY_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  if (line === null) {
    waiting.delete(key);
    send(response, 504, JSON.stringify({ error: "no reply from the command" }));
    return;
  }
  send(response, 200, line);
});

server.listen({ host: "0.0.0.0", port }, () => {
  console.error(`bridge: listening on 0.0.0.0:${port}${path}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    child.kill("SIGTERM");
    server.close();
    setTimeout(() => process.exit(0), 500).unref();
  });
}
