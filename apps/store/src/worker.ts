import { type Env, handleRequest } from "./handler.ts";
import type { ReportArticle } from "./pages.ts";
import { PLACEHOLDER_ARTICLE } from "./report-article.placeholder.ts";

export type { Env } from "./handler.ts";

/**
 * Logged once per Worker instance, on its first request (a Worker has no earlier start-up hook),
 * when no salt is configured. Without a salt the store keeps nothing about client addresses,
 * and so the per-address ingest limit is off.
 */
export const NO_SALT_WARNING =
  "retrysafe-store: IP_HASH_SALT is not set. The store keeps no client address data, so the per-address ingest rate limit is OFF. Set the secret with: npx wrangler secret put IP_HASH_SALT";

/** True when the warning applies: no salt, or an empty one. */
export function missingSalt(env: Env): boolean {
  return env.IP_HASH_SALT === undefined || env.IP_HASH_SALT === "";
}

/**
 * The Worker. `warn` is injectable so a test can see the one-time warning. `article` is the
 * report article: the placeholder by default, the real one when built into src/generated/.
 */
export function createWorker(
  warn: (message: string) => void = (m) => console.warn(m),
  article: ReportArticle = PLACEHOLDER_ARTICLE,
) {
  let warned = false;
  return {
    fetch(request: Request, env: Env): Promise<Response> {
      if (!warned && missingSalt(env)) {
        warned = true;
        warn(NO_SALT_WARNING);
      }
      return handleRequest(request, env, { article });
    },
  };
}

export default createWorker();
