/**
 * Verification of a GitHub Actions OIDC identity token, with WebCrypto only (no JWT library).
 *
 * What is checked, in this order, and every check must pass:
 *   1. The token is three base64url parts and no larger than MAX_TOKEN_BYTES.
 *   2. The header names exactly RS256. `none`, HS256, ES256 and everything else are refused
 *      before any key is looked at, so a token cannot choose a weaker check.
 *   3. The header `kid` matches a key in GitHub's published key set (JWKS), and the RS256
 *      signature over `header.payload` verifies with that key.
 *   4. `iss` is exactly https://token.actions.githubusercontent.com.
 *   5. `aud` is the audience this store was configured with.
 *   6. `exp` is present and not past; `nbf` and `iat`, when present, are not in the future.
 *      A small clock-skew allowance applies to all three.
 *   7. `repository` is a plain owner/name string.
 *
 * The raw token is never stored, logged or echoed. Failure reasons are fixed sentences, safe to
 * show on a public page; they never contain a part of the token.
 */

export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const GITHUB_OIDC_JWKS_URL = `${GITHUB_OIDC_ISSUER}/.well-known/jwks`;

export const MAX_TOKEN_BYTES = 8 * 1024;
const MAX_JWKS_BYTES = 128 * 1024;
const CLOCK_SKEW_SECONDS = 60;
/** A set fetched less than this long ago is used as it is. */
const JWKS_FRESH_MS = 60 * 60 * 1000;
/** After a failed refresh, a set no older than this is still used. */
const JWKS_STALE_OK_MS = 24 * 60 * 60 * 1000;
/** An unknown key id can force a refetch, but no more often than this. */
const JWKS_MIN_REFETCH_MS = 60 * 1000;
const MIN_MODULUS_BYTES = 256; // 2048-bit RSA

const REPOSITORY_CLAIM = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;

/** One RSA public key from a JWKS, reduced to what verification needs. */
export interface PublicJwk {
  kid: string;
  n: string;
  e: string;
}

/** Where the store gets GitHub's signing keys. Injected in tests. */
export interface JwksSource {
  /**
   * The keys currently published. `forceRefresh` asks for a fresh copy because the token named a
   * key id that the cached copy lacks. Throws when no keys can be had at all.
   */
  getKeys(nowMs: number, forceRefresh: boolean): Promise<readonly PublicJwk[]>;
}

export interface OidcClaims {
  /** owner/name from the token, exactly as GitHub wrote it. */
  repository: string;
  /** The reusable-workflow-aware ref of the workflow that ran, when present. */
  workflowRef: string | null;
  runId: string | null;
}

export type OidcResult = { ok: true; claims: OidcClaims } | { ok: false; reason: string };

export interface OidcConfig {
  audience: string;
  jwks: JwksSource;
  nowMs: number;
}

const fail = (reason: string): OidcResult => ({ ok: false, reason });

// ---------------------------------------------------------------- encoding

function base64urlToBytes(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  const padded = text
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(text.length / 4) * 4, "=");
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function decodeJsonPart(text: string): Record<string, unknown> | null {
  const bytes = base64urlToBytes(text);
  if (bytes === null) return null;
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- keys

function readKeys(value: unknown): PublicJwk[] {
  if (typeof value !== "object" || value === null) return [];
  const keys = (value as { keys?: unknown }).keys;
  if (!Array.isArray(keys)) return [];
  const out: PublicJwk[] = [];
  for (const key of keys) {
    if (typeof key !== "object" || key === null) continue;
    const k = key as Record<string, unknown>;
    if (k.kty !== "RSA") continue;
    if (k.use !== undefined && k.use !== "sig") continue;
    if (k.alg !== undefined && k.alg !== "RS256") continue;
    if (typeof k.kid !== "string" || typeof k.n !== "string" || typeof k.e !== "string") continue;
    const modulus = base64urlToBytes(k.n);
    if (modulus === null || modulus.length < MIN_MODULUS_BYTES) continue;
    out.push({ kid: k.kid, n: k.n, e: k.e });
  }
  return out;
}

/**
 * Fetches GitHub's key set and caches it in memory for this Worker instance.
 * `fetchFn` is injectable so nothing touches the network in tests.
 */
export function createGithubJwksSource(
  fetchFn: (url: string, init?: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
  url: string = GITHUB_OIDC_JWKS_URL,
): JwksSource {
  let cached: { keys: PublicJwk[]; fetchedAt: number } | null = null;
  let lastAttempt = Number.NEGATIVE_INFINITY;

  async function refresh(nowMs: number): Promise<PublicJwk[]> {
    lastAttempt = nowMs;
    const res = await fetchFn(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error("jwks fetch failed");
    const text = await res.text();
    if (text.length > MAX_JWKS_BYTES) throw new Error("jwks too large");
    const keys = readKeys(JSON.parse(text));
    if (keys.length === 0) throw new Error("jwks has no usable keys");
    cached = { keys, fetchedAt: nowMs };
    return keys;
  }

  return {
    async getKeys(nowMs, forceRefresh) {
      const age = cached ? nowMs - cached.fetchedAt : Number.POSITIVE_INFINITY;
      const wantFetch =
        cached === null ||
        age >= JWKS_FRESH_MS ||
        (forceRefresh && nowMs - lastAttempt >= JWKS_MIN_REFETCH_MS);
      if (!wantFetch && cached) return cached.keys;
      try {
        return await refresh(nowMs);
      } catch (error) {
        if (cached && age < JWKS_STALE_OK_MS) return cached.keys;
        throw error;
      }
    },
  };
}

let defaultSource: JwksSource | null = null;
/** The Worker's shared key source: one cache per Worker instance. */
export function defaultJwksSource(): JwksSource {
  defaultSource ??= createGithubJwksSource();
  return defaultSource;
}

// ---------------------------------------------------------------- verify

function audienceMatches(aud: unknown, expected: string): boolean {
  if (typeof aud === "string") return aud === expected;
  if (Array.isArray(aud))
    return aud.length > 0 && aud.every((a) => typeof a === "string") && aud.includes(expected);
  return false;
}

function numericClaim(payload: Record<string, unknown>, name: string): number | null | undefined {
  const v = payload[name];
  if (v === undefined) return undefined;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function shortClaim(value: unknown, max: number): string | null {
  if (typeof value === "number" && Number.isInteger(value)) return String(value);
  if (typeof value !== "string" || value === "" || value.length > max) return null;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return value;
}

type CryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

async function importKey(jwk: PublicJwk): Promise<CryptoKey | null> {
  try {
    return await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
  } catch {
    return null;
  }
}

/** Verifies a GitHub Actions identity token. Never throws; never returns any part of the token. */
export async function verifyGithubOidcToken(
  token: string,
  config: OidcConfig,
): Promise<OidcResult> {
  if (token.length === 0 || token.length > MAX_TOKEN_BYTES) {
    return fail("The identity token is empty or too large.");
  }
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => p === "")) {
    return fail("The identity token is not a signed token (JWT).");
  }
  const [headerText, payloadText, signatureText] = parts as [string, string, string];

  const header = decodeJsonPart(headerText);
  const payload = decodeJsonPart(payloadText);
  const signature = base64urlToBytes(signatureText);
  if (header === null || payload === null || signature === null) {
    return fail("The identity token is not a signed token (JWT).");
  }

  // The algorithm allow-list: exactly one entry. Checked before any key is touched.
  if (header.alg !== "RS256") {
    return fail("The identity token is not signed with RS256, the only algorithm accepted.");
  }
  if (header.typ !== undefined && header.typ !== "JWT") {
    return fail("The identity token has an unexpected type.");
  }
  const kid = header.kid;
  if (typeof kid !== "string" || kid === "" || kid.length > 200) {
    return fail("The identity token names no signing key.");
  }

  // Signing keys. An unknown key id gets one refresh, rate limited inside the source.
  let keys: readonly PublicJwk[];
  try {
    keys = await config.jwks.getKeys(config.nowMs, false);
    if (!keys.some((k) => k.kid === kid)) keys = await config.jwks.getKeys(config.nowMs, true);
  } catch {
    return fail(
      "GitHub's signing keys could not be fetched, so the identity token could not be checked.",
    );
  }
  const jwk = keys.find((k) => k.kid === kid);
  if (!jwk) return fail("The identity token was signed with a key GitHub does not publish.");

  const key = await importKey(jwk);
  if (key === null) return fail("GitHub's signing key could not be read.");
  let valid = false;
  try {
    valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      signature,
      new TextEncoder().encode(`${headerText}.${payloadText}`),
    );
  } catch {
    valid = false;
  }
  if (!valid) return fail("The identity token's signature does not match GitHub's signing key.");

  // The signature holds, so the claims are GitHub's. Now check they are for this store, now.
  if (payload.iss !== GITHUB_OIDC_ISSUER) {
    return fail("The identity token was not issued by GitHub Actions.");
  }
  if (!audienceMatches(payload.aud, config.audience)) {
    return fail("The identity token was issued for a different audience than this store's.");
  }

  const nowSeconds = config.nowMs / 1000;
  const exp = numericClaim(payload, "exp");
  const nbf = numericClaim(payload, "nbf");
  const iat = numericClaim(payload, "iat");
  if (exp === undefined || exp === null) return fail("The identity token has no expiry time.");
  if (nowSeconds > exp + CLOCK_SKEW_SECONDS) return fail("The identity token has expired.");
  if (nbf === null || (nbf !== undefined && nowSeconds < nbf - CLOCK_SKEW_SECONDS)) {
    return fail("The identity token is not valid yet.");
  }
  if (iat === null || (iat !== undefined && nowSeconds < iat - CLOCK_SKEW_SECONDS)) {
    return fail("The identity token was issued in the future.");
  }

  const repository = payload.repository;
  if (typeof repository !== "string" || !REPOSITORY_CLAIM.test(repository)) {
    return fail("The identity token does not name a repository.");
  }

  return {
    ok: true,
    claims: {
      repository,
      workflowRef: shortClaim(payload.job_workflow_ref ?? payload.workflow_ref, 200),
      runId: shortClaim(payload.run_id, 40),
    },
  };
}

/** Reads `Authorization: Bearer <token>`. Returns null when there is no header, or a reason. */
export function bearerToken(header: string | null): { token: string } | { error: string } | null {
  if (header === null || header.trim() === "") return null;
  const match = /^Bearer[ \t]+(\S+)$/i.exec(header.trim());
  if (!match?.[1]) return { error: "The Authorization header is not a Bearer identity token." };
  return { token: match[1] };
}
