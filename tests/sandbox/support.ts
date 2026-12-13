/**
 * Helpers for the sandbox tests. These talk to the REAL Stripe test-mode and
 * Resend APIs, so they are strict about three things:
 *
 *   1. Keys are read from the repo-root .env into process.env here, and nowhere else. No key value
 *      (or any part of one) is ever printed, logged, stored in a result file or put in an error.
 *   2. A budget file counts every mutating request per provider per day. Going over refuses the
 *      request before it leaves the machine.
 *   3. The Stripe key must be a test key. A live key aborts the whole suite.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const SANDBOX_ENABLED = process.env.RETRYSAFE_SANDBOX === "1";

/** Call budgets for one sandbox run. Hard caps: the proxy and the direct helper refuse to go over. */
// Three full runs a day: Resend 6 sends a run, Stripe at most 9 mutations a run. Well inside the
// project's daily caps (Resend at most 50 emails, Stripe at most 100 mutations; CLAUDE.md) and
// Resend's free plan (100 a day). Raised from 15 and 8 on 16 November, when one run a day was the
// most the budget allowed and a second run failed in a way that hid the cause. Resend raised again
// to 24 the same day, for the final run after the last fixes; still inside the 50-a-day cap.
export const BUDGET = { stripe: 30, resend: 24 } as const;
export type Provider = keyof typeof BUDGET;

const secrets: string[] = [];

/** Only these names are ever loaded, so child processes never inherit the other tokens in .env. */
const WANTED_ENV = new Set(["STRIPE_TEST_SECRET_KEY", "RESEND_API_KEY"]);

/** Reads the two sandbox keys from the repo-root .env into process.env (existing values win). */
export function loadDotEnv(): void {
  const file = join(REPO_ROOT, ".env");
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match === null || match[1] === undefined || !WANTED_ENV.has(match[1])) continue;
    const value = (match[2] ?? "").replace(/^(['"])(.*)\1$/, "$2");
    if (value !== "" && process.env[match[1]] === undefined) process.env[match[1]] = value;
  }
}

export interface SandboxKeys {
  readonly stripe: string;
  readonly resend: string;
}

/** Loads .env, checks the Stripe key is a test key, and registers both keys for redaction. */
export function sandboxKeys(): SandboxKeys {
  loadDotEnv();
  const stripe = process.env.STRIPE_TEST_SECRET_KEY?.trim() ?? "";
  const resend = process.env.RESEND_API_KEY?.trim() ?? "";
  if (/^(sk|rk)_live_/.test(stripe)) {
    throw new Error(
      "STRIPE_TEST_SECRET_KEY holds a LIVE key (it starts with sk_live_ or rk_live_). Aborting the whole sandbox suite. Put a test-mode key (sk_test_...) in .env.",
    );
  }
  for (const key of [stripe, resend]) if (key !== "" && !secrets.includes(key)) secrets.push(key);
  return { stripe, resend };
}

export function assertStripeTestKey(key: string): void {
  if (!/^(sk|rk)_test_/.test(key)) {
    throw new Error(
      "STRIPE_TEST_SECRET_KEY is missing or is not a test-mode key (sk_test_ or rk_test_).",
    );
  }
}

/** Replaces any registered key in the text. Use on anything that might reach output. */
export function scrub(text: string): string {
  let out = text;
  for (const secret of secrets) out = out.split(secret).join("[redacted]");
  return out;
}

/** True if the value, serialised, contains a registered key. */
export function leaksSecret(value: unknown): boolean {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return secrets.some((secret) => text.includes(secret));
}

// ---------------------------------------------------------------- budget

function budgetFile(): string {
  const day = new Date().toISOString().slice(0, 10);
  return join(tmpdir(), `retrysafe-sandbox-budget-${day}.json`);
}

function readBudget(): Record<Provider, number> {
  try {
    const parsed = JSON.parse(readFileSync(budgetFile(), "utf8")) as Partial<
      Record<Provider, number>
    >;
    return { stripe: parsed.stripe ?? 0, resend: parsed.resend ?? 0 };
  } catch {
    return { stripe: 0, resend: 0 };
  }
}

/** Counts one mutating request. Throws, before anything is sent, if the lane budget is spent. */
export function spend(provider: Provider): number {
  const used = readBudget();
  if (used[provider] >= BUDGET[provider]) {
    throw new Error(
      `Sandbox budget for ${provider} is spent (${used[provider]} of ${BUDGET[provider]} mutating requests today). Nothing was sent.`,
    );
  }
  used[provider] += 1;
  writeFileSync(budgetFile(), JSON.stringify(used));
  return used[provider];
}

/**
 * Fails a file at its start, in plain words, when today's budget cannot cover the requests it is
 * about to make. Without it, a spent budget surfaces later as a send that "may have happened"
 * (the guard throws inside fetch), which reads like a provider fault. Nothing is spent here.
 */
export function requireBudget(provider: Provider, needed: number): void {
  const used = readBudget()[provider];
  if (used + needed > BUDGET[provider]) {
    throw new Error(
      `Sandbox budget for ${provider} cannot cover this file: ${used} of ${BUDGET[provider]} requests used today (UTC), and it needs ${needed}. Nothing was sent. Run it again after midnight UTC.`,
    );
  }
}

export function budgetUsed(): Record<Provider, number> {
  return readBudget();
}

// ---------------------------------------------------------------- direct API access

export const API = { stripe: "https://api.stripe.com", resend: "https://api.resend.com" } as const;

export interface ApiReply {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly json: unknown;
}

/** One request to the real API. POSTs are counted against the budget first. */
export async function callApi(
  provider: Provider,
  key: string,
  method: "GET" | "POST",
  path: string,
  options: { form?: Record<string, string>; json?: unknown; idempotencyKey?: string } = {},
): Promise<ApiReply> {
  if (method !== "GET") spend(provider);
  const headers: Record<string, string> = {
    authorization: `Bearer ${key}`,
    "user-agent": "retrysafe-sandbox-tests/0.0.0",
  };
  let body: string | undefined;
  if (options.form !== undefined) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(options.form).toString();
  } else if (options.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.json);
  }
  if (options.idempotencyKey !== undefined) headers["idempotency-key"] = options.idempotencyKey;
  const response = await fetch(`${API[provider]}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  const out: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    out[name.toLowerCase()] = value;
  });
  return { status: response.status, headers: out, json };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// ---------------------------------------------------------------- forwarding proxy with faults

export interface Forwarded {
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly idempotencyKey: string | undefined;
  readonly replayedHeader: string | undefined;
  readonly requestId: string | undefined;
  readonly json: unknown;
  /** True when the proxy closed the socket toward the server instead of delivering the reply. */
  readonly dropped: boolean;
}

export interface ForwardingProxy {
  readonly url: string;
  readonly log: Forwarded[];
  /** Drop the response of the next `count` POSTs after the provider has answered. */
  dropNextPostResponses(count: number): void;
  posts(): Forwarded[];
  close(): Promise<void>;
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "content-encoding",
  "host",
]);

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * A local HTTP proxy in front of the real API. It forwards each request, waits for the real
 * answer (so the provider has committed), and for armed requests destroys the socket toward the
 * caller instead of delivering that answer. Every POST is counted against the budget before it
 * is forwarded; Authorization is never recorded.
 */
export async function startForwardingProxy(provider: Provider): Promise<ForwardingProxy> {
  let drops = 0;
  const log: Forwarded[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const method = req.method ?? "GET";
      const path = req.url ?? "/";
      const body = await readBody(req);
      if (method !== "GET") {
        try {
          spend(provider);
        } catch (error) {
          log.push({
            method,
            path,
            status: 599,
            idempotencyKey: undefined,
            replayedHeader: undefined,
            requestId: undefined,
            json: { refused: scrub(String(error)) },
            dropped: false,
          });
          res.writeHead(599, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "sandbox budget spent" } }));
          return;
        }
      }
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (HOP_BY_HOP.has(name) || name === "accept-encoding" || value === undefined) continue;
        headers[name] = Array.isArray(value) ? value.join(", ") : value;
      }
      let upstream: Response;
      try {
        upstream = await fetch(`${API[provider]}${path}`, {
          method,
          headers,
          ...(method === "GET" || method === "HEAD" ? {} : { body }),
          signal: AbortSignal.timeout(30_000),
        });
      } catch (error) {
        log.push({
          method,
          path,
          status: 0,
          idempotencyKey: undefined,
          replayedHeader: undefined,
          requestId: undefined,
          json: { proxyError: scrub(String(error)) },
          dropped: false,
        });
        req.socket.destroy();
        return;
      }
      const payload = Buffer.from(await upstream.arrayBuffer());
      let json: unknown = null;
      try {
        json = JSON.parse(payload.toString("utf8"));
      } catch {
        json = null;
      }
      const dropped = method === "POST" && drops > 0;
      if (dropped) drops -= 1;
      log.push({
        method,
        path,
        status: upstream.status,
        idempotencyKey: req.headers["idempotency-key"] as string | undefined,
        replayedHeader: upstream.headers.get("idempotent-replayed") ?? undefined,
        requestId: upstream.headers.get("request-id") ?? undefined,
        json,
        dropped,
      });
      if (dropped) {
        req.socket.destroy();
        return;
      }
      const out: Record<string, string> = {};
      upstream.headers.forEach((value, name) => {
        if (!HOP_BY_HOP.has(name.toLowerCase())) out[name] = value;
      });
      out["content-length"] = String(payload.length);
      res.writeHead(upstream.status, out);
      res.end(payload);
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    log,
    dropNextPostResponses(count) {
      drops = count;
    },
    posts: () => log.filter((entry) => entry.method === "POST"),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// ---------------------------------------------------------------- results

/**
 * Where sandbox evidence is kept: a folder inside the repository that git ignores. Unlike the OS
 * temporary folder, it survives restarts, and no run overwrites another: every file name carries
 * the time it was written, and a file is created only if that name is new.
 */
export const SANDBOX_DIR = join(REPO_ROOT, ".retrysafe", "sandbox");

/** A UTC time safe in a file name: 2026-10-13T01-02-03-456Z. */
function fileStamp(at: Date): string {
  return at.toISOString().replaceAll(":", "-").replace(".", "-");
}

/**
 * Writes one provider's results as `<name>-<UTC time>.json` in SANDBOX_DIR and returns the path.
 * Never overwrites: if the name is taken, a counter is added. Secrets are scrubbed first.
 */
export function writeResults(
  name: string,
  results: unknown,
  at: Date = new Date(),
  dir: string = SANDBOX_DIR,
): string {
  mkdirSync(dir, { recursive: true });
  const text = scrub(JSON.stringify(results, null, 2));
  for (let n = 0; ; n++) {
    const path = join(dir, `${name}-${fileStamp(at)}${n === 0 ? "" : `-${n}`}.json`);
    try {
      writeFileSync(path, text, { flag: "wx" });
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

export function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 10);
}

/**
 * The run ID of a full sandbox run: the first 10 hex characters of the SHA-256 of the Resend
 * results file followed by the Stripe results file, byte for byte. The same as
 * `cat <resend file> <stripe file> | shasum -a 256 | cut -c1-10`.
 */
export function sandboxRunId(resendFile: string, stripeFile: string): string {
  return createHash("sha256")
    .update(readFileSync(resendFile))
    .update(readFileSync(stripeFile))
    .digest("hex")
    .slice(0, 10);
}
