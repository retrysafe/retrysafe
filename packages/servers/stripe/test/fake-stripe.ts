/**
 * A local imitation of the parts of the Stripe HTTP API the server uses, backed by the tester's
 * FakeProvider: keyed idempotency with a 24-hour key lifetime and Stripe's error style
 * (400 idempotency_error for changed parameters, 409 for a request still running, an
 * `Idempotent-Replayed: true` header on a replay). Writes are form-encoded POSTs. No real
 * network is involved.
 *
 * Faults are queued with `fake.faults.push(...)` and used up by the next POST, one each.
 * `commit` says whether the action is really done before the fault strikes. A queued 500 that
 * follows a committed 500 models Stripe replaying a stored 500.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { FakeProvider } from "@retrysafe/tester";
import { type Listening, listen, readBody, sendJson } from "../../../sdk/test/support/http.js";

export const DAY_MS = 24 * 3_600_000;

export type Fault =
  | { readonly kind: "drop-response"; readonly commit: boolean }
  | { readonly kind: "status"; readonly status: number; readonly commit: boolean }
  | { readonly kind: "hang"; readonly commit: boolean };

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

interface Route {
  readonly operation: string;
  readonly object: string;
  readonly idPrefix: string;
  readonly eventType: string;
}

const ROUTES: Readonly<Record<string, Route>> = {
  "/v1/refunds": {
    operation: "create-refund",
    object: "refund",
    idPrefix: "re",
    eventType: "refund.created",
  },
  "/v1/payment_intents": {
    operation: "create-payment-intent",
    object: "payment_intent",
    idPrefix: "pi",
    eventType: "payment_intent.created",
  },
  "/v1/customers": {
    operation: "create-customer",
    object: "customer",
    idPrefix: "cus",
    eventType: "customer.created",
  },
};

export interface FakeStripeOptions {
  readonly apiKey?: string;
  readonly clock?: () => number;
  readonly stateFile?: string;
  readonly port?: number;
}

export class FakeStripe {
  readonly provider: FakeProvider;
  readonly faults: Fault[] = [];
  readonly requests: RecordedRequest[] = [];
  /** `ok`: events appear. `lag`: the events list is empty. `error`: it fails. */
  eventsMode: "ok" | "lag" | "error" = "ok";
  /** When true, every error message repeats the API key, as a careless provider might. */
  echoKeyInErrors = false;
  readonly #apiKey: string;
  #listening: Listening | undefined;

  constructor(options: FakeStripeOptions = {}) {
    this.#apiKey = options.apiKey ?? "sk_test_fake_key";
    const operations = Object.fromEntries(
      Object.values(ROUTES).map((route) => [
        route.operation,
        {
          idempotency: "keyed",
          errorStyle: "stripe",
          idPrefix: route.idPrefix,
          keyTtlMs: DAY_MS,
        } as const,
      ]),
    );
    this.provider = new FakeProvider({
      operations,
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(options.stateFile === undefined ? {} : { stateFile: options.stateFile }),
    });
  }

  static async start(options: FakeStripeOptions = {}): Promise<FakeStripe> {
    const fake = new FakeStripe(options);
    fake.#listening = await listen((req, res) => fake.#handle(req, res), options.port);
    return fake;
  }

  get url(): string {
    if (this.#listening === undefined) throw new Error("not started");
    return this.#listening.url;
  }

  get apiKey(): string {
    return this.#apiKey;
  }

  async close(): Promise<void> {
    await this.#listening?.close();
  }

  posts(path: string): RecordedRequest[] {
    return this.requests.filter((r) => r.method === "POST" && r.path === path);
  }

  get allPosts(): RecordedRequest[] {
    return this.requests.filter((r) => r.method === "POST");
  }

  count(operation: string): number {
    return this.provider.count(operation);
  }

  #error(res: ServerResponse, status: number, type: string, message: string, code?: string): void {
    const said = this.echoKeyInErrors
      ? `${message} (request made with key ${this.#apiKey})`
      : message;
    sendJson(res, status, {
      error: { type, message: said, ...(code === undefined ? {} : { code }) },
    });
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://fake");
    const body = await readBody(req);
    this.requests.push({
      method: req.method ?? "",
      path: url.pathname,
      headers: req.headers,
      body,
    });
    if (req.headers.authorization !== `Bearer ${this.#apiKey}`) {
      return this.#error(res, 401, "invalid_request_error", "Invalid API Key provided.");
    }
    const route = ROUTES[url.pathname];
    if (req.method === "POST" && route !== undefined) return this.#create(req, res, body, route);
    if (req.method === "GET" && url.pathname === "/v1/events") return this.#events(res, url);
    const refund = /^\/v1\/refunds\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && refund?.[1] !== undefined) {
      const found = this.provider.get(decodeURIComponent(refund[1]));
      if (found === undefined) {
        return this.#error(
          res,
          404,
          "invalid_request_error",
          "No such refund.",
          "resource_missing",
        );
      }
      return sendJson(res, 200, this.#wire(found, "refund"));
    }
    return this.#error(res, 404, "invalid_request_error", "Unrecognized request URL.");
  }

  #wire(
    object: { id: string; created: number; [field: string]: unknown },
    kind: string,
  ): Record<string, unknown> {
    const { object: _operation, created, ...rest } = object;
    const wired: Record<string, unknown> = {
      ...rest,
      object: kind,
      created: Math.floor(created / 1000),
    };
    if (typeof wired.amount === "string") wired.amount = Number(wired.amount);
    return wired;
  }

  async #create(
    req: IncomingMessage,
    res: ServerResponse,
    body: string,
    route: Route,
  ): Promise<void> {
    const args: Record<string, unknown> = Object.fromEntries(new URLSearchParams(body));
    const keyHeader = req.headers["idempotency-key"];
    const key = typeof keyHeader === "string" ? keyHeader : null;
    const fault = this.faults.shift();
    const run = () => this.provider.execute(route.operation, args, { idempotencyKey: key });

    if (fault !== undefined) {
      if (fault.commit) await run();
      if (fault.kind === "drop-response") {
        req.socket.destroy();
        return;
      }
      if (fault.kind === "hang") return;
      return this.#error(
        res,
        fault.status,
        fault.status >= 500 ? "api_error" : "invalid_request_error",
        `Injected ${fault.status}.`,
      );
    }
    const result = await run();
    if (!result.ok) {
      const { status, code, message } = result.error;
      if (code === "idempotency_error")
        return this.#error(res, status, "idempotency_error", message);
      return this.#error(res, status, "invalid_request_error", message, code);
    }
    res.writeHead(200, {
      "content-type": "application/json",
      ...(result.replayed ? { "idempotent-replayed": "true" } : {}),
    });
    res.end(JSON.stringify(this.#wire(result.object, route.object)));
  }

  #events(res: ServerResponse, url: URL): void {
    if (this.eventsMode === "error") {
      this.#error(res, 500, "api_error", "Events are down.");
      return;
    }
    const type = url.searchParams.get("type");
    const gte = Number(url.searchParams.get("created[gte]") ?? 0);
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 10), 100);
    const startingAfter = url.searchParams.get("starting_after");
    const all =
      this.eventsMode === "lag"
        ? []
        : this.provider
            .effects()
            .map((effect) => {
              const route = Object.values(ROUTES).find((r) => r.operation === effect.operation);
              return route === undefined ? undefined : { effect, route };
            })
            .filter((entry) => entry !== undefined)
            .filter(({ route }) => type === null || route.eventType === type)
            .filter(({ effect }) => Math.floor(effect.committedAtMs / 1000) >= gte)
            .reverse();
    const start =
      startingAfter === null ? 0 : all.findIndex((e) => `evt_${e.effect.id}` === startingAfter) + 1;
    const page = all.slice(start, start + limit);
    sendJson(res, 200, {
      object: "list",
      has_more: start + limit < all.length,
      data: page.map(({ effect, route }) => ({
        id: `evt_${effect.id}`,
        object: "event",
        type: route.eventType,
        created: Math.floor(effect.committedAtMs / 1000),
        request: { id: `req_${effect.id}`, idempotency_key: effect.idempotencyKey },
        data: { object: this.#wire(effect.object, route.object) },
      })),
    });
  }
}

export function startFakeStripe(options: FakeStripeOptions = {}): Promise<FakeStripe> {
  return FakeStripe.start(options);
}
