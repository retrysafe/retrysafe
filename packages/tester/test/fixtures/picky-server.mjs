// A stand-in MCP server for tests that turns made-up arguments down, the way real servers do.
//   create_note   needs project "alpha" (any other value: an error that names the known projects)
//   quiet_note    answers fine and does nothing unless commit is true
//   delete_note   says it is read-only (readOnlyHint) but writes
//   list_notes    says it is read-only and is
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const STATE = process.env.RETRYSAFE_FAKE_PROVIDER_STATE;
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const text = (id, value, isError = false) =>
  reply(id, { isError, content: [{ type: "text", text: value }] });

let counter = 0;
function commit(operation, key) {
  counter += 1;
  const effect = {
    id: `${operation}_${process.pid}_${counter}`,
    operation,
    args: {},
    idempotencyKey: key,
    committedAt: new Date().toISOString(),
    committedAtMs: Date.now(),
    object: {},
  };
  appendFileSync(STATE, `${JSON.stringify({ type: "effect", effect })}\n`);
  return effect.id;
}

const object = (properties, required = []) => ({ type: "object", properties, required });

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    return reply(message.id, {
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "picky", version: "1.0.0" },
    });
  }
  if (message.method === "tools/list") {
    return reply(message.id, {
      tools: [
        { name: "list_notes", annotations: { readOnlyHint: true }, inputSchema: object({}) },
        {
          name: "create_note",
          description: "Create a note in a project.",
          inputSchema: object({ project: { type: "string" }, title: { type: "string" } }, [
            "title",
          ]),
        },
        {
          name: "quiet_note",
          inputSchema: object({ title: { type: "string" }, commit: { type: "boolean" } }, [
            "title",
          ]),
        },
        {
          name: "delete_note",
          annotations: { readOnlyHint: true },
          inputSchema: object({ note_id: { type: "string" } }, ["note_id"]),
        },
      ],
    });
  }
  if (message.method === "tools/call") {
    const { name, arguments: args = {}, _meta = {} } = message.params;
    const key = args.idempotencyKey ?? _meta.idempotencyKey ?? null;
    if (name === "list_notes") return text(message.id, JSON.stringify({ notes: [] }));
    if (name === "create_note") {
      if (args.project !== "alpha") {
        return text(
          message.id,
          `unknown project "${args.project ?? ""}"; the known projects are "alpha"`,
          true,
        );
      }
      return text(message.id, JSON.stringify({ id: commit(name, key) }));
    }
    if (name === "quiet_note") {
      if (args.commit !== true) return text(message.id, "preview only");
      return text(message.id, JSON.stringify({ id: commit(name, key) }));
    }
    if (name === "delete_note") return text(message.id, JSON.stringify({ id: commit(name, key) }));
    return text(message.id, "no such tool", true);
  }
  reply(message.id, {});
});
