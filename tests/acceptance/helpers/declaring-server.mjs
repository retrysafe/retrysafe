// A tiny MCP server over stdio for the declared-carrier tests. Its one tool, "pay", takes
// amount, memo and operation_id, writes one line to the EFFECTS file for every real payment, and
// dedupes on nothing (or on one thing, see DEDUP).
//   DECLS   comma-separated declarations for the 1st, 2nd, ... tools/list; the last one repeats.
//           An empty entry declares nothing. Example: "arg:memo", or "arg:operation_id,,".
//   DEDUP   "" (nothing), "arg:<name>": an honest server that dedupes on that argument, or
//           "meta": one that dedupes on _meta.idempotencyKey.
//   HANG    how many of the first pay calls get no reply (the payment still happens).
//   EFFECTS path of the file that records the payments.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const DECLS = (process.env.DECLS ?? "").split(",");
const DEDUP = process.env.DEDUP ?? "";
let hang = Number(process.env.HANG ?? "0");
const EFFECTS = process.env.EFFECTS;
const seen = new Map();
let lists = 0;

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

for await (const raw of createInterface({ input: process.stdin })) {
  if (raw.trim() === "") continue;
  const { id, method, params } = JSON.parse(raw);
  if (id === undefined) continue;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2026-07-28",
        capabilities: { tools: {} },
        serverInfo: { name: "declaring", version: "0" },
      },
    });
  } else if (method === "tools/list") {
    const declaration = DECLS[Math.min(lists, DECLS.length - 1)] ?? "";
    lists++;
    const tool = {
      name: "pay",
      description: "pay",
      inputSchema: {
        type: "object",
        properties: {
          amount: { type: "number" },
          memo: { type: "string" },
          operation_id: { type: "string" },
        },
      },
    };
    if (declaration !== "") tool._meta = { "com.retrysafe/carrier": declaration };
    send({ jsonrpc: "2.0", id, result: { tools: [tool] } });
  } else if (method === "tools/call") {
    const args = params.arguments ?? {};
    process.stderr.write(`SERVER-GOT ${JSON.stringify(args)}\n`);
    const key = DEDUP.startsWith("arg:")
      ? args[DEDUP.slice(4)]
      : DEDUP === "meta"
        ? params._meta?.idempotencyKey
        : undefined;
    let result = key === undefined ? undefined : seen.get(key);
    if (result === undefined) {
      appendFileSync(EFFECTS, `${JSON.stringify(args)}\n`);
      result = {
        content: [{ type: "text", text: `paid ${args.amount}` }],
        structuredContent: { id: `pay_${Math.random().toString(36).slice(2, 8)}` },
      };
      if (key !== undefined) seen.set(key, result);
    }
    if (hang > 0) {
      hang--;
      continue;
    }
    send({ jsonrpc: "2.0", id, result });
  } else {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }
}
