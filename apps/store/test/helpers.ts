import { type Env, handleRequest } from "../src/handler.ts";
import type { JwksSource } from "../src/oidc.ts";
import { GITHUB_KEY, type MintOptions, mintToken, staticJwks } from "./oidc-helpers.ts";
import { createTestDb, type TestDb } from "./sqlite-d1.ts";

export const BASE = "https://store.test";
export const T0 = Date.UTC(2026, 9, 12, 10, 0, 0);

/** The repository the "verified" helpers sign for, unless a test says otherwise. */
export const REPO = "acme/example-mail-mcp";

export interface Harness {
  db: TestDb;
  env: Env;
  clock: { now: number };
  /** The key set the store trusts in this harness. Replace it to change what "GitHub" publishes. */
  jwks: { source: JwksSource };
  call(request: Request): Promise<Response>;
  /** An anonymous upload: no identity token. */
  post(body: unknown, init?: { ip?: string; contentType?: string }): Promise<Response>;
  /** An upload with `Authorization: Bearer <token>`. */
  postWithToken(
    body: unknown,
    token: string,
    init?: { ip?: string; contentType?: string },
  ): Promise<Response>;
  /**
   * An upload signed the way a GitHub Actions run in `repository` would sign it: the report names
   * the repository, and a valid token for that repository comes with it.
   */
  postVerified(
    body: unknown,
    repository?: string,
    mint?: MintOptions,
    init?: { ip?: string },
  ): Promise<Response>;
  get(path: string, headers?: Record<string, string>): Promise<Response>;
  /** An upload that sends `key` in the x-retrysafe-report-key header (RetrySafe's own upload). */
  postWithKey(body: unknown, key: string, init?: { ip?: string }): Promise<Response>;
}

/** The report key the harness's Worker holds, unless a test sets another. */
export const REPORT_KEY = "test-report-key-not-a-real-secret";

export function harness(envOverrides: Partial<Env> = {}): Harness {
  const db = createTestDb();
  // A salt is set by default, as it is in a real deploy. Tests of the no-salt case pass
  // IP_HASH_SALT: undefined.
  const env: Env = {
    DB: db,
    IP_HASH_SALT: "test-salt-not-secret",
    RETRYSAFE_REPORT_KEY: REPORT_KEY,
    ...envOverrides,
  };
  const clock = { now: T0 };
  const jwks: { source: JwksSource } = { source: staticJwks([GITHUB_KEY]) };
  const call = (request: Request) =>
    handleRequest(request, env, { now: () => clock.now, jwks: jwks.source });
  const send = (
    body: unknown,
    init: { ip?: string; contentType?: string } = {},
    token?: string,
  ): Promise<Response> =>
    call(
      new Request(`${BASE}/v1/reports`, {
        method: "POST",
        headers: {
          "content-type": init.contentType ?? "application/json",
          "cf-connecting-ip": init.ip ?? "203.0.113.7",
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );
  return {
    db,
    env,
    clock,
    jwks,
    call,
    post: (body, init = {}) => send(body, init),
    postWithToken: (body, token, init = {}) => send(body, init, token),
    async postVerified(body, repository = REPO, mint = {}, init = {}) {
      const report = { ...(body as Record<string, unknown>), repository };
      return send(report, init, await mintToken(repository, mint));
    },
    get: (path, headers = {}) => call(new Request(`${BASE}${path}`, { headers })),
    postWithKey: (body, key, init = {}) =>
      call(
        new Request(`${BASE}/v1/reports`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": init.ip ?? "203.0.113.7",
            "x-retrysafe-report-key": key,
          },
          body: JSON.stringify(body),
        }),
      ),
  };
}
