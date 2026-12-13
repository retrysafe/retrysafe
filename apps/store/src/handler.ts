/**
 * Request handler for the hosted results store. Written against standard Request/Response and the
 * small D1 interface in d1.ts, so it runs unchanged as a Cloudflare Worker and in plain Node tests.
 *
 * Endpoints:
 *   POST /v1/reports          ingest report.json (anonymous allowed, rate limited). A GitHub
 *                             Actions identity token in `Authorization: Bearer` can verify it.
 *   GET  /report/<slug>       public HTML page
 *   GET  /badge/<slug>.svg    badge (latest VERIFIED upload only)
 *   GET  /v1/reports/<id>     report as JSON
 *   GET  /                    home page
 *   GET  /report-v1           the report article (only when REPORT_PUBLISHED is "true")
 *   GET  /results             index of server result pages (only when REPORT_PUBLISHED is "true")
 *   GET  /fonts/*, /favicon.*, /share/site.png   the fonts, tab icon and site share image (assets.ts)
 *   GET  /share/report.png    the report's share image (only when REPORT_PUBLISHED is "true", and only if the deployment supplies it)
 */

import type { GeneratedAsset } from "./assets.generated.ts";
import { assetResponse, isAssetPath, serveAsset } from "./assets.ts";
import type { D1Database } from "./d1.ts";
import { bearerToken, defaultJwksSource, type JwksSource, verifyGithubOidcToken } from "./oidc.ts";
import {
  ARTICLE_PATH,
  RESULTS_PATH,
  type ReportArticle,
  type ResultRow,
  renderArticlePage,
  renderHomePage,
  renderResultsIndex,
} from "./pages.ts";
import { scanForPrivateData } from "./privacy.ts";
import {
  type BadgeState,
  type NewerUnverified,
  type OtherRun,
  renderBadge,
  renderNotFoundPage,
  renderReportPage,
  type VerificationInfo,
  verdictToBadgeState,
} from "./render.ts";
import { PLACEHOLDER_ARTICLE } from "./report-article.placeholder.ts";
import {
  type Issue,
  MAX_REPORT_BYTES,
  SLUG_PATTERN,
  type StoredReport,
  VERDICTS,
  type Verdict,
  validateReport,
} from "./schema.ts";

export interface Env {
  DB: D1Database;
  /** Base URL for links in replies, e.g. https://retrysafe.com. Falls back to the request origin. */
  PUBLIC_BASE_URL?: string;
  /** Ingest limit per client address per window. Default 30. */
  RATE_LIMIT_MAX?: string;
  /** Window length in seconds. Default 3600. */
  RATE_LIMIT_WINDOW_SECONDS?: string;
  /**
   * Salt for hashing client addresses before they touch the database. Set it as a secret.
   * When it is unset or empty the store keeps no trace of client addresses at all, and the
   * per-address ingest limit is off (put a Cloudflare rate-limiting rule in front instead).
   */
  IP_HASH_SALT?: string;
  /**
   * The audience a GitHub Actions identity token must be issued for. Default: the store's public
   * base URL (PUBLIC_BASE_URL, else the request origin), without a trailing slash. The GitHub
   * Action asks for the origin of the store it uploads to, so a token sent to one store cannot be
   * replayed at another.
   */
  OIDC_AUDIENCE?: string;
  /**
   * The report article and the results index are served only when this is exactly the string
   * "true". Anything else, including unset, makes both answer like an unknown path, and the home
   * page leaves out the report link.
   */
  REPORT_PUBLISHED?: string;
  /**
   * RetrySafe's own report key. Set it as a secret, never as a plain variable. An upload that sends
   * exactly this value in the `x-retrysafe-report-key` header is stored as "Run by RetrySafe". With
   * it unset or empty no upload can claim that, and any upload that sends the header is refused.
   */
  RETRYSAFE_REPORT_KEY?: string;
}

/** The header that carries the report key. */
export const REPORT_KEY_HEADER = "x-retrysafe-report-key";

export interface HandlerOptions {
  /** Clock in milliseconds. Tests pin it. */
  now?: () => number;
  /** Where GitHub's signing keys come from. Tests inject a local key set; the Worker fetches GitHub's. */
  jwks?: JwksSource;
  /** The report article. Default: the neutral placeholder. The deploy step supplies the real one. */
  article?: ReportArticle;
  /**
   * Files that belong to the report and exist only once it is published (the report's share image,
   * packed like the other assets). They are served only when REPORT_PUBLISHED is exactly "true";
   * until then every such path answers not-found, like the report pages. The public store ships
   * none: the unpublished report's numbers are in them, so the private site supplies them.
   */
  reportAssets?: Readonly<Record<string, GeneratedAsset>>;
}

const REPORT_ID = /^rpt_[a-f0-9]{24}$/;

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

const PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// ---------------------------------------------------------------- helpers

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
      ...extra,
    },
  });
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  issues?: Issue[],
  extra: Record<string, string> = {},
): Response {
  const error: { code: string; message: string; issues?: Issue[] } = { code, message };
  if (issues) error.issues = issues;
  return json(status, { error }, extra);
}

function html(status: number, body: string, cache: string): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": cache,
      "content-security-policy": PAGE_CSP,
      "x-frame-options": "DENY",
      ...SECURITY_HEADERS,
    },
  });
}

/** The store's own page response (its headers and security policy). The private site's report preview reuses it. */
export { html as storeHtmlResponse };

function positiveInt(value: string | undefined, fallback: number): number {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function baseUrl(request: Request, env: Env): string {
  const configured = env.PUBLIC_BASE_URL?.replace(/\/+$/, "");
  return configured || new URL(request.url).origin;
}

function oidcAudience(request: Request, env: Env): string {
  const configured = env.OIDC_AUDIENCE?.trim();
  return configured ? configured : baseUrl(request, env);
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return bytesToHex(new Uint8Array(digest));
}

/**
 * The id of a Run by RetrySafe report: the first 24 hex digits of the SHA-256 of the stored report
 * text, so the same result always has the same id. The report article can name its reports before
 * they are uploaded, and uploading the same result twice stores it once. Anonymous uploads keep
 * random ids, so nobody else can pick an id for these. scripts/build-report-preview.mjs computes
 * the same value.
 */
export async function contentReportId(report: unknown): Promise<string> {
  return `rpt_${(await sha256Hex(JSON.stringify(report))).slice(0, 24)}`;
}

/** Compares two secrets without stopping at the first difference: both are hashed, then every byte is compared. */
async function secretsMatch(given: string, expected: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function newReportId(): string {
  return `rpt_${bytesToHex(crypto.getRandomValues(new Uint8Array(12)))}`;
}

// ---------------------------------------------------------------- rate limit

interface RateDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

/**
 * Counts the attempt against the client address. Only a salted hash of the address is stored,
 * never the address. With no salt configured nothing is stored and nothing is limited: an unsalted
 * hash of an IP address can be reversed by trying every address, so it would not be private.
 */
async function checkRateLimit(
  request: Request,
  env: Env,
  nowMs: number,
): Promise<RateDecision | null> {
  const salt = env.IP_HASH_SALT;
  if (salt === undefined || salt === "") return null;
  const limit = positiveInt(env.RATE_LIMIT_MAX, 30);
  const windowSeconds = positiveInt(env.RATE_LIMIT_WINDOW_SECONDS, 3600);
  const nowSeconds = Math.floor(nowMs / 1000);
  const windowStart = nowSeconds - (nowSeconds % windowSeconds);
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  const key = (await sha256Hex(`${salt}|${ip}`)).slice(0, 32);

  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT (key, window_start) DO UPDATE SET count = count + 1
     RETURNING count`,
  )
    .bind(key, windowStart)
    .first<{ count: number }>();
  // Old windows are never read again.
  await env.DB.prepare("DELETE FROM rate_limits WHERE window_start < ?")
    .bind(windowStart - windowSeconds)
    .run();

  const count = row?.count ?? 1;
  return {
    allowed: count <= limit,
    limit,
    remaining: Math.max(0, limit - count),
    retryAfterSeconds: Math.max(1, windowStart + windowSeconds - nowSeconds),
  };
}

// ---------------------------------------------------------------- ingest

/** Reads the body, giving up as soon as it passes the cap. Returns null when too large. */
async function readLimitedBody(request: Request, max: number): Promise<Uint8Array | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const n = Number(declared);
    if (Number.isFinite(n) && n > max) return null;
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

interface Verification {
  verified: boolean;
  /** A plain sentence, set whenever `verified` is false. */
  reason: string | null;
  repository: string | null;
  workflowRef: string | null;
  runId: string | null;
}

export const NO_TOKEN_REASON =
  "No GitHub Actions identity token came with this upload, so nothing proves who ran the test.";

/**
 * Decides whether an upload is verified: a valid GitHub Actions token, whose `repository` claim
 * equals the repository the report names. The slug binding is checked later, against the database.
 * The token is read here and goes no further: it is not stored, logged or echoed.
 */
async function verifyUpload(
  request: Request,
  env: Env,
  nowMs: number,
  repository: string | undefined,
  jwks: JwksSource,
): Promise<Verification> {
  const unverified = (reason: string): Verification => ({
    verified: false,
    reason,
    repository: null,
    workflowRef: null,
    runId: null,
  });
  const bearer = bearerToken(request.headers.get("authorization"));
  if (bearer === null) return unverified(NO_TOKEN_REASON);
  if ("error" in bearer) return unverified(bearer.error);

  const result = await verifyGithubOidcToken(bearer.token, {
    audience: oidcAudience(request, env),
    jwks,
    nowMs,
  });
  if (!result.ok) return unverified(result.reason);

  if (repository === undefined) {
    return unverified(
      'The identity token is valid, but the report does not name its repository (the "repository" field), so it cannot be tied to that repository.',
    );
  }
  if (result.claims.repository.toLowerCase() !== repository.toLowerCase()) {
    return unverified(
      "The identity token is for a different repository than the one the report names.",
    );
  }
  return {
    verified: true,
    reason: null,
    repository: result.claims.repository,
    workflowRef: result.claims.workflowRef,
    runId: result.claims.runId,
  };
}

async function ingest(
  request: Request,
  env: Env,
  nowMs: number,
  jwks: JwksSource,
): Promise<Response> {
  // Count every attempt first, so a flood of bad requests is limited too.
  const rate = await checkRateLimit(request, env, nowMs);
  const rateHeaders: Record<string, string> = rate
    ? {
        "x-ratelimit-limit": String(rate.limit),
        "x-ratelimit-remaining": String(rate.remaining),
      }
    : {};
  if (rate && !rate.allowed) {
    return errorResponse(
      429,
      "rate_limited",
      "Too many reports from this address. Try again later.",
      undefined,
      { ...rateHeaders, "retry-after": String(rate.retryAfterSeconds) },
    );
  }

  // The report key, if one was sent. A wrong key is refused outright, never stored as anonymous.
  let runByRetrySafe = false;
  const givenKey = request.headers.get(REPORT_KEY_HEADER);
  if (givenKey !== null) {
    const expected = env.RETRYSAFE_REPORT_KEY;
    const ok =
      expected !== undefined && expected !== "" && (await secretsMatch(givenKey, expected));
    if (!ok) {
      return errorResponse(
        401,
        "report_key_refused",
        "The report key was not accepted.",
        undefined,
        rateHeaders,
      );
    }
    runByRetrySafe = true;
  }

  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    return errorResponse(
      415,
      "unsupported_media_type",
      "Send the report as application/json.",
      undefined,
      rateHeaders,
    );
  }

  const bytes = await readLimitedBody(request, MAX_REPORT_BYTES);
  if (bytes === null) {
    return errorResponse(
      413,
      "payload_too_large",
      `Reports are limited to ${MAX_REPORT_BYTES / 1024} KB.`,
      undefined,
      rateHeaders,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return errorResponse(
      400,
      "invalid_json",
      "The body is not valid UTF-8 JSON.",
      undefined,
      rateHeaders,
    );
  }

  // Privacy boundary first: reject anything that looks like a secret or raw call data,
  // before the schema gets a chance to accept it.
  const findings = scanForPrivateData(parsed);
  if (findings.length > 0) {
    return errorResponse(
      422,
      "privacy_violation",
      "This report looks like it contains secrets, raw arguments or raw responses. The store only accepts IDs, hashes, states, timestamps and test results. Nothing was saved.",
      findings.map((f) => ({ path: f.path, message: f.rule })),
      rateHeaders,
    );
  }

  const validation = validateReport(parsed);
  if (!validation.ok) {
    return errorResponse(
      422,
      "invalid_report",
      "The report does not match the report format that `retrysafe test` writes (format version 1). Nothing was saved.",
      validation.issues,
      rateHeaders,
    );
  }

  const report = validation.report;
  const createdAt = new Date(nowMs).toISOString();

  if (runByRetrySafe) {
    // RetrySafe's own upload. The key stands in for the GitHub token, so no token is read. The id
    // comes from the content, so uploading the same result again stores it once. The server's
    // report, name and "Run by RetrySafe" pointer are set here and only here (or by a later upload
    // with the key).
    const ownId = await contentReportId(report);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT OR IGNORE INTO reports (id, server_slug, server_version, result, scenarios_json,
                                        created_at, repository, verified, verification_reason,
                                        workflow_ref, run_id, run_by_retrysafe)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, 1)`,
      ).bind(
        ownId,
        report.server.slug,
        report.server.version,
        report.result,
        JSON.stringify(report),
        createdAt,
        report.repository ?? null,
      ),
      env.DB.prepare(
        `INSERT INTO servers (slug, display_name, repo_url, latest_report_id, latest_retrysafe_report_id)
         VALUES (?, ?, NULL, ?, ?)
         ON CONFLICT (slug) DO UPDATE SET
           display_name = CASE WHEN servers.latest_verified_report_id IS NULL
                               THEN excluded.display_name ELSE servers.display_name END,
           latest_report_id = excluded.latest_report_id,
           latest_retrysafe_report_id = excluded.latest_retrysafe_report_id`,
      ).bind(report.server.slug, report.server.name, ownId, ownId),
    ]);
    const stored = await env.DB.prepare("SELECT created_at FROM reports WHERE id = ?")
      .bind(ownId)
      .first<{ created_at: string }>();
    const ownBase = baseUrl(request, env);
    const ownSlug = encodeURIComponent(report.server.slug);
    return json(
      201,
      {
        id: ownId,
        slug: report.server.slug,
        result: report.result,
        created_at: stored?.created_at ?? createdAt,
        verified: false,
        run_by_retrysafe: true,
        report_url: `${ownBase}/report/${ownSlug}?r=${ownId}`,
        badge_url: `${ownBase}/badge/${ownSlug}.svg`,
        json_url: `${ownBase}/v1/reports/${ownId}`,
      },
      { ...rateHeaders, location: `${ownBase}/v1/reports/${ownId}` },
    );
  }

  const id = newReportId();
  let verification = await verifyUpload(request, env, nowMs, report.repository, jwks);

  // A server name is bound to one repository: the first verified upload for the slug records it,
  // and a verified upload from any other repository is stored but does not set the badge.
  if (verification.verified && verification.repository !== null) {
    const bound = await env.DB.prepare("SELECT repository FROM servers WHERE slug = ?")
      .bind(report.server.slug)
      .first<{ repository: string | null }>();
    if (
      bound?.repository != null &&
      bound.repository.toLowerCase() !== verification.repository.toLowerCase()
    ) {
      verification = {
        verified: false,
        repository: null,
        workflowRef: null,
        runId: null,
        reason:
          "This server name is already tied to a different repository. Only uploads signed by that repository set its badge.",
      };
    }
  }

  const repoKey = verification.repository?.toLowerCase() ?? null;
  const statements = [
    env.DB.prepare(
      `INSERT INTO reports (id, server_slug, server_version, result, scenarios_json, created_at,
                            repository, verified, verification_reason, workflow_ref, run_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id,
      report.server.slug,
      report.server.version,
      report.result,
      JSON.stringify(report),
      createdAt,
      report.repository ?? null,
      verification.verified ? 1 : 0,
      verification.reason,
      verification.workflowRef,
      verification.runId,
    ),
    // Every upload is the server's latest upload. Only a verified one touches the name shown,
    // the repository binding or the badge.
    env.DB.prepare(
      `INSERT INTO servers (slug, display_name, repo_url, latest_report_id) VALUES (?, ?, ?, ?)
       ON CONFLICT (slug) DO UPDATE SET
         display_name = CASE WHEN servers.latest_verified_report_id IS NULL
                                  AND servers.latest_retrysafe_report_id IS NULL
                             THEN excluded.display_name ELSE servers.display_name END,
         latest_report_id = CASE WHEN servers.latest_retrysafe_report_id IS NULL
                                 THEN excluded.latest_report_id ELSE servers.latest_report_id END`,
    ).bind(report.server.slug, report.server.name, null, id),
  ];
  if (verification.verified && repoKey !== null) {
    // Guarded again in SQL, so two first uploads racing from different repositories cannot both
    // bind the slug.
    statements.push(
      env.DB.prepare(
        `UPDATE servers SET repository = ?,
                            repo_url = ?,
                            display_name = ?,
                            latest_verified_report_id = ?
          WHERE slug = ? AND (repository IS NULL OR repository = ?)`,
      ).bind(
        repoKey,
        `https://github.com/${verification.repository}`,
        report.server.name,
        id,
        report.server.slug,
        repoKey,
      ),
    );
  }
  await env.DB.batch(statements);

  if (verification.verified) {
    const settled = await env.DB.prepare(
      "SELECT latest_verified_report_id AS latest, repository FROM servers WHERE slug = ?",
    )
      .bind(report.server.slug)
      .first<{ latest: string | null; repository: string | null }>();
    // Two uploads can land together. The name is then bound to one repository, and the later
    // write decides which upload is the latest verified one. An upload that is no longer the
    // latest is still verified if it was signed by the repository the name is bound to: the
    // two were from the same repository, so the older one is not "tied to a different one".
    const boundToUs = repoKey !== null && settled?.repository?.toLowerCase() === repoKey;
    if (settled?.latest !== id && !boundToUs) {
      // Lost a race for the binding: record that, in the same words as the check above.
      verification = {
        verified: false,
        repository: null,
        workflowRef: null,
        runId: null,
        reason:
          "This server name is already tied to a different repository. Only uploads signed by that repository set its badge.",
      };
      await env.DB.prepare(
        "UPDATE reports SET verified = 0, verification_reason = ?, workflow_ref = NULL, run_id = NULL WHERE id = ?",
      )
        .bind(verification.reason, id)
        .run();
    }
  }

  const base = baseUrl(request, env);
  const slug = encodeURIComponent(report.server.slug);
  return json(
    201,
    {
      id,
      slug: report.server.slug,
      result: report.result,
      created_at: createdAt,
      verified: verification.verified,
      // Present only for an unverified upload: why the badge did not change.
      ...(verification.verified ? {} : { unverified_reason: verification.reason }),
      report_url: `${base}/report/${slug}`,
      badge_url: `${base}/badge/${slug}.svg`,
      json_url: `${base}/v1/reports/${id}`,
    },
    { ...rateHeaders, location: `${base}/v1/reports/${id}` },
  );
}

// ---------------------------------------------------------------- reads

interface LatestRow {
  slug: string;
  display_name: string;
  repo_url: string | null;
  latest_report_id: string | null;
  report_id: string;
  result: string;
  scenarios_json: string;
  created_at: string;
  verified: number;
  verification_reason: string | null;
  repository: string | null;
  workflow_ref: string | null;
  run_id: string | null;
  run_by_retrysafe: number;
  rs_id: string | null;
  rs_result: string | null;
  rs_created_at: string | null;
  rv_id: string | null;
  rv_result: string | null;
  rv_created_at: string | null;
}

/**
 * The report a server's page shows: the one that ran later of its Run by RetrySafe report and its latest
 * GitHub-signed (verified) report (by each report's own run time, not upload time), and, when both exist, a link to the other. With neither, its
 * latest upload (shown with an "Unverified" notice). With `pinnedId`, exactly that report (it must
 * belong to the server). The choice is made from stored data only, so it does not depend on the
 * order uploads arrived in. On a tie the maintainer's signed run is shown.
 */
async function latestFor(env: Env, slug: string, pinnedId?: string): Promise<LatestRow | null> {
  const chosen = pinnedId ?? (await newerRunId(env, slug));
  return env.DB.prepare(
    `SELECT s.slug AS slug, s.display_name AS display_name, s.repo_url AS repo_url,
            s.latest_report_id AS latest_report_id,
            r.id AS report_id, r.result AS result, r.scenarios_json AS scenarios_json,
            r.created_at AS created_at, r.verified AS verified,
            r.verification_reason AS verification_reason, s.repository AS repository,
            r.workflow_ref AS workflow_ref, r.run_id AS run_id,
            r.run_by_retrysafe AS run_by_retrysafe,
            rs.id AS rs_id, rs.result AS rs_result, rs.created_at AS rs_created_at,
            rv.id AS rv_id, rv.result AS rv_result, rv.created_at AS rv_created_at
       FROM servers s
       LEFT JOIN reports rs ON rs.id = s.latest_retrysafe_report_id AND rs.server_slug = s.slug
       LEFT JOIN reports rv ON rv.id = s.latest_verified_report_id AND rv.server_slug = s.slug
       JOIN reports r ON r.id = COALESCE(
              ?,
              CASE WHEN rs.id IS NOT NULL AND rv.id IS NULL THEN rs.id END,
              rv.id,
              s.latest_report_id)
                     AND r.server_slug = s.slug
      WHERE s.slug = ?`,
  )
    .bind(chosen ?? null, slug)
    .first<LatestRow>();
}

/**
 * When a server has both a RetrySafe run and a signed run, the id of the one that RAN later.
 * Each report's own run time (its generated_at) decides, never later than the time it was
 * uploaded (a report cannot claim to have run in the future). A report with no usable run time
 * counts as run when it was uploaded. On a tie the maintainer's signed run wins. Null when the
 * server does not have both, so the caller falls back to its other rules.
 */
async function newerRunId(env: Env, slug: string): Promise<string | null> {
  const r = await env.DB.prepare(
    `SELECT rs.id AS rs_id, rs.created_at AS rs_created,
            json_extract(rs.scenarios_json, '$.generated_at') AS rs_gen,
            rv.id AS rv_id, rv.created_at AS rv_created,
            json_extract(rv.scenarios_json, '$.generated_at') AS rv_gen
       FROM servers s
       JOIN reports rs ON rs.id = s.latest_retrysafe_report_id AND rs.server_slug = s.slug
       JOIN reports rv ON rv.id = s.latest_verified_report_id AND rv.server_slug = s.slug
      WHERE s.slug = ?`,
  )
    .bind(slug)
    .first<{
      rs_id: string;
      rs_created: string;
      rs_gen: unknown;
      rv_id: string;
      rv_created: string;
      rv_gen: unknown;
    }>();
  if (!r) return null;
  if (r.rs_id === r.rv_id) return r.rv_id;
  return ranAt(r.rs_gen, r.rs_created) > ranAt(r.rv_gen, r.rv_created) ? r.rs_id : r.rv_id;
}

/** A report's run time in ms: its own generated_at, capped at its upload time; else the upload time. */
function ranAt(generated: unknown, uploaded: string): number {
  const up = Date.parse(uploaded);
  const gen = typeof generated === "string" ? Date.parse(generated) : Number.NaN;
  if (Number.isNaN(gen)) return up;
  return Number.isNaN(up) ? gen : Math.min(gen, up);
}

function parseStored(text: string): StoredReport | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as StoredReport) : null;
  } catch {
    return null;
  }
}

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

async function reportPage(request: Request, env: Env, rawSlug: string): Promise<Response> {
  const slug = decodeSegment(rawSlug);
  if (slug === null || !SLUG_PATTERN.test(slug)) {
    return html(404, renderNotFoundPage(), "public, max-age=60");
  }
  // `?r=<report id>` pins the page to exactly that report, whatever was uploaded since. The report
  // article and /results link this way.
  const pin = new URL(request.url).searchParams.get("r");
  if (pin !== null && !REPORT_ID.test(pin)) {
    return html(404, renderNotFoundPage(), "public, max-age=60");
  }
  const row = await latestFor(env, slug, pin ?? undefined);
  const report = row ? parseStored(row.scenarios_json) : null;
  if (!row || !report) return html(404, renderNotFoundPage(), "public, max-age=60");

  // The page shows the verified report. If a newer upload arrived that is not verified, say so.
  let newerUnverified: NewerUnverified | null = null;
  if (
    pin === null &&
    row.verified === 1 &&
    row.latest_report_id &&
    row.latest_report_id !== row.report_id
  ) {
    const newer = await env.DB.prepare(
      `SELECT id, result, created_at, verification_reason FROM reports WHERE id = ? AND verified = 0`,
    )
      .bind(row.latest_report_id)
      .first<{
        id: string;
        result: string;
        created_at: string;
        verification_reason: string | null;
      }>();
    if (newer && (VERDICTS as readonly string[]).includes(newer.result)) {
      newerUnverified = {
        reportId: newer.id,
        result: newer.result as Verdict,
        createdAt: newer.created_at,
        reason: newer.verification_reason,
      };
    }
  }
  const runByRetrySafe = row.run_by_retrysafe === 1;
  // When the server has both a RetrySafe run and a maintainer's signed run, the unpinned page shows
  // the newer one and links to the other.
  let otherRun: OtherRun | null = null;
  if (pin === null && row.rs_id && row.rv_id && row.rs_id !== row.rv_id) {
    const shownIsRetrySafe = row.report_id === row.rs_id;
    const id = shownIsRetrySafe ? row.rv_id : row.rs_id;
    const result = shownIsRetrySafe ? row.rv_result : row.rs_result;
    const at = shownIsRetrySafe ? row.rv_created_at : row.rs_created_at;
    if (at && (VERDICTS as readonly string[]).includes(result ?? "")) {
      otherRun = {
        kind: shownIsRetrySafe ? "signed" : "retrysafe",
        reportId: id,
        result: result as Verdict,
        createdAt: at,
      };
    }
  }
  const verification: VerificationInfo = runByRetrySafe
    ? {
        verified: false,
        runByRetrySafe: true,
        reason: null,
        repository: null,
        workflowRef: null,
        runId: null,
      }
    : row.verified === 1
      ? {
          verified: true,
          reason: null,
          repository: row.repository,
          workflowRef: row.workflow_ref,
          runId: row.run_id,
        }
      : {
          verified: false,
          reason: row.verification_reason,
          repository: null,
          workflowRef: null,
          runId: null,
        };
  return html(
    200,
    renderReportPage({
      report,
      verification,
      newerUnverified,
      otherRun,
      reportId: row.report_id,
      createdAt: row.created_at,
      // A pinned page names the server as that report did. A Run by RetrySafe page has no source link.
      displayName: pin === null && !runByRetrySafe ? row.display_name : report.server.name,
      repoUrl: runByRetrySafe ? null : row.repo_url,
      baseUrl: baseUrl(request, env),
      reportPublished: reportPublished(env),
    }),
    "public, max-age=60, s-maxage=60",
  );
}

async function badge(request: Request, env: Env, rawSlug: string): Promise<Response> {
  const slug = decodeSegment(rawSlug);
  if (slug === null || !SLUG_PATTERN.test(slug)) {
    return new Response("Not found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", ...SECURITY_HEADERS },
    });
  }
  // The badge reflects the latest VERIFIED upload only. A server with uploads but none verified
  // says "not verified"; a server nobody has uploaded for gets the grey "untested" badge, not a
  // broken image.
  const row = await env.DB.prepare(
    `SELECT s.latest_verified_report_id AS verified_id, r.result AS result
       FROM servers s LEFT JOIN reports r ON r.id = s.latest_verified_report_id
      WHERE s.slug = ?`,
  )
    .bind(slug)
    .first<{ verified_id: string | null; result: string | null }>();
  let state: BadgeState;
  if (!row) state = "untested";
  else if (row.verified_id === null) state = "unverified";
  else {
    const verdict: Verdict | null = (VERDICTS as readonly string[]).includes(row.result ?? "")
      ? (row.result as Verdict)
      : null;
    state = verdictToBadgeState(verdict);
  }
  const etag = `"${state}-${row?.verified_id ?? "none"}"`;
  const headers: Record<string, string> = {
    "content-type": "image/svg+xml; charset=utf-8",
    "cache-control": row
      ? "public, max-age=300, s-maxage=300, stale-while-revalidate=600"
      : "public, max-age=60, s-maxage=60",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    etag,
    ...SECURITY_HEADERS,
  };
  if (request.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(renderBadge(state), { status: 200, headers });
}

// ---------------------------------------------------------------- home, article, index

function reportPublished(env: Env): boolean {
  return env.REPORT_PUBLISHED === "true";
}

interface IndexRow {
  slug: string;
  display_name: string;
  server_version: string;
  result: string;
  created_at: string;
  report_id: string;
}

const INDEX_LIMIT = 500;

async function resultsIndex(request: Request, env: Env): Promise<Response> {
  // Only the report's own results: servers with a Run by RetrySafe report, each pinned to that
  // report by id. Uploads by others are not listed here (each is still at /report/<name>).
  const { results } = await env.DB.prepare(
    `SELECT s.slug AS slug, COALESCE(json_extract(r.scenarios_json, '$.server.name'), s.display_name) AS display_name,
            r.id AS report_id,
            r.server_version AS server_version, r.result AS result, r.created_at AS created_at
       FROM servers s
       JOIN reports r ON r.id = s.latest_retrysafe_report_id AND r.server_slug = s.slug
      WHERE r.run_by_retrysafe = 1
      ORDER BY display_name COLLATE NOCASE, s.slug
      LIMIT ${INDEX_LIMIT}`,
  ).all<IndexRow>();
  const rows: ResultRow[] = results.map((row) => ({
    slug: row.slug,
    displayName: row.display_name,
    version: row.server_version,
    result: (VERDICTS as readonly string[]).includes(row.result) ? (row.result as Verdict) : null,
    verified: false,
    runByRetrySafe: true,
    reportId: row.report_id,
    createdAt: row.created_at,
  }));
  return html(
    200,
    renderResultsIndex(rows, { baseUrl: baseUrl(request, env) }),
    "public, max-age=300, s-maxage=300",
  );
}

async function reportJson(env: Env, rawId: string): Promise<Response> {
  const id = decodeSegment(rawId);
  if (id === null || !REPORT_ID.test(id)) {
    return errorResponse(404, "not_found", "No such report.");
  }
  const row = await env.DB.prepare(
    `SELECT id, server_slug, server_version, result, scenarios_json, created_at,
            verified, verification_reason, workflow_ref, run_id, run_by_retrysafe
       FROM reports WHERE id = ?`,
  )
    .bind(id)
    .first<{
      id: string;
      server_slug: string;
      server_version: string;
      result: string;
      scenarios_json: string;
      created_at: string;
      verified: number;
      verification_reason: string | null;
      workflow_ref: string | null;
      run_id: string | null;
      run_by_retrysafe: number;
    }>();
  const report = row ? parseStored(row.scenarios_json) : null;
  if (!row || !report) return errorResponse(404, "not_found", "No such report.");
  return json(
    200,
    {
      id: row.id,
      server_slug: row.server_slug,
      server_version: row.server_version,
      result: row.result,
      created_at: row.created_at,
      // Whether a GitHub Actions run in the server's own repository signed this upload.
      verified: row.verified === 1,
      // Whether RetrySafe ran this test itself and uploaded it with its own report key.
      run_by_retrysafe: row.run_by_retrysafe === 1,
      ...(row.verified === 1
        ? { workflow_ref: row.workflow_ref, run_id: row.run_id }
        : row.run_by_retrysafe === 1
          ? {}
          : { unverified_reason: row.verification_reason }),
      report,
    },
    {
      // Reports never change after ingest.
      "cache-control": "public, max-age=3600, s-maxage=3600",
      "access-control-allow-origin": "*",
    },
  );
}

// ---------------------------------------------------------------- router

function methodNotAllowed(allow: string): Response {
  return errorResponse(405, "method_not_allowed", `Use ${allow}.`, undefined, { allow });
}

export async function handleRequest(
  request: Request,
  env: Env,
  options: HandlerOptions = {},
): Promise<Response> {
  const now = options.now ?? Date.now;
  const { pathname } = new URL(request.url);
  const method = request.method.toUpperCase();
  const isRead = method === "GET" || method === "HEAD";

  try {
    let response: Response | null = null;

    if (pathname === "/") {
      response = isRead
        ? html(
            200,
            renderHomePage({
              reportPublished: reportPublished(env),
              baseUrl: baseUrl(request, env),
            }),
            "public, max-age=300, s-maxage=300",
          )
        : methodNotAllowed("GET, HEAD");
    } else if (reportPublished(env) && pathname === ARTICLE_PATH) {
      response = isRead
        ? html(
            200,
            renderArticlePage(options.article ?? PLACEHOLDER_ARTICLE, {
              baseUrl: baseUrl(request, env),
            }),
            "public, max-age=300, s-maxage=300",
          )
        : methodNotAllowed("GET, HEAD");
    } else if (reportPublished(env) && pathname === RESULTS_PATH) {
      response = isRead ? await resultsIndex(request, env) : methodNotAllowed("GET, HEAD");
    } else if (
      reportPublished(env) &&
      options.reportAssets !== undefined &&
      Object.hasOwn(options.reportAssets, pathname)
    ) {
      const asset = options.reportAssets[pathname];
      response =
        isRead && asset !== undefined
          ? assetResponse(pathname, asset)
          : methodNotAllowed("GET, HEAD");
    } else if (isAssetPath(pathname)) {
      response = isRead ? serveAsset(pathname) : methodNotAllowed("GET, HEAD");
    } else if (pathname === "/v1/reports") {
      response =
        method === "POST"
          ? await ingest(request, env, now(), options.jwks ?? defaultJwksSource())
          : methodNotAllowed("POST");
    } else if (pathname.startsWith("/v1/reports/")) {
      response = isRead
        ? await reportJson(env, pathname.slice("/v1/reports/".length))
        : methodNotAllowed("GET, HEAD");
    } else if (pathname.startsWith("/report/")) {
      response = isRead
        ? await reportPage(request, env, pathname.slice("/report/".length))
        : methodNotAllowed("GET, HEAD");
    } else if (pathname.startsWith("/badge/") && pathname.endsWith(".svg")) {
      response = isRead
        ? await badge(request, env, pathname.slice("/badge/".length, -".svg".length))
        : methodNotAllowed("GET, HEAD");
    }

    if (response === null) return errorResponse(404, "not_found", "Nothing here.");
    // HEAD gets the same status and headers as GET, with no body.
    if (method === "HEAD") {
      return new Response(null, { status: response.status, headers: response.headers });
    }
    return response;
  } catch (error) {
    // Never echo internals, request data or stack traces to the caller.
    console.error("store error", error instanceof Error ? error.name : "unknown");
    return errorResponse(500, "internal_error", "Something went wrong on our side.");
  }
}
