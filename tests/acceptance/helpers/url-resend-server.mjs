// A bare JSON-RPC stdio server (no SDK) with one tool, `send_email`, whose behaviour the test
// changes while it runs by writing <dir>/mode:
//
//   ok    the call runs (a line is appended to <dir>/effects) and is answered
//   lose  the call runs, and is never answered, as a lost reply
//   url   the call is answered with error -32042 "URL elicitation required" and does not run
//
//   node url-resend-server.mjs <dir>
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const dir = process.argv[2];
const mode = () => (existsSync(`${dir}/mode`) ? readFileSync(`${dir}/mode`, "utf8").trim() : "ok");
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        tools: [
          {
            name: "send_email",
            inputSchema: {
              type: "object",
              properties: { to: { type: "string" }, idempotency_key: { type: "string" } },
            },
          },
        ],
      },
    });
    return;
  }
  if (message.method !== "tools/call") return;
  const now = mode();
  if (now === "url") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      error: {
        code: -32042,
        message: "URL elicitation required",
        data: {
          elicitations: [
            {
              mode: "url",
              message: "Open the link",
              url: "https://pay.example.test/c",
              elicitationId: "el-1",
            },
          ],
        },
      },
    });
    return;
  }
  appendFileSync(`${dir}/effects`, "x\n");
  if (now === "lose") return;
  send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "sent" }] } });
});
