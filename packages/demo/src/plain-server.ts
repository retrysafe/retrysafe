/**
 * A plain Stripe-style MCP server, for the demo's "before" side.
 *
 * It does what most MCP servers do today: it takes the tool arguments and sends them to the
 * provider. It sends no idempotency key and keeps no record, so the same request twice is two
 * charges. It is a stand-in written for this demo, not the official Stripe server.
 *
 * Newline-delimited JSON-RPC on stdin and stdout. Reads STRIPE_BASE_URL and STRIPE_SECRET_KEY.
 */
import { createInterface } from "node:readline";

const baseUrl = (process.env.STRIPE_BASE_URL ?? "").replace(/\/+$/, "");
const apiKey = process.env.STRIPE_SECRET_KEY ?? "";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function write(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const TOOL = {
  name: "create-payment-intent",
  description: "Charge a customer: create a payment intent in Stripe.",
  inputSchema: {
    type: "object",
    properties: {
      amount: { type: "integer", minimum: 1, description: "Amount in cents." },
      currency: { type: "string", description: "Three-letter currency code, for example usd." },
    },
    required: ["amount", "currency"],
  },
};

async function charge(args: Record<string, unknown>): Promise<unknown> {
  const form = new URLSearchParams();
  for (const name of ["amount", "currency"]) {
    if (args[name] !== undefined) form.append(name, String(args[name]));
  }
  try {
    const response = await fetch(`${baseUrl}/v1/payment_intents`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
    const json: unknown = await response.json();
    if (response.ok && isRecord(json) && typeof json.id === "string") {
      return {
        content: [{ type: "text", text: `Charged. Payment ${json.id} created.` }],
        structuredContent: json,
      };
    }
    return {
      isError: true,
      content: [{ type: "text", text: `Stripe answered ${response.status}.` }],
    };
  } catch (error) {
    return {
      isError: true,
      content: [{ type: "text", text: `Could not reach Stripe: ${String(error)}` }],
    };
  }
}

async function serve(line: string): Promise<void> {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (!isRecord(message) || typeof message.method !== "string") return;
  const id = message.id;
  if (id === undefined) return; // A notification: no answer.
  switch (message.method) {
    case "initialize":
      write({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2026-07-28",
          capabilities: { tools: {} },
          serverInfo: { name: "plain-stripe-mcp", version: "0.0.0" },
        },
      });
      return;
    case "tools/list":
      write({ jsonrpc: "2.0", id, result: { tools: [TOOL] } });
      return;
    case "tools/call": {
      const params = isRecord(message.params) ? message.params : {};
      const args = isRecord(params.arguments) ? params.arguments : {};
      write({ jsonrpc: "2.0", id, result: await charge(args) });
      return;
    }
    default:
      write({ jsonrpc: "2.0", id, result: {} });
  }
}

const pending = new Set<Promise<void>>();
const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
for await (const line of lines) {
  if (line.trim() === "") continue;
  const work = serve(line).finally(() => pending.delete(work));
  pending.add(work);
}
await Promise.all([...pending]);
