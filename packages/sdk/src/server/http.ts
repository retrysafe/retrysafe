/**
 * HTTP client helper for hardened servers. It sends one request to a provider and says, in the
 * words core's guard needs, what that attempt means for the action:
 *
 * - The request never left this machine (connection refused, DNS failure, bad address): the
 *   action cannot have happened. `not_sent`.
 * - The request may have left and no usable answer came back (connection reset, timeout, body
 *   cut short, a 5xx, anything unexpected): the action may have happened. `ambiguous`.
 * - The provider answered with a status the caller recognises: the caller's own mapping decides
 *   (success, rejected, key_mismatch, key_in_progress, or ambiguous).
 *
 * Anything this module does not recognise is ambiguous, never a safe failure.
 */
import type { DispatchOutcome } from "@retrysafe/core";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface HttpRequest {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

export interface HttpClientOptions {
  /** Give up on a request after this long. Default 30000. */
  readonly timeoutMs?: number;
  /** Replaceable for tests. Default: the global `fetch`. */
  readonly fetch?: FetchLike;
  /** Strings that must never appear in an error message, e.g. the API key. */
  readonly secrets?: readonly string[];
}

export interface ProviderResponse {
  readonly status: number;
  /** Header names are lower case. */
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
  /** The body parsed as JSON, or undefined when it is empty or not JSON. */
  readonly json: unknown;
}

export type HttpAttempt =
  | { readonly kind: "response"; readonly response: ProviderResponse }
  | { readonly kind: "not_sent"; readonly error: string }
  | { readonly kind: "ambiguous"; readonly error: string };

export const DEFAULT_HTTP_TIMEOUT_MS = 30_000;

/** Error codes that can only happen before any byte of the request was written. */
const BEFORE_SEND_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "ERR_INVALID_URL",
]);

function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  while (current !== undefined && current !== null && chain.length < 6) {
    chain.push(current);
    current =
      typeof current === "object" && "cause" in current
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return chain;
}

function codeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

/** Plain text for an error, with every secret removed. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret !== "") out = out.split(secret).join("[redacted]");
  }
  return out;
}

/**
 * A provider's own error code or type, kept only when it is short and plain. Anything else (a
 * sentence, a long string, markup) is dropped. Error codes are the only provider text a hardened
 * server may pass on: a provider's free-text error message can echo the API key or other secrets.
 */
export function plainProviderCode(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : undefined;
}

/**
 * Our own plain words for a provider's error codes, e.g. `error type idempotency_error, code
 * resource_missing`, or `no error code given`. Takes labelled values and never the provider's
 * message text.
 */
export function describeProviderCodes(
  pairs: readonly (readonly [label: string, value: unknown])[],
): string {
  const parts: string[] = [];
  for (const [label, value] of pairs) {
    const code = plainProviderCode(value);
    if (code !== undefined) parts.push(`${label} ${code}`);
  }
  return parts.length === 0 ? "no error code given" : parts.join(", ");
}

function describeFailure(error: unknown, secrets: readonly string[]): string {
  const code = causeChain(error)
    .map(codeOf)
    .find((c) => c !== undefined);
  const name = error instanceof Error ? error.name : "error";
  const message = error instanceof Error ? error.message : String(error);
  return redact(code === undefined ? `${name}: ${message}` : `${code} (${message})`, secrets);
}

export function classifyFetchFailure(error: unknown, secrets: readonly string[] = []): HttpAttempt {
  const detail = describeFailure(error, secrets);
  const codes = causeChain(error).map(codeOf);
  if (codes.some((code) => code !== undefined && BEFORE_SEND_CODES.has(code))) {
    return { kind: "not_sent", error: `The request did not leave this machine: ${detail}` };
  }
  // An address that cannot be parsed is rejected before anything is sent.
  if (error instanceof TypeError && /invalid url/i.test(error.message)) {
    return { kind: "not_sent", error: `The request did not leave this machine: ${detail}` };
  }
  const timedOut = causeChain(error).some(
    (e) => e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError"),
  );
  if (timedOut) {
    return {
      kind: "ambiguous",
      error: "The provider did not answer in time after the request was sent.",
    };
  }
  return {
    kind: "ambiguous",
    error: `The connection failed after the request may have been sent: ${detail}`,
  };
}

/** Sends one request. Never throws. */
export async function sendHttp(
  request: HttpRequest,
  options: HttpClientOptions = {},
): Promise<HttpAttempt> {
  const doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const secrets = options.secrets ?? [];
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  let response: Response;
  try {
    response = await doFetch(request.url, {
      method: request.method,
      headers: { ...request.headers },
      ...(request.body === undefined ? {} : { body: request.body }),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return classifyFetchFailure(error, secrets);
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    // The status line arrived but the body did not: we cannot tell what the provider did.
    return {
      kind: "ambiguous",
      error: `The provider's answer was cut short: ${describeFailure(error, secrets)}`,
    };
  }
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });
  let json: unknown;
  if (text !== "") {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return { kind: "response", response: { status: response.status, headers, text, json } };
}

/** The mapping every provider shares for statuses it has no special meaning for. */
export function defaultOutcomeForStatus(response: ProviderResponse): DispatchOutcome {
  if (response.status >= 500) {
    return {
      kind: "ambiguous",
      error: `The provider answered with a server error (${response.status}).`,
    };
  }
  return {
    kind: "ambiguous",
    error: `The provider answered with an unexpected status (${response.status}).`,
  };
}

/**
 * The body of a 2xx answer, checked before anyone calls the action done. A success is a JSON
 * object that carries the receipt the provider always sends for this action (`receiptField`,
 * default `id`) as non-empty text. Anything else (a web page from a wrong address or an
 * intercepting proxy, an empty body, text that is not JSON, a JSON value that is not an object,
 * an object with no id) does not show that the provider did the action, so it is ambiguous:
 * the request was sent and the answer cannot be trusted. Never reported as done.
 */
export function readSuccessBody(
  response: ProviderResponse,
  provider: string,
  receiptField = "id",
):
  | {
      readonly ok: true;
      readonly body: Readonly<Record<string, unknown>>;
      readonly receipt: string;
    }
  | { readonly ok: false; readonly outcome: DispatchOutcome } {
  const { json } = response;
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    return {
      ok: false,
      outcome: {
        kind: "ambiguous",
        error: `${provider} answered ${response.status}, but the answer was not the JSON it normally sends, so this does not show that the action happened.`,
      },
    };
  }
  const body = json as Record<string, unknown>;
  const receipt = body[receiptField];
  if (typeof receipt !== "string" || receipt === "") {
    return {
      ok: false,
      outcome: {
        kind: "ambiguous",
        error: `${provider} answered ${response.status}, but the answer had no ${receiptField}, so this does not show that the action happened.`,
      },
    };
  }
  return { ok: true, body, receipt };
}

/**
 * Sends one request and maps what happened to a `DispatchOutcome`. `mapResponse` only sees real
 * answers; failures to send or to read the answer are handled here. A mapper that throws
 * counts as ambiguous.
 */
export async function dispatchHttp(
  request: HttpRequest,
  mapResponse: (response: ProviderResponse) => DispatchOutcome,
  options: HttpClientOptions = {},
): Promise<DispatchOutcome> {
  const attempt = await sendHttp(request, options);
  if (attempt.kind === "not_sent") return { kind: "not_sent", error: attempt.error };
  if (attempt.kind === "ambiguous") return { kind: "ambiguous", error: attempt.error };
  let outcome: DispatchOutcome;
  try {
    outcome = mapResponse(attempt.response);
  } catch {
    return { kind: "ambiguous", error: "The provider's answer could not be understood." };
  }
  return redactOutcome(outcome, options.secrets ?? []);
}

/**
 * Removes every secret from an outcome's error text, and drops the provider's raw body from a
 * rejection. A mapper should already use only its own words and the provider's error codes; this
 * is the second guard, so a code that echoes the API key still cannot reach the agent or the ledger.
 */
export function redactOutcome(
  outcome: DispatchOutcome,
  secrets: readonly string[],
): DispatchOutcome {
  switch (outcome.kind) {
    case "success":
      return outcome;
    case "rejected":
      return { kind: "rejected", error: redact(outcome.error, secrets), result: null };
    default:
      return { kind: outcome.kind, error: redact(outcome.error, secrets) };
  }
}
