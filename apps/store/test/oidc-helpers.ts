/**
 * A stand-in for GitHub's token signing, for offline tests: an RSA key pair made on the spot, a
 * key set (JWKS) that publishes its public half, and a function that mints identity tokens that
 * look like the ones GitHub Actions issues. Nothing here touches the network.
 */
import type { JwksSource, PublicJwk } from "../src/oidc.ts";
import { GITHUB_OIDC_ISSUER } from "../src/oidc.ts";

type CryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

export interface TestKey {
  kid: string;
  privateKey: CryptoKey;
  jwk: PublicJwk;
}

export async function makeKey(kid: string): Promise<TestKey> {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const exported = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as {
    n: string;
    e: string;
  };
  return { kid, privateKey: pair.privateKey, jwk: { kid, n: exported.n, e: exported.e } };
}

/** The key GitHub "publishes" in tests. */
export const GITHUB_KEY = await makeKey("github-test-key-1");
/** A different key pair, used to forge tokens. It is never published. */
export const FORGER_KEY = await makeKey("github-test-key-1");

/** A JWKS source that serves a fixed set of keys, and counts how often it was asked. */
export function staticJwks(keys: readonly TestKey[]): JwksSource & { calls: number } {
  const source = {
    calls: 0,
    async getKeys() {
      source.calls += 1;
      return keys.map((k) => k.jwk);
    },
  };
  return source;
}

/** A JWKS source whose fetch always fails, as when GitHub is unreachable. */
export function brokenJwks(): JwksSource {
  return {
    async getKeys() {
      throw new Error("network down");
    },
  };
}

function b64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function jsonPart(value: unknown): string {
  return b64url(new TextEncoder().encode(JSON.stringify(value)));
}

/** The same instant as T0 in helpers.ts, the harness clock at the start of a test. */
const T0 = Date.UTC(2026, 9, 12, 10, 0, 0);

export const TEST_AUDIENCE = "https://store.test";
export const NOW_SECONDS = Math.floor(T0 / 1000);

export interface MintOptions {
  /** Claims to set. A value of `undefined` removes the claim. */
  claims?: Record<string, unknown>;
  /** The key that signs. Default: the key GitHub "publishes". */
  key?: TestKey;
  /** Header fields to set. A value of `undefined` removes the field. */
  header?: Record<string, unknown>;
  /** How to sign. "rsa" is RS256; "none" leaves the signature empty; "hs256" signs with a shared secret. */
  signature?: "rsa" | "none" | "none-with-signature" | "hs256";
}

/** Claims as GitHub Actions writes them, for a run in `repository`. */
export function githubClaims(repository: string): Record<string, unknown> {
  return {
    iss: GITHUB_OIDC_ISSUER,
    aud: TEST_AUDIENCE,
    sub: `repo:${repository}:ref:refs/heads/main`,
    repository,
    repository_owner: repository.split("/")[0],
    run_id: "9876543210",
    workflow_ref: `${repository}/.github/workflows/test.yml@refs/heads/main`,
    job_workflow_ref: `${repository}/.github/workflows/test.yml@refs/heads/main`,
    iat: NOW_SECONDS,
    nbf: NOW_SECONDS - 5,
    exp: NOW_SECONDS + 600,
  };
}

export async function mintToken(repository: string, options: MintOptions = {}): Promise<string> {
  const key = options.key ?? GITHUB_KEY;
  const mode = options.signature ?? "rsa";
  const header: Record<string, unknown> = {
    alg: mode === "hs256" ? "HS256" : mode.startsWith("none") ? "none" : "RS256",
    typ: "JWT",
    kid: key.kid,
    ...options.header,
  };
  const payload: Record<string, unknown> = { ...githubClaims(repository), ...options.claims };
  for (const [name, value] of Object.entries({ ...header })) {
    if (value === undefined) delete header[name];
  }
  for (const [name, value] of Object.entries({ ...payload })) {
    if (value === undefined) delete payload[name];
  }
  const signingInput = `${jsonPart(header)}.${jsonPart(payload)}`;
  if (mode === "none") return `${signingInput}.`;
  if (mode === "none-with-signature") return `${signingInput}.c2lnbmF0dXJl`;
  if (mode === "hs256") {
    // The classic confusion attack: sign with HMAC, using the public key material as the secret.
    const secret = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(key.jwk.n),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const mac = await crypto.subtle.sign("HMAC", secret, new TextEncoder().encode(signingInput));
    return `${signingInput}.${b64url(new Uint8Array(mac))}`;
  }
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${b64url(new Uint8Array(signature))}`;
}
