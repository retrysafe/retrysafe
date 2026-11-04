/**
 * A tiny scripted MCP server for the proxy tests, run as a real child process. It logs every
 * line it receives (raw) to the file given by --log, so a test can see exactly what reached it.
 * The fake server from the tester package covers provider effects; this one covers wire fidelity.
 */
import { appendFileSync, closeSync } from "node:fs";
import { createInterface } from "node:readline";

const logFlag = process.argv.indexOf("--log");
const logPath = logFlag >= 0 ? process.argv[logFlag + 1] : undefined;

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

interface Incoming {
  id?: string | number;
  method?: string;
  params?: { name?: string; arguments?: { mode?: string } };
  result?: unknown;
}

for await (const raw of createInterface({ input: process.stdin })) {
  if (raw.trim() === "") continue;
  if (logPath !== undefined) appendFileSync(logPath, `${raw}\n`);
  const message = JSON.parse(raw) as Incoming;
  const { id, method } = message;

  if (method === undefined && id === "srv-1") {
    // The client answered our request: tell it what it said.
    send({
      jsonrpc: "2.0",
      method: "notifications/got-answer",
      params: { result: message.result },
    });
    continue;
  }
  if (id === undefined) continue;

  switch (method) {
    case "initialize":
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2026-07-28",
          capabilities: { tools: {} },
          serverInfo: { name: "mock", version: "0" },
        },
      });
      if (process.argv.includes("--deaf")) {
        // Stop listening but stay alive, so writes to us fail while we are still "running".
        process.stdin.destroy();
        process.stdin.once("close", () => {
          // Node leaves fd 0 open when stdin is destroyed; close it so the pipe has no reader.
          closeSync(0);
          send({ jsonrpc: "2.0", method: "notifications/deaf" });
        });
        setInterval(() => {}, 60_000);
        break;
      }
      // A request from the server to the client, mid-session.
      send({ jsonrpc: "2.0", id: "srv-1", method: "sampling/createMessage", params: { x: 1 } });
      break;
    case "ping":
      send({ jsonrpc: "2.0", id, result: {} });
      break;
    case "tools/list":
      send({
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            {
              name: "lookup",
              inputSchema: { type: "object" },
              annotations: { readOnlyHint: true },
            },
            { name: "act", inputSchema: { type: "object" } },
          ],
        },
      });
      break;
    case "tools/call": {
      const mode = message.params?.arguments?.mode ?? "ok";
      if (message.params?.name === "lookup") {
        send({
          jsonrpc: "2.0",
          id,
          result: { isError: false, content: [{ type: "text", text: "found" }] },
        });
      } else if (mode === "ok") {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            isError: false,
            content: [{ type: "text", text: "done" }],
            structuredContent: { id: "act_1" },
          },
        });
      } else if (mode === "server-error") {
        send({ jsonrpc: "2.0", id, error: { code: -32603, message: "boom" } });
      } else if (mode === "exit") {
        process.exit(3);
      }
      // mode "silent": no reply at all.
      break;
    }
    default:
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}
