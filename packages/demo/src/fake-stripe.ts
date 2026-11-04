/**
 * A small local imitation of Stripe's payment intent endpoint, for the demo only.
 *
 * It behaves like Stripe where it matters here: a request that carries an `Idempotency-Key` is
 * done once, and a repeat with the same key and the same details gets the first answer back,
 * marked `Idempotent-Replayed: true`. A request with no key is done every time. Every charge it
 * makes is counted, so the demo can say how many really happened. No network is involved: it
 * listens on 127.0.0.1 only.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { FakeProvider } from "@retrysafe/tester";

export const FAKE_STRIPE_KEY = "sk_test_demo_fake_key";
const OPERATION = "create-payment-intent";

export interface ChargeEvent {
  /** The Stripe id of the charge, for example `pi_000001`. */
  readonly id: string;
  /** In cents. */
  readonly amount: number;
  /** The Stripe answered with an earlier charge instead of making a new one. */
  readonly replayed: boolean;
  /** Whether the request carried an idempotency key. */
  readonly keyed: boolean;
}

export interface FakeStripe {
  readonly url: string;
  readonly apiKey: string;
  /** How many charges really exist. */
  charges(): number;
  /** Called for every charge request that Stripe answered with a charge, new or replayed. */
  onRequest(listener: (event: ChargeEvent) => void): void;
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

export async function startFakeStripe(): Promise<FakeStripe> {
  const provider = new FakeProvider({
    operations: {
      [OPERATION]: { idempotency: "keyed", errorStyle: "stripe", idPrefix: "pi" },
    },
  });
  const listeners: Array<(event: ChargeEvent) => void> = [];

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = await readBody(req);
    if (req.headers.authorization !== `Bearer ${FAKE_STRIPE_KEY}`) {
      sendJson(res, 401, { error: { type: "invalid_request_error", message: "Invalid API Key." } });
      return;
    }
    const url = new URL(req.url ?? "/", "http://fake");
    if (req.method !== "POST" || url.pathname !== "/v1/payment_intents") {
      sendJson(res, 404, { error: { type: "invalid_request_error", message: "Not found." } });
      return;
    }
    const fields = Object.fromEntries(new URLSearchParams(body));
    const args: Record<string, unknown> = { ...fields };
    if (typeof fields.amount === "string") args.amount = Number(fields.amount);
    const keyHeader = req.headers["idempotency-key"];
    const key = typeof keyHeader === "string" ? keyHeader : null;
    const result = await provider.execute(OPERATION, args, { idempotencyKey: key });
    if (!result.ok) {
      sendJson(res, result.error.status, {
        error: {
          type: result.error.code === "idempotency_error" ? "idempotency_error" : "api_error",
          message: result.error.message,
          code: result.error.code,
        },
      });
      return;
    }
    const { object: _operation, created, ...rest } = result.object;
    const wire = {
      ...rest,
      object: "payment_intent",
      status: "succeeded",
      created: Math.floor(created / 1000),
    };
    const amount = Number(args.amount);
    for (const listener of listeners) {
      listener({ id: result.object.id, amount, replayed: result.replayed, keyed: key !== null });
    }
    sendJson(res, 200, wire, result.replayed ? { "idempotent-replayed": "true" } : {});
  };

  const sockets = new Set<Socket>();
  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => req.socket.destroy());
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${address.port}`,
    apiKey: FAKE_STRIPE_KEY,
    charges: () => provider.count(OPERATION),
    onRequest: (listener) => {
      listeners.push(listener);
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
