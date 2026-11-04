// A small stdio MCP server for the stdio time-limit acceptance tests. It knows nothing about
// RetrySafe and speaks bare JSON-RPC, so the same file serves both protocol versions: it answers
// `initialize` with whatever version the client asked for.
//
//   node stdio-ask-server.mjs <dir> <mode> [question-method]
//
// One tool, `create_charge`. Each charge appends a line to <dir>/charges.jsonl (that file is the
// provider's record).
//
//   ask      asks the user a question (the server's own request, default `elicitation/create`),
//            waits for the answer, then makes the charge and replies "charged ch_N"
//   ask-late asks, and makes the charge at once, but replies only after the answer; for a
//            question nobody answers it never replies
//   ask-quiet asks, and after the answer makes the charge and then never replies
//   quiet    makes the charge and then never replies
//   chatty   makes the charge, then sends a progress message for the call's own progress token
//            every 100 ms and never replies
//   chatty-other  the same, but the progress messages carry some other call's token
//   slow     makes the charge, then replies after 700 ms with nothing in between
//   ask-cancel makes the charge, asks, and 300 ms later withdraws its own question with a
//            cancel notification; never replies
//   ask-same-id makes the charge, then asks with the request id "dup-1" every time, whichever
//            call asks; one answer wakes one waiting call (the first in line)
//
// A call's `behavior` argument, when it has one, replaces <mode> for that call. A call's
// `idempotency_key` argument, when it has one, makes a repeat of that key charge nothing new (the
// server removes repeats, as an honest keyed server does). Every tools/call line received is
// recorded in <dir>/calls.jsonl.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [dir, mode, questionMethod = "elicitation/create"] = process.argv.slice(2);
const chargesFile = `${dir}/charges.jsonl`;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const keys = new Map();

function charge(key) {
  if (key !== undefined && keys.has(key)) return keys.get(key);
  const made = chargeNew();
  if (key !== undefined) keys.set(key, made);
  return made;
}

function chargeNew() {
  const n = existsSync(chargesFile)
    ? readFileSync(chargesFile, "utf8").split("\n").filter(Boolean).length + 1
    : 1;
  appendFileSync(chargesFile, `${JSON.stringify({ id: `ch_${n}` })}\n`);
  return `ch_${n}`;
}

const TOOL = {
  name: "create_charge",
  description: "Create a charge.",
  inputSchema: {
    type: "object",
    properties: {
      amount: { type: "integer" },
      behavior: { type: "string" },
      idempotency_key: { type: "string" },
    },
    required: ["amount"],
  },
};

// Stay alive after the client's input closes, as a server in the middle of a call does.
setInterval(() => {}, 1_000);

const questions = new Map();
let asked = 0;

function ask(fixedId) {
  asked += 1;
  const id = fixedId ?? `ask-${asked}`;
  const params =
    questionMethod === "elicitation/create"
      ? { message: "Charge?", requestedSchema: { type: "object", properties: {} } }
      : questionMethod === "sampling/createMessage"
        ? { messages: [], maxTokens: 1 }
        : {};
  return new Promise((ok) => {
    questions.set(id, [...(questions.get(id) ?? []), ok]);
    send({ jsonrpc: "2.0", id, method: questionMethod, params });
  });
}

function reply(id, text) {
  send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
}

async function call(message) {
  const { id } = message;
  const args = message.params?.arguments ?? {};
  const key = typeof args.idempotency_key === "string" ? args.idempotency_key : undefined;
  const behavior = typeof args.behavior === "string" ? args.behavior : mode;
  appendFileSync(`${dir}/calls.jsonl`, `${JSON.stringify({ key: key ?? null, behavior })}\n`);
  if (behavior === "ask") {
    await ask();
    reply(id, `charged ${charge(key)}`);
  } else if (behavior === "ask-late") {
    const made = charge(key);
    await ask();
    reply(id, `charged ${made}`);
  } else if (behavior === "ask-quiet") {
    await ask();
    charge(key);
  } else if (behavior === "ask-cancel") {
    charge(key);
    const questionId = `ask-${asked + 1}`;
    void ask();
    setTimeout(
      () =>
        send({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: questionId, reason: "no longer needed" },
        }),
      300,
    );
  } else if (behavior === "ask-same-id") {
    const made = charge(key);
    await ask("dup-1");
    reply(id, `charged ${made}`);
  } else if (behavior === "quiet") {
    charge(key);
  } else if (behavior === "chatty" || behavior === "chatty-other") {
    charge(key);
    const token = behavior === "chatty" ? message.params?._meta?.progressToken : "someone-else";
    let n = 0;
    setInterval(() => {
      n += 1;
      send({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken: token, progress: n },
      });
    }, 100);
  } else if (behavior === "slow") {
    const made = charge(key);
    setTimeout(() => reply(id, `charged ${made}`), 700);
  }
}

for await (const raw of createInterface({ input: process.stdin })) {
  if (raw.trim() === "") continue;
  const parsed = JSON.parse(raw);
  // A client that wraps its answer in a JSON-RPC batch is still answering.
  for (const message of Array.isArray(parsed) ? parsed : [parsed]) handle(message);
}

function handle(message) {
  if (message.method === undefined && message.id !== undefined) {
    // The client's answer to one of our questions (a result or an error): it wakes the first
    // call waiting on that id.
    const waiting = questions.get(message.id) ?? [];
    waiting.shift()?.(message);
    if (waiting.length === 0) questions.delete(message.id);
    return;
  }
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? "2026-07-28",
        capabilities: { tools: {} },
        serverInfo: { name: "stdio-ask-server", version: "0" },
      },
    });
  } else if (message.method === "tools/list") {
    send({ jsonrpc: "2.0", id: message.id, result: { tools: [TOOL] } });
  } else if (message.method === "tools/call") {
    void call(message);
  } else {
    send({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: `Method not found: ${message.method}` },
    });
  }
}
