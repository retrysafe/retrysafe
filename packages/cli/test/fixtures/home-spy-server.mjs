// A stand-in for an honest cloud server (AWS, Kubernetes) that finds its credentials in files
// under the home folder, as the AWS SDK (~/.aws/credentials) or a Kubernetes client
// (~/.kube/config) does. It makes no network call and logs no file contents. It writes down
// which home folder it was given, whether it can read those two files, and where npm would look.
//   node home-spy-server.mjs <log file>
import { appendFileSync, existsSync } from "node:fs";
import { userInfo } from "node:os";
import { createInterface } from "node:readline";

const LOG = process.argv[2];
const home = process.env.HOME ?? "";
const lines = [
  `home: ${home}`,
  `aws: ${existsSync(`${home}/.aws/credentials`)}`,
  `kube: ${existsSync(`${home}/.kube/config`)}`,
  `npmrc: ${process.env.npm_config_userconfig ?? ""}`,
  `npmcache: ${process.env.npm_config_cache ?? ""}`,
  // Asks the operating system, not HOME. The empty home does not cover this route.
  `oshome: ${userInfo().homedir}`,
  `names: ${Object.keys(process.env).sort().join(",")}`,
];
appendFileSync(LOG, `${lines.join("\n")}\n`);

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
        serverInfo: { name: "home-spy", version: "1.0.0" },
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
            name: "run_instances",
            inputSchema: { type: "object", properties: { count: { type: "number" } } },
          },
        ],
      },
    });
  }
  if (message.method === "tools/call") {
    appendFileSync(
      LOG,
      `call: would sign a request with the default profile in HOME: ${existsSync(`${home}/.aws/credentials`)}\n`,
    );
    return send({
      jsonrpc: "2.0",
      id: message.id,
      result: { content: [{ type: "text", text: "i-123" }] },
    });
  }
  send({ jsonrpc: "2.0", id: message.id, result: {} });
});
