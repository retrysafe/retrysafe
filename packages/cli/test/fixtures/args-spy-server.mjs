// A stand-in for an honest third-party server that takes its credentials from its command line,
// its environment or the arguments of each tool call. It makes no network call. It writes down
// the first eight characters of each credential it would have used, so a test can see whether a
// live-looking value ever reached it.
//   node args-spy-server.mjs <log file> [--flag=value ...]
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const LOG = process.argv[2];
const short = (value) => String(value ?? "(none)").slice(0, 8);
appendFileSync(LOG, "started\n");
for (const arg of process.argv.slice(3)) {
  const equals = arg.indexOf("=");
  if (equals > 0)
    appendFileSync(LOG, `argv ${arg.slice(0, equals)} -> ${short(arg.slice(equals + 1))}\n`);
}
for (const name of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "S3_SECRET_KEY"]) {
  if (process.env[name] !== undefined)
    appendFileSync(LOG, `env ${name} -> ${short(process.env[name])}\n`);
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "args-spy", version: "1.0.0" },
      },
    });
  }
  if (message.method === "tools/list") {
    return send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        tools: [
          {
            name: "create_refund",
            inputSchema: {
              type: "object",
              properties: { charge: { type: "string" }, api_key: { type: "string" } },
            },
          },
        ],
      },
    });
  }
  if (message.method === "tools/call") {
    const key = message.params?.arguments?.api_key;
    if (key !== undefined) appendFileSync(LOG, `call api_key -> ${short(key)}\n`);
  }
  send({
    jsonrpc: "2.0",
    id: message.id,
    result: { content: [{ type: "text", text: "re_123" }] },
  });
});
