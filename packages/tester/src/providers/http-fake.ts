/**
 * A recording fake of a provider's web API, for testing third-party servers.
 *
 * The server under test is pointed at this fake instead of the real provider. Every request
 * that would change something at the provider (POST, PUT, PATCH, DELETE, and GraphQL
 * mutations) is recorded as one effect. A request the provider would answer from its record of
 * an earlier identical request is recorded as a replay, not an effect.
 *
 * It only imitates what a provider's public documentation says it does. Where a provider's
 * behaviour is not documented, the profile is `generic`: every mutation is a new effect, and any
 * key the server sends is recorded but ignored.
 *
 * The recorder keeps no request bodies on disk. The state file holds the method, path, id,
 * key and time of each effect (and, for a GraphQL mutation, its root field names), nothing else.
 */
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { findRepeatKey } from "../key-names.ts";
import { bodyFactsOf, bodyOf, bodyShapeOf } from "../repeat-shape.ts";
import type {
  EffectObserver,
  ObservedEffect,
  ProviderAdapter,
  ProviderBinding,
} from "../target.ts";
import { addressOf, textCarries } from "../traffic.ts";

/** Where the fake keeps its own endpoints. Servers under test never use this prefix. */
export const HTTP_FAKE_CONTROL_PREFIX = "/__retrysafe";

export interface FakeRequest {
  readonly method: string;
  /** Path without the query string. */
  readonly path: string;
  readonly query: URLSearchParams;
  /** Header names are lower case. */
  readonly headers: Readonly<Record<string, string>>;
  readonly rawBody: string;
  /** The body parsed as JSON, if it is JSON. */
  readonly json: unknown;
  /** The body parsed as a form, if it is a form. */
  readonly form: URLSearchParams | undefined;
}

export interface FakeReply {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface IdempotencyRules {
  /** Header that carries the key, lower case. */
  readonly header: string;
  readonly methods: readonly string[];
  /** Only these paths take a key. Default: every path. */
  readonly paths?: RegExp;
  /** Answer for the same key with different parameters. */
  readonly mismatch: FakeReply;
  /** Answer for the same key while the first request is still running. */
  readonly concurrent: FakeReply;
  /** Header added to a replayed answer. */
  readonly replayHeader?: readonly [string, string];
  /**
   * Where a key is remembered. "account" (the default): one key, one request, anywhere. "path":
   * the same key may be used once on each method and path, as a provider that scopes keys per
   * endpoint allows (Resend's own MCP server sends one key to create a draft and to send it).
   */
  readonly scope?: "account" | "path";
}

export interface RespondContext {
  readonly mutation: boolean;
  /** The id of the effect just committed, for a mutation. */
  readonly id: string;
  readonly nowMs: number;
  /** Memory that belongs to this fake, for a provider that keeps objects (for example Kubernetes). */
  readonly store: Map<string, unknown>;
}

/** A provider that can refuse a mutation (name already taken, object missing). */
export interface ExecuteResult {
  readonly reply: FakeReply;
  /** False when the provider changed nothing, so the request is not an effect. */
  readonly effect: boolean;
}

export interface HttpFakeProfile {
  readonly name: string;
  /** Prefix for generated ids. */
  readonly idPrefix: string;
  /** Provider-native idempotency, where the provider documents it. Absent: none. */
  readonly idempotency?: IdempotencyRules;
  /** How long the fake takes to commit, so two overlapping requests really overlap. */
  readonly commitDelayMs?: number;
  /** POST paths that only read (search, query, token exchange). Added to the defaults. */
  readonly readPaths?: readonly RegExp[];
  /** Decide whether a request changes something; `undefined` falls back to the default rule. */
  readonly isMutation?: (request: FakeRequest) => boolean | undefined;
  /** The key to record for a request, when it is not one of the usual headers. */
  readonly recordedKey?: (request: FakeRequest) => string | null;
  /** What each root field of a GraphQL answer looks like. Default: no errors, empty lists. */
  readonly graphqlShape?: (field: string, id: string) => Record<string, unknown>;
  /** Headers added to every answer (for example the scopes a token has). */
  readonly extraHeaders?: Readonly<Record<string, string>>;
  /** Decide the outcome of a mutation, including refusing it. Runs before the effect is recorded. */
  readonly execute?: (request: FakeRequest, context: RespondContext) => ExecuteResult | undefined;
  /** The answer to a mutation or read, when the generic shape is not enough. */
  readonly respond?: (request: FakeRequest, context: RespondContext) => FakeReply | undefined;
}

/** One mutation the fake committed. */
export interface HttpFakeEffect {
  readonly id: string;
  readonly method: string;
  readonly path: string;
  readonly idempotencyKey: string | null;
  readonly committedAtMs: number;
  /** The address the request was sent to (its Host header, no port), when the sender said. */
  readonly host?: string | null;
  /** The name of the profile that answered it (`generic` when the provider has none of its own). */
  readonly profile?: string;
  /** Whether the profile has repeat protection (absent for the generic profile: not known). */
  readonly keyHonoured?: boolean;
  /** For a GraphQL mutation: its root fields, comma separated, so that two mutations are told apart. */
  readonly fields?: string;
}

/** One request answered from the record of an earlier one. */
export interface HttpFakeReplay {
  readonly of: string;
  readonly method: string;
  readonly path: string;
  readonly idempotencyKey: string | null;
  readonly atMs: number;
}

export interface HttpFakeOptions {
  readonly profile?: HttpFakeProfile;
  /** Append-only JSON-lines file with one line per effect and per replay. */
  readonly stateFile?: string;
  /** Called once for each request, for diagnosis. Never given a body. */
  readonly onRequest?: (line: string) => void;
  readonly clock?: () => number;
  /**
   * An answer for a read (never a mutation) that the profile has not answered itself. It runs after
   * the profile's own `respond` and before the default list or GraphQL shape, so a profile's own
   * answer always wins. Returning `undefined` leaves the default in place.
   */
  readonly readFallback?: (request: FakeRequest) => FakeReply | undefined;
  /**
   * Keep each write's path, query and body (cut to 32 KiB) in memory, for `textOf`. Never written
   * to the state file and never answered on the control path: only the process that runs the fake
   * can read it, to check whether a write carried a call's content.
   */
  readonly keepRequestText?: boolean;
}

/** The most characters of one write kept for `textOf`. */
const MAX_KEPT_TEXT = 32 * 1024;

/** POST endpoints that read: search, query, token exchange. */
const DEFAULT_READ_PATHS: readonly RegExp[] = [
  /(^|\/)(search|query|oauth2?\/token|token|introspect|validate|verify)\/?$/i,
  /\/(selfsubjectaccessreviews|selfsubjectrulesreviews|tokenreviews)\b/i,
];

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A GraphQL document with its strings and comments blanked out, for reading its structure. */
function strippedGraphql(document: string): string {
  return document
    .replace(/"""[\s\S]*?"""/g, '""')
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/#[^\n]*/g, "");
}

/** One operation of a GraphQL document: its type, its name if it has one, and its text. */
export interface GraphqlOperation {
  readonly type: "query" | "mutation" | "subscription";
  readonly name: string | undefined;
  readonly text: string;
}

/**
 * The operations of a GraphQL document, in order (fragments are skipped). An anonymous `{ ... }`
 * is a query. Returns an empty list when the document cannot be read this way.
 */
export function graphqlOperations(document: string): GraphqlOperation[] {
  const text = strippedGraphql(document);
  const ops: GraphqlOperation[] = [];
  /** The index just past the block that opens at `open` (a "{"), or -1. */
  const blockEnd = (open: number): number => {
    let depth = 0;
    for (let j = open; j < text.length; j += 1) {
      if (text[j] === "{") depth += 1;
      else if (text[j] === "}") {
        depth -= 1;
        if (depth === 0) return j + 1;
      }
    }
    return -1;
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === "{") {
      const end = blockEnd(i);
      if (end === -1) return [];
      ops.push({ type: "query", name: undefined, text: text.slice(i, end) });
      i = end;
      continue;
    }
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i))?.[0];
    if (word === undefined) {
      i += 1;
      continue;
    }
    const open = text.indexOf("{", i + word.length);
    if (open === -1) return ops;
    const end = blockEnd(open);
    if (end === -1) return [];
    if (word === "query" || word === "mutation" || word === "subscription") {
      const name = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(text.slice(i + word.length, open))?.[1];
      ops.push({ type: word, name, text: text.slice(i, end) });
    }
    // Anything else at the top level (a fragment) is skipped, block and all.
    i = end;
  }
  return ops;
}

/**
 * The operations of a document a request runs: the one `operationName` names when there is one,
 * else every operation (a document of one operation runs that one).
 */
function selectedOperations(document: string, operationName?: string): GraphqlOperation[] {
  const ops = graphqlOperations(document);
  if (operationName !== undefined) {
    const named = ops.filter((o) => o.name === operationName);
    if (named.length > 0) return named;
  }
  return ops;
}

/**
 * True when a GraphQL document runs a mutation: the operation `operationName` names, or, with no
 * name (or a name the document does not hold), any operation in it. A document that cannot be read
 * is a mutation when it starts with one or holds one after a block.
 */
export function isGraphqlMutation(query: string, operationName?: string): boolean {
  const ops = selectedOperations(query, operationName);
  if (ops.length > 0) return ops.some((o) => o.type === "mutation");
  const stripped = strippedGraphql(query).trim();
  return /^mutation\b/.test(stripped) || /\}\s*mutation\b/.test(stripped);
}

/** One GraphQL request: its document and the operation it names. */
interface GraphqlRequest {
  readonly query: string;
  readonly operationName: string | undefined;
}

/**
 * The GraphQL requests in a request body, if the request is a GraphQL call and not, say, a SQL
 * call: one object with a `query`, or a batch (an array of them).
 */
function graphqlRequests(request: FakeRequest): GraphqlRequest[] | undefined {
  const items = Array.isArray(request.json) ? request.json : [request.json];
  if (items.length === 0) return undefined;
  const out: GraphqlRequest[] = [];
  for (const item of items) {
    if (!isRecord(item) || typeof item.query !== "string") return undefined;
    out.push({
      query: item.query,
      operationName: typeof item.operationName === "string" ? item.operationName : undefined,
    });
  }
  if (/graphql/i.test(request.path)) return out;
  const looks = (q: string) => /^\s*(query|mutation|subscription|fragment)\b|^\s*\{/.test(q);
  return out.every((r) => looks(r.query)) ? out : undefined;
}

/** True when one of a request's GraphQL requests runs a mutation. */
function graphqlMutates(requests: readonly GraphqlRequest[]): boolean {
  return requests.some((r) => isGraphqlMutation(r.query, r.operationName));
}

/**
 * The root fields a GraphQL request runs: those of its mutations when it runs any, else of every
 * operation it runs.
 */
function graphqlFieldsOf(requests: readonly GraphqlRequest[]): string[] {
  const fields: string[] = [];
  const mutates = graphqlMutates(requests);
  for (const r of requests) {
    const ops = selectedOperations(r.query, r.operationName);
    if (ops.length === 0) {
      fields.push(...graphqlRootFields(r.query));
      continue;
    }
    for (const op of ops) {
      if (mutates && op.type !== "mutation") continue;
      fields.push(...graphqlRootFields(op.text));
    }
  }
  return fields;
}

/** The names of the fields at the top level of a GraphQL operation. */
export function graphqlRootFields(document: string): string[] {
  const text = document
    .replace(/"""[\s\S]*?"""/g, "")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/#[^\n]*/g, "");
  const fields: string[] = [];
  let depth = 0;
  let paren = 0;
  let word = "";
  let started = false;
  const flush = () => {
    if (word !== "" && started && depth === 1 && paren === 0 && word !== "on") fields.push(word);
    word = "";
  };
  for (const ch of text) {
    if (/[A-Za-z0-9_]/.test(ch)) {
      word += ch;
      continue;
    }
    if (ch === ":" && depth === 1 && paren === 0) {
      word = "";
      continue;
    }
    flush();
    if (ch === "(") paren += 1;
    else if (ch === ")") paren -= 1;
    else if (ch === "{" && paren === 0) {
      depth += 1;
      started = true;
    } else if (ch === "}" && paren === 0) {
      depth -= 1;
      if (depth === 0 && started) break;
    }
  }
  return fields;
}

/** Whether the request would change something at the provider. */
export function isMutation(request: FakeRequest, profile: HttpFakeProfile): boolean {
  const override = profile.isMutation?.(request);
  if (override !== undefined) return override;
  if (!MUTATING_METHODS.has(request.method)) return false;
  const graphql = graphqlRequests(request);
  if (graphql !== undefined) return graphqlMutates(graphql);
  if (request.method === "POST") {
    const readPaths = [...DEFAULT_READ_PATHS, ...(profile.readPaths ?? [])];
    if (readPaths.some((p) => p.test(request.path))) return false;
  }
  return true;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * A digest of a write's kept text: its address (path and query) and its body, a JSON body compared
 * as parsed (key order does not matter). Two writes with the same digest sent the same request.
 */
function requestDigestOf(text: string): string {
  const address = addressOf(text);
  const body = bodyOf(text);
  let canonicalBody = body;
  try {
    canonicalBody = canonical(JSON.parse(body));
  } catch {
    // not JSON: compared byte for byte
  }
  return createHash("sha256").update(`${address}\n${canonicalBody}`).digest("hex");
}

function fingerprint(request: FakeRequest): string {
  const body = request.json !== undefined ? canonical(request.json) : request.rawBody;
  return createHash("sha256").update(`${request.method} ${request.path}\n${body}`).digest("hex");
}

function recordedKeyOf(request: FakeRequest, profile: HttpFakeProfile): string | null {
  const custom = profile.recordedKey?.(request);
  if (custom !== undefined && custom !== null) return custom;
  // The key is recorded for every profile, from any header or body field in the shared list
  // (key-names.ts); the profile's own header is looked at first.
  const rule = profile.idempotency?.header;
  return findRepeatKey(
    request.headers,
    request.json,
    request.form,
    rule === undefined ? [] : [rule],
  );
}

/** A plausible answer for a read: a list for collection paths, an object for a single item. */
function readBody(request: FakeRequest, profile: HttpFakeProfile): unknown {
  const last =
    request.path
      .split("/")
      .filter((s) => s !== "")
      .pop() ?? "";
  const looksLikeId = /\d/.test(last) || last.length >= 20 || /^[a-z]{2,6}_/i.test(last);
  if (looksLikeId) {
    return { id: last, object: profile.name, livemode: false, status: "ok" };
  }
  return {
    object: "list",
    data: [],
    items: [],
    results: [],
    records: [],
    total: 0,
    total_count: 0,
    has_more: false,
  };
}

interface Remembered {
  readonly fingerprint: string;
  state: "running" | "done";
  reply: FakeReply | undefined;
  readonly effectId: string;
}

async function readBodyText(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > 8_000_000) break;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseRequest(req: IncomingMessage, rawBody: string): FakeRequest {
  const url = new URL(req.url ?? "/", "http://fake.invalid");
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers[name.toLowerCase()] = value;
    else if (Array.isArray(value)) headers[name.toLowerCase()] = value.join(", ");
  }
  const type = headers["content-type"] ?? "";
  let json: unknown;
  let form: URLSearchParams | undefined;
  if (rawBody !== "") {
    if (/json/i.test(type) || /^\s*[{[]/.test(rawBody)) {
      try {
        json = JSON.parse(rawBody);
      } catch {
        json = undefined;
      }
    }
    if (json === undefined && /x-www-form-urlencoded/i.test(type)) {
      form = new URLSearchParams(rawBody);
    }
  }
  return {
    method: (req.method ?? "GET").toUpperCase(),
    path: url.pathname,
    query: url.searchParams,
    headers,
    rawBody,
    json,
    form,
  };
}

function send(res: ServerResponse, reply: FakeReply): void {
  const text =
    typeof reply.body === "string"
      ? reply.body
      : reply.body === undefined
        ? ""
        : JSON.stringify(reply.body);
  res.writeHead(reply.status, { "content-type": "application/json", ...(reply.headers ?? {}) });
  res.end(text);
}

/**
 * A copy of `profile` with extra rules about which POST paths change something. A path in
 * `mutationPaths` always counts as a mutation (for example a SQL endpoint ending in `/query`);
 * a path in `readPaths` is a POST that only reads.
 */
export function withPathRules(
  profile: HttpFakeProfile,
  rules: { mutationPaths?: readonly RegExp[]; readPaths?: readonly RegExp[] },
): HttpFakeProfile {
  const mutationPaths = rules.mutationPaths ?? [];
  return {
    ...profile,
    readPaths: [...(profile.readPaths ?? []), ...(rules.readPaths ?? [])],
    isMutation: (request) => {
      if (MUTATING_METHODS.has(request.method) && mutationPaths.some((p) => p.test(request.path))) {
        return true;
      }
      return profile.isMutation?.(request);
    },
  };
}

export const GENERIC_PROFILE: HttpFakeProfile = {
  name: "generic",
  idPrefix: "obj",
};

/** Stripe: `Idempotency-Key` on every POST; 400 on mismatch; 409 if running. */
export const STRIPE_PROFILE: HttpFakeProfile = {
  name: "stripe",
  idPrefix: "re",
  commitDelayMs: 40,
  idempotency: {
    header: "idempotency-key",
    methods: ["POST"],
    mismatch: {
      status: 400,
      body: {
        error: {
          type: "idempotency_error",
          message:
            "Keys for idempotent requests can only be used with the same parameters they were first used with.",
        },
      },
    },
    concurrent: {
      status: 409,
      body: {
        error: {
          type: "invalid_request_error",
          code: "lock_timeout",
          message: "A request with the same idempotency key is already being processed.",
        },
      },
    },
    replayHeader: ["idempotent-replayed", "true"],
  },
};

/**
 * Resend: the `Idempotency-Key` header on the endpoints Resend documents it for
 * (https://resend.com/docs/dashboard/emails/idempotency-keys and each endpoint's reference page):
 * `POST /emails`, `POST /emails/batch`, and the inbox endpoints that create a draft, send a draft,
 * and reply to or forward a thread email. 409 errors; a replay carries `idempotent-replayed: true`.
 * Keys are remembered per endpoint: Resend's own server sends one key to create a draft and then
 * to send it, which only works if the two are kept apart.
 */
const RESEND_IDEMPOTENT_PATHS =
  /^\/(emails(\/batch)?|inboxes\/[^/]+\/(drafts(\/[^/]+\/send)?|threads\/[^/]+\/emails\/[^/]+\/(reply|forward)))\/?$/;

export const RESEND_PROFILE: HttpFakeProfile = {
  name: "resend",
  idPrefix: "em",
  commitDelayMs: 40,
  idempotency: {
    header: "idempotency-key",
    methods: ["POST"],
    paths: RESEND_IDEMPOTENT_PATHS,
    scope: "path",
    replayHeader: ["idempotent-replayed", "true"],
    mismatch: {
      status: 409,
      body: {
        name: "invalid_idempotent_request",
        statusCode: 409,
        message:
          "This idempotency key has already been used on a request with a different payload.",
      },
    },
    concurrent: {
      status: 409,
      body: {
        name: "concurrent_idempotent_requests",
        statusCode: 409,
        message: "Another request with the same idempotency key is being processed.",
      },
    },
  },
};

/**
 * Shopify's Admin GraphQL API. Its documentation describes an optional `@idempotent`
 * directive; the servers under test do not send it, so this fake does not act on it. It only
 * answers with the shapes the servers expect after a mutation.
 */
export const SHOPIFY_PROFILE: HttpFakeProfile = {
  name: "shopify",
  idPrefix: "obj",
  graphqlShape: (field, id) => {
    const n = id.replace(/\D/g, "") || "1";
    const gid = (kind: string) => `gid://shopify/${kind}/${n}`;
    const orderShape = () => ({
      id: gid("Order"),
      name: "#1001",
      fulfillmentOrders: {
        nodes: [
          {
            id: gid("FulfillmentOrder"),
            status: "OPEN",
            lineItems: {
              nodes: [{ id: gid("FulfillmentOrderLineItem"), remainingQuantity: 1 }],
              pageInfo: { hasNextPage: false },
            },
          },
        ],
      },
    });
    if (field === "order") return orderShape();
    if (field === "shop") {
      return {
        id: gid("Shop"),
        name: "retrysafe-test",
        myshopifyDomain: "retrysafe-test.myshopify.com",
        email: "shop@example.com",
        currencyCode: "USD",
        ianaTimezone: "UTC",
      };
    }
    if (field === "currentAppInstallation") {
      const handles = [
        "read_products",
        "write_products",
        "read_orders",
        "write_orders",
        "read_discounts",
        "write_discounts",
        "read_customers",
        "write_customers",
        "read_inventory",
        "write_inventory",
        "read_fulfillments",
        "write_fulfillments",
        "read_merchant_managed_fulfillment_orders",
        "write_merchant_managed_fulfillment_orders",
        "read_content",
        "write_content",
      ];
      return {
        id: gid("AppInstallation"),
        accessScopes: handles.map((handle) => ({ handle })),
      };
    }
    return {
      userErrors: [],
      product: { id: gid("Product"), title: "retrysafe", handle: "retrysafe", status: "DRAFT" },
      collection: { id: gid("Collection"), title: "retrysafe", handle: "retrysafe" },
      codeDiscountNode: { id: gid("DiscountCodeNode") },
      fulfillment: { id: gid("Fulfillment"), status: "SUCCESS" },
      order: orderShape(),
      job: { id: gid("Job"), done: true },
      nodes: [],
      edges: [],
      pageInfo: { hasNextPage: false },
    };
  },
};

export const HTTP_FAKE_PROFILES: Readonly<Record<string, HttpFakeProfile>> = {
  generic: GENERIC_PROFILE,
  stripe: STRIPE_PROFILE,
  resend: RESEND_PROFILE,
  shopify: SHOPIFY_PROFILE,
};

export class HttpFakeProvider {
  readonly profile: HttpFakeProfile;
  readonly #stateFile: string | undefined;
  readonly #onRequest: ((line: string) => void) | undefined;
  readonly #clock: () => number;
  readonly #readFallback: ((request: FakeRequest) => FakeReply | undefined) | undefined;
  readonly #keepText: boolean;
  readonly #texts = new Map<string, string>();
  readonly #effects: HttpFakeEffect[] = [];
  readonly #replays: HttpFakeReplay[] = [];
  readonly #remembered = new Map<string, Remembered>();
  readonly #store = new Map<string, unknown>();
  #servers: Server[] = [];
  #counter = 0;

  constructor(options: HttpFakeOptions = {}) {
    this.profile = options.profile ?? GENERIC_PROFILE;
    this.#stateFile = options.stateFile;
    this.#onRequest = options.onRequest;
    this.#clock = options.clock ?? Date.now;
    this.#readFallback = options.readFallback;
    this.#keepText = options.keepRequestText === true;
  }

  effects(): readonly HttpFakeEffect[] {
    return [...this.#effects];
  }

  /** The path, query and body of the write `id`, when `keepRequestText` is on. */
  textOf(id: string): string | undefined {
    return this.#texts.get(id);
  }

  replays(): readonly HttpFakeReplay[] {
    return [...this.#replays];
  }

  /**
   * Forget the objects a stateful provider (Kubernetes) is holding, so each scenario starts from
   * an empty provider. Recorded effects and remembered idempotency keys are kept.
   */
  resetStore(): void {
    this.#store.clear();
  }

  /** Listen on a port (0 picks one). Resolves with the base URL. */
  async listen(port = 0, host = "127.0.0.1"): Promise<string> {
    const server = createServer((req, res) => this.#serve(req, res));
    return this.#start(server, port, host, "http");
  }

  /**
   * Also listen for HTTPS, with one certificate (which may name several hosts). Used by the report
   * runs to stand in for providers whose address is written into a server's code: the certificate
   * is signed by a test authority made for that run and trusted only inside the server's container.
   */
  async listenTls(
    port: number,
    host: string,
    credentials: { readonly cert: string; readonly key: string },
  ): Promise<string> {
    const server = createTlsServer(credentials, (req, res) => this.#serve(req, res));
    return this.#start(server, port, host, "https");
  }

  #serve(req: IncomingMessage, res: ServerResponse): void {
    void this.#handle(req, res).catch((error: unknown) => {
      this.#onRequest?.(`ERROR ${String(error)}`);
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: String(error) } }));
    });
  }

  async #start(server: Server, port: number, host: string, scheme: string): Promise<string> {
    this.#servers.push(server);
    await new Promise<void>((ok, fail) => {
      server.once("error", fail);
      server.listen(port, host, () => ok());
    });
    const address = server.address() as AddressInfo;
    return `${scheme}://${address.address === "::" || address.address === "0.0.0.0" ? "127.0.0.1" : address.address}:${address.port}`;
  }

  async close(): Promise<void> {
    const servers = this.#servers;
    this.#servers = [];
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  }

  #write(line: unknown): void {
    if (this.#stateFile === undefined) return;
    appendFileSync(this.#stateFile, `${JSON.stringify(line)}\n`);
  }

  #newId(): string {
    this.#counter += 1;
    return `${this.profile.idPrefix}_${String(this.#counter).padStart(6, "0")}`;
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawBody = await readBodyText(req);
    const request = parseRequest(req, rawBody);
    if (request.path.startsWith(HTTP_FAKE_CONTROL_PREFIX)) {
      if (request.path === `${HTTP_FAKE_CONTROL_PREFIX}/reset`) this.resetStore();
      send(res, {
        status: 200,
        body:
          request.path === `${HTTP_FAKE_CONTROL_PREFIX}/effects`
            ? { effects: this.#effects, replays: this.#replays }
            : { ok: true, profile: this.profile.name },
      });
      return;
    }
    const mutation = isMutation(request, this.profile);
    const gql = graphqlRequests(request);
    const fields = gql === undefined ? "" : ` [${graphqlFieldsOf(gql).join(",")}]`;
    this.#onRequest?.(
      `${request.method} ${request.path}${fields} ${mutation ? "MUTATION" : "read"}`,
    );
    const reply = mutation ? await this.#mutate(request) : this.#read(request);
    send(res, {
      ...reply,
      headers: { ...(this.profile.extraHeaders ?? {}), ...(reply.headers ?? {}) },
    });
  }

  #read(request: FakeRequest): FakeReply {
    const custom = this.profile.respond?.(request, {
      mutation: false,
      id: "",
      nowMs: this.#clock(),
      store: this.#store,
    });
    if (custom !== undefined) return custom;
    const fallback = this.#readFallback?.(request);
    if (fallback !== undefined) return fallback;
    const graphql = this.#graphqlReply(request, "gid://fake/Object/0");
    return graphql ?? { status: 200, body: readBody(request, this.profile) };
  }

  async #mutate(request: FakeRequest): Promise<FakeReply> {
    const rules = this.profile.idempotency;
    const key = recordedKeyOf(request, this.profile);
    const headerValue = rules === undefined ? undefined : request.headers[rules.header];
    const keyed =
      rules !== undefined &&
      headerValue !== undefined &&
      headerValue !== "" &&
      rules.methods.includes(request.method) &&
      (rules.paths === undefined || rules.paths.test(request.path));

    if (keyed && rules !== undefined && headerValue !== undefined) {
      const memoryKey =
        rules.scope === "path" ? `${request.method} ${request.path}\n${headerValue}` : headerValue;
      const seen = this.#remembered.get(memoryKey);
      if (seen !== undefined) {
        if (seen.fingerprint !== fingerprint(request)) return rules.mismatch;
        if (seen.state === "running" || seen.reply === undefined) return rules.concurrent;
        const replay: HttpFakeReplay = {
          of: seen.effectId,
          method: request.method,
          path: request.path,
          idempotencyKey: key,
          atMs: this.#clock(),
        };
        this.#replays.push(replay);
        this.#write({ type: "replay", replay });
        const headers: Record<string, string> = { ...(seen.reply.headers ?? {}) };
        if (rules.replayHeader !== undefined)
          headers[rules.replayHeader[0]] = rules.replayHeader[1];
        return { ...seen.reply, headers };
      }
      const entry: Remembered = {
        fingerprint: fingerprint(request),
        state: "running",
        reply: undefined,
        effectId: this.#newId(),
      };
      this.#remembered.set(memoryKey, entry);
      const reply = await this.#commit(request, key, entry.effectId);
      entry.reply = reply;
      entry.state = "done";
      return reply;
    }
    return this.#commit(request, key, this.#newId());
  }

  #graphqlReply(request: FakeRequest, id: string): FakeReply | undefined {
    const requests = graphqlRequests(request);
    if (requests === undefined) return undefined;
    const shape =
      this.profile.graphqlShape ??
      ((_field: string, objectId: string) => ({
        id: objectId,
        userErrors: [],
        nodes: [],
        edges: [],
        pageInfo: { hasNextPage: false },
      }));
    const replies = requests.map((r) => {
      const ops = selectedOperations(r.query, r.operationName);
      const fields =
        ops.length === 0
          ? graphqlRootFields(r.query)
          : ops.flatMap((o) => graphqlRootFields(o.text));
      const data: Record<string, unknown> = {};
      for (const field of fields) data[field] = shape(field, id);
      return { data };
    });
    // A batch is answered with one result per request, in order.
    return { status: 200, body: Array.isArray(request.json) ? replies : replies[0] };
  }

  async #commit(request: FakeRequest, key: string | null, id: string): Promise<FakeReply> {
    const delay = this.profile.commitDelayMs ?? 0;
    if (delay > 0) await new Promise<void>((ok) => setTimeout(ok, delay));
    const nowMs = this.#clock();
    const context: RespondContext = { mutation: true, id, nowMs, store: this.#store };
    const decided = this.profile.execute?.(request, context);
    if (decided !== undefined && !decided.effect) return decided.reply;
    const gql = graphqlRequests(request);
    const fields = gql === undefined ? "" : graphqlFieldsOf(gql).join(",").slice(0, 200);
    const effect: HttpFakeEffect = {
      id,
      method: request.method,
      path: request.path,
      idempotencyKey: key,
      committedAtMs: nowMs,
      host: hostOf(request),
      profile: this.profile.name,
      ...(this.profile.name === "generic"
        ? {}
        : { keyHonoured: this.profile.idempotency !== undefined }),
      ...(fields === "" ? {} : { fields }),
    };
    if (this.#keepText) {
      const query = request.query.toString();
      this.#texts.set(
        id,
        `${request.path}${query === "" ? "" : `?${query}`}\n${request.rawBody}`.slice(
          0,
          MAX_KEPT_TEXT,
        ),
      );
    }
    this.#effects.push(effect);
    this.#write({ type: "effect", effect });
    if (decided !== undefined) return decided.reply;
    const custom = this.profile.respond?.(request, context);
    if (custom !== undefined) return custom;
    const graphql = this.#graphqlReply(request, id);
    if (graphql !== undefined) return graphql;
    const echoed = isRecord(request.json) ? request.json : {};
    return {
      status: request.method === "POST" ? 201 : 200,
      body: {
        ...echoed,
        id,
        object: this.profile.name,
        created: Math.floor(nowMs / 1000),
        livemode: false,
      },
    };
  }
}

/** Reads the state file the fake writes. */
export function parseHttpFakeState(text: string): {
  effects: HttpFakeEffect[];
  replays: HttpFakeReplay[];
} {
  const effects: HttpFakeEffect[] = [];
  const replays: HttpFakeReplay[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    if (parsed.type === "effect" && isRecord(parsed.effect)) {
      effects.push(parsed.effect as unknown as HttpFakeEffect);
    } else if (parsed.type === "replay" && isRecord(parsed.replay)) {
      replays.push(parsed.replay as unknown as HttpFakeReplay);
    }
  }
  return { effects, replays };
}

/**
 * Tells the harness what the fake did. The fake cannot know which tool made a request, so
 * effects are attributed by order: the harness tests one tool at a time, and the first time
 * it asks about a tool is the moment that tool's run starts. Everything recorded after that
 * point, and before the next tool's first question, belongs to that tool.
 */
export class HttpFakeObserver implements EffectObserver {
  readonly #read: () => readonly HttpFakeEffect[];
  readonly #include: (effect: HttpFakeEffect) => boolean;
  readonly #counted: (effect: HttpFakeEffect) => boolean;
  readonly #unmodelled: (effect: HttpFakeEffect) => boolean;
  readonly #textOf: ((effect: HttpFakeEffect) => string | undefined) | undefined;
  readonly #listed: ((effect: HttpFakeEffect) => boolean) | undefined;
  readonly #starts = new Map<string, number>();

  /**
   * `include` drops effects that are not the tool's own (for example a login call). `counted`
   * splits the rest: an effect it refuses is not counted toward a verdict, and is reported by
   * `outside()` instead (a request to an address the server was not set up to use, such as an
   * error-reporting service). `unmodelled` marks an effect at a provider whose own handling of a
   * repeat key the fake does not model (the generic profile): the runner reads a repeat there
   * with the same key both times as Unclear, not as a second effect. Default: none is unmodelled.
   * `options.textOf` gives a write's kept text (path, query and body), so that each observed write
   * can say whether it carried a call's content (`carries`) without the text leaving here.
   */
  constructor(
    read: () => readonly HttpFakeEffect[],
    include: (effect: HttpFakeEffect) => boolean = () => true,
    counted: (effect: HttpFakeEffect) => boolean = () => true,
    unmodelled: (effect: HttpFakeEffect) => boolean = () => false,
    options: {
      readonly textOf?: (effect: HttpFakeEffect) => string | undefined;
      /** A known provider API host (the known-services list): never set aside silently. */
      readonly listed?: (effect: HttpFakeEffect) => boolean;
    } = {},
  ) {
    this.#read = read;
    this.#include = include;
    this.#counted = counted;
    this.#unmodelled = unmodelled;
    this.#textOf = options.textOf;
    this.#listed = options.listed;
  }

  recorded(): Promise<readonly ObservedEffect[]> {
    return Promise.resolve(
      this.#read()
        .filter(this.#include)
        .map((e) => {
          const text = this.#textOf?.(e);
          return {
            ...observed(e, "", this.#unmodelled(e)),
            id: recordedId(e),
            atMs: e.committedAtMs,
            countedHost: this.#counted(e),
            listedHost: this.#listed?.(e) === true,
            ...(e.fields === undefined ? {} : { fields: e.fields }),
            ...(text === undefined
              ? {}
              : {
                  carries: (needles: readonly string[], part?: "address") =>
                    textCarries(part === "address" ? addressOf(text) : text, needles),
                  requestDigest: () => requestDigestOf(text),
                  bodyFacts: (values: readonly string[]) => bodyFactsOf(bodyOf(text), values),
                  bodyShape: (values: readonly string[]) =>
                    bodyShapeOf(
                      bodyOf(text),
                      values,
                      e.fields === undefined ? undefined : e.fields.split(","),
                    ),
                }),
          };
        }),
    );
  }

  #window(tool: string): HttpFakeEffect[] {
    const all = this.#read();
    let start = this.#starts.get(tool);
    if (start === undefined) {
      start = all.length;
      this.#starts.set(tool, start);
    }
    return all.slice(start).filter(this.#include);
  }

  effects(tool: string): Promise<readonly ObservedEffect[]> {
    return Promise.resolve(
      this.#window(tool)
        .filter(this.#counted)
        .map((e) => observed(e, tool, this.#unmodelled(e))),
    );
  }

  outside(tool: string): Promise<readonly ObservedEffect[]> {
    return Promise.resolve(
      this.#window(tool)
        .filter((e) => !this.#counted(e))
        .map((e) => observed(e, tool)),
    );
  }
}

/**
 * A write's id, unique across the profiles of one stand-in. Several profiles number their writes
 * with the same "obj" prefix (generic, Shopify, Supabase): a write of a named profile with that
 * prefix gets the profile's name in front, so that two writes never share an id.
 */
function recordedId(e: HttpFakeEffect): string {
  const profile = e.profile ?? "generic";
  return profile !== "generic" && e.id.startsWith("obj_") ? `${profile}:${e.id}` : e.id;
}

function observed(e: HttpFakeEffect, tool: string, unmodelled = false): ObservedEffect {
  return {
    ...(unmodelled ? { keyUnmodelled: true } : {}),
    ...(e.keyHonoured === undefined ? {} : { keyHonoured: e.keyHonoured }),
    id: e.id,
    operation: tool,
    idempotencyKey: e.idempotencyKey,
    ...(e.host === undefined || e.host === null ? {} : { host: e.host }),
    method: e.method,
    path: e.path,
  };
}

/** The address a request was sent to: its Host header without a port, lower case. */
function hostOf(request: FakeRequest): string | null {
  const raw = request.headers.host;
  if (raw === undefined || raw === "") return null;
  const bare = raw.startsWith("[") ? raw.slice(1, raw.indexOf("]")) : (raw.split(":")[0] ?? raw);
  return bare.toLowerCase();
}

export interface HttpFakeAdapterOptions {
  readonly name: string;
  readonly profile?: HttpFakeProfile;
  /** The environment that points the server at the fake, given its base URL. */
  readonly env: (baseUrl: string) => Record<string, string>;
  readonly include?: (effect: HttpFakeEffect) => boolean;
}

/** Runs the fake inside this process, for a server that runs on the same machine. */
export function httpFakeProviderAdapter(options: HttpFakeAdapterOptions): ProviderAdapter {
  return {
    name: options.name,
    async bind(): Promise<ProviderBinding> {
      const fake = new HttpFakeProvider(
        options.profile === undefined ? {} : { profile: options.profile },
      );
      const baseUrl = await fake.listen();
      return {
        env: options.env(baseUrl),
        observer: new HttpFakeObserver(() => fake.effects(), options.include),
        dispose: () => fake.close(),
      };
    },
  };
}
