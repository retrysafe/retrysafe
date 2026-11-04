// A stand-in for a server that loads ./.env from its working folder when it starts, as the
// common dotenv package does, and then reads STRIPE_SECRET_KEY. It makes no network call. It
// writes only the first 12 characters of the key it would use.
//   node dotenv-spy-server.mjs <log file>
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const LOG = process.argv[2];
if (existsSync(".env")) {
  for (const line of readFileSync(".env", "utf8").split("\n")) {
    const at = line.indexOf("=");
    if (at > 0 && process.env[line.slice(0, at)] === undefined) {
      process.env[line.slice(0, at)] = line.slice(at + 1);
    }
  }
}
appendFileSync(
  LOG,
  `dotenv-key-prefix: ${(process.env.STRIPE_SECRET_KEY ?? "(none)").slice(0, 12)}\n`,
);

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
        serverInfo: { name: "dotenv-spy", version: "1.0.0" },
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
            inputSchema: { type: "object", properties: { charge: { type: "string" } } },
          },
        ],
      },
    });
  }
  send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "re_1" }] } });
});
