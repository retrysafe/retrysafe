/**
 * A local imitation of the parts of the Resend HTTP API the server uses, backed by the tester's
 * FakeProvider: keyed idempotency with a 24-hour key lifetime and Resend's error style.
 * No real network is involved.
 *
 * Faults are queued with `fakeResend.faults.push(...)` and used up by the next `POST /emails`
 * calls, one each. `commit` says whether the email is really sent before the fault strikes.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { FakeProvider } from "@retrysafe/tester";
import { type Listening, listen, readBody, sendJson } from "../../../sdk/test/support/http.js";

export const DAY_MS = 24 * 3_600_000;
export const SEND = "send-email";

export type Fault =
  /** The connection drops with no answer. */
  | { readonly kind: "drop-response"; readonly commit: boolean }
  /** An error status instead of the real answer (a cached 500 looks like this). */
  | { readonly kind: "status"; readonly status: number; readonly commit: boolean }
  /** No answer ever; the client has to time out. */
  | { readonly kind: "hang"; readonly commit: boolean };

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

export interface FakeResendOptions {
  readonly apiKey?: string;
  /** The provider's clock, epoch milliseconds. */
  readonly clock?: () => number;
  /** Mirror every committed email to this JSON-lines file (see the tester's state file). */
  readonly stateFile?: string;
  readonly port?: number;
}

export class FakeResend {
  readonly provider: FakeProvider;
  readonly faults: Fault[] = [];
  readonly requests: RecordedRequest[] = [];
  /** `ok`: the list shows every email. `lag`: the list is empty. `error`: the list fails. */
  listMode: "ok" | "lag" | "error" = "ok";
  /** When true, every error message repeats the API key, as a careless provider might. */
  echoKeyInErrors = false;
  readonly #apiKey: string;
  #listening: Listening | undefined;

  constructor(options: FakeResendOptions = {}) {
    this.#apiKey = options.apiKey ?? "re_test_fake_key";
    this.provider = new FakeProvider({
      operations: {
        [SEND]: {
          idempotency: "keyed",
          errorStyle: "resend",
          idPrefix: "email",
          keyTtlMs: DAY_MS,
        },
      },
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(options.stateFile === undefined ? {} : { stateFile: options.stateFile }),
    });
  }

  static async start(options: FakeResendOptions = {}): Promise<FakeResend> {
    const fake = new FakeResend(options);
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

  /** POST /emails requests only. */
  get sends(): RecordedRequest[] {
    return this.requests.filter((r) => r.method === "POST" && r.path === "/emails");
  }

  get emailCount(): number {
    return this.provider.count(SEND);
  }

  #error(res: ServerResponse, status: number, name: string, message: string): void {
    const said = this.echoKeyInErrors
      ? `${message} (request made with key ${this.#apiKey})`
      : message;
    sendJson(res, status, { statusCode: status, name, message: said });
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
      return this.#error(res, 401, "missing_api_key", "Missing or wrong API key.");
    }
    if (req.method === "POST" && url.pathname === "/emails") return this.#send(req, res, body);
    if (req.method === "GET" && url.pathname === "/emails") return this.#list(res, url);
    const one = /^\/emails\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && one?.[1] !== undefined) {
      const found = this.provider.get(decodeURIComponent(one[1]));
      if (found === undefined) return this.#error(res, 404, "not_found", "Email not found.");
      // Tags are visible on retrieve, not on the list.
      return sendJson(res, 200, {
        ...this.#wire(found),
        ...(found.tags === undefined ? {} : { tags: found.tags }),
      });
    }
    return this.#error(res, 404, "not_found", "No such route.");
  }

  #wire(object: { id: string; created: number; [field: string]: unknown }) {
    const to = object.to;
    return {
      object: "email",
      id: object.id,
      from: object.from,
      to: typeof to === "string" ? [to] : to,
      subject: object.subject,
      created_at: new Date(object.created).toISOString(),
      last_event: "delivered",
    };
  }

  async #send(req: IncomingMessage, res: ServerResponse, body: string): Promise<void> {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(body) as Record<string, unknown>;
    } catch {
      return this.#error(res, 422, "validation_error", "Body is not JSON.");
    }
    if (
      typeof parsed.from !== "string" ||
      parsed.to === undefined ||
      typeof parsed.subject !== "string"
    ) {
      return this.#error(res, 422, "validation_error", "Missing from, to or subject.");
    }
    const keyHeader = req.headers["idempotency-key"];
    const key = typeof keyHeader === "string" ? keyHeader : null;
    const fault = this.faults.shift();
    const run = () => this.provider.execute(SEND, parsed, { idempotencyKey: key });

    if (fault !== undefined) {
      if (fault.commit) await run();
      if (fault.kind === "drop-response") {
        req.socket.destroy();
        return;
      }
      if (fault.kind === "hang") return;
      return this.#error(res, fault.status, "application_error", `Injected ${fault.status}.`);
    }
    const result = await run();
    if (!result.ok) {
      const { status, code, message } = result.error;
      return this.#error(res, status, code, message);
    }
    sendJson(
      res,
      200,
      { id: result.object.id },
      result.replayed ? { "idempotent-replayed": "true" } : {},
    );
  }

  #list(res: ServerResponse, url: URL): void {
    if (this.listMode === "error") {
      this.#error(res, 500, "application_error", "List down.");
      return;
    }
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 20), 100);
    const after = url.searchParams.get("after");
    const newestFirst = this.listMode === "lag" ? [] : [...this.provider.list(SEND)].reverse();
    const start = after === null ? 0 : newestFirst.findIndex((e) => e.id === after) + 1;
    const page = newestFirst.slice(start, start + limit);
    sendJson(res, 200, {
      object: "list",
      has_more: start + limit < newestFirst.length,
      data: page.map((e) => this.#wire(e)),
    });
  }
}

export function startFakeResend(options: FakeResendOptions = {}): Promise<FakeResend> {
  return FakeResend.start(options);
}
