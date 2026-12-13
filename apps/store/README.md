# @retrysafe/store

The hosted results store: public report pages and README badges for `retrysafe test` results.
A Cloudflare Worker with a D1 database. It runs at https://retrysafe.com.

## What it does

| Endpoint | Behaviour |
|---|---|
| `POST /v1/reports` | Ingests the `report.json` that `retrysafe test` writes, exactly as written. Anonymous is allowed. An `Authorization: Bearer <GitHub Actions identity token>` header can verify the upload (see "Signed uploads"). JSON only, 256 KB cap, strict schema, rate limited per client address when a salt is configured (429 with `Retry-After`). The 201 reply says `verified` and, when false, `unverified_reason`. |
| `GET /report/<slug>` | Public HTML page for a server: the latest verified report (or, if none is verified, the latest upload marked "Unverified: anyone can upload a report under any name"), every scenario per tool, a "reproduce this" command. A newer unverified upload is mentioned, not shown as the result. |
| `GET /badge/<slug>.svg` | Badge for the latest VERIFIED upload, in three verdict states: "RetrySafe: safe on lost response", "RetrySafe: duplicates on lost response", "RetrySafe: untested". A server with uploads but none verified gets the grey "RetrySafe: not verified". A server nobody has uploaded for gets the "untested" badge, cached 1 minute. Others are cached 5 minutes. The visible badge has no words: the RetrySafe mark (R and S, drawn as paths so GitHub shows them the same as the site does) and one symbol, a tick on seafoam, a cross on red, a question mark on pale blue, or three dots on grey. The exact texts above are the image's `aria-label` and `<title>`. |
| `GET /fonts/<file>.woff2`, `/favicon.svg`, `/favicon.png`, `/favicon-16.png`, `/share/site.png` | The fonts (Hanken Grotesk and Martian Mono, Latin subsets, SIL Open Font License, text at `/fonts/OFL.txt`), the tab icon and the site share image, packed into the Worker from `assets/` by `scripts/build-assets.mjs`. Pages call no other site for fonts or images. |
| `GET /` | The home page: what RetrySafe is, the `npx @retrysafe/cli test` line, and links to GitHub and the limits page. HEAD works too. See "Home page, report article and results index". |
| `GET /report-v1` | The report article. Off unless `REPORT_PUBLISHED` is `true`. |
| `GET /results` | An index of the server result pages. Off unless `REPORT_PUBLISHED` is `true`. |
| `GET /v1/reports/<id>` | The stored record as JSON (the smaller record the store keeps, see below), with `verified` and, when not verified, `unverified_reason`. Reports never change after ingest. |

Tables (`migrations/`): `reports(id, server_slug, server_version, result, scenarios_json, created_at, repository, verified, verification_reason, workflow_ref, run_id)`, `servers(slug, display_name, repo_url, latest_report_id, repository, latest_verified_report_id)`, plus `rate_limits` for the ingest limit. Migration `0003_verified_uploads.sql` adds the verification columns.
`scenarios_json` holds the record the store derives from the validated report (verdicts, per-tool and per-scenario results, one-sentence summaries), not only the scenario list.

## Home page, report article and results index

Three pages, all plain HTML built from the shared look in `src/brand.ts`, with a strict Content-Security-Policy (fonts and images from this site only), no scripts, no cookies and no tracking. The look is light only.

- **Home page, `GET /`.** Two sentences on what RetrySafe is, the line `npx @retrysafe/cli test -- <your server command>`, and links to the GitHub repository and the limits page. Contact is hello@retrysafe.com.
- **Report article, `GET /report-v1`.** One long page of text. The Worker ships with a neutral placeholder ("Example report. This is placeholder text."). The real text is never in the repository.
- **Results index, `GET /results`.** One row per server the store knows: name (linked to its `/report/<slug>` page), version, latest result, whether the upload was verified, and the date. It reads the same row each server page shows. The store keeps no licence for a server, so no page states one.

### The REPORT_PUBLISHED switch

The article and the index are off unless the Worker variable `REPORT_PUBLISHED` is exactly the string `true`. Unset, empty, `false`, `True` or anything else means off. When off, both addresses answer exactly like an address that does not exist (the same 404 and the same body, for any method), and the home page has no report link. Nothing hints they exist. When on, the home page links to both. Set it in the Worker's settings or with `npx wrangler deploy --var REPORT_PUBLISHED:true`. It is not set in `wrangler.toml`, so a plain deploy leaves the report off.

### How the article is built at deploy time

The article is written in Markdown and kept outside the repository. Before deploying, run:

```
node apps/store/scripts/build-article.mjs /path/to/article.md
npx wrangler deploy src/generated/worker.ts
```

The Markdown may carry notes for its writer between a line `<!-- owner-notes -->` and a line `<!-- /owner-notes -->`. The script removes those lines and everything between them, and every other HTML comment (the draft marks its numbers with comments such as `27<!--c:serversTested-->`). It then stops, writes nothing and exits with 1 if the text still says "DRAFT", "for the owner" or "owner ruling", points at a private folder or a file that is not public, or still holds `<!--`.

The script turns the Markdown into safe HTML (headings, paragraphs, lists, tables, links, code, bold and italic; raw HTML is escaped and only https, http, mailto and relative links are kept). The first `# ` heading becomes the page title. It writes two files into `src/generated/`, which git ignores: the article, and a Worker entry that serves it. `wrangler deploy src/generated/worker.ts` deploys that entry. A plain `wrangler deploy` uses `src/worker.ts`, which serves the committed placeholder. To go back to the placeholder, deploy without the generated entry; `node scripts/build-article.mjs --clean` removes the generated files. Run the deploy from `apps/store` (or pass `--config`) so the paths resolve.

## Privacy boundary

The store receives IDs, hashes, states, timestamps, receipt references, reconciliation outcomes and test results. A history upload run inside GitHub Actions also carries a CI marker (the repository, the run number and the commit), on by default; the Action's `history-ci-marker: false` leaves it out. Never secrets, raw arguments or raw responses. The server enforces this itself and does not trust the CLI:

1. A scan of the raw JSON, before the schema, rejects with 422 `privacy_violation`: field names that carry raw call data (`arguments`, `payload`, `response`, `headers`, `token`, and so on), values that look like keys, tokens, private keys, auth headers, card numbers, email addresses, long opaque strings or embedded JSON. Replies name the path and the rule, never the value.
2. A strict schema (`src/schema.ts`) rejects every unknown field at every level. There is no free-form field that could carry a payload; the few text fields are short, single-line and scanned.
3. The "reproduce this" command must be a plain `retrysafe test ...` command with no shell metacharacters.
4. Client addresses are stored only as a salted hash, only for the rate-limit window, and only when `IP_HASH_SALT` is set. With no salt (unset or empty) the store keeps nothing about the client address at all: no hash, no counter, and the per-address limit is off. An unsalted hash of an IP address can be reversed by trying every address, so the store refuses to keep one. Set the salt as a secret before deploying, and put a Cloudflare rate-limiting rule in front of `POST /v1/reports` if you run without one. The Worker does not stay silent about it: with no salt it logs one warning on its first request (`IP_HASH_SALT is not set ... the per-address ingest rate limit is OFF`), once per Worker instance.
5. Every submitted string is HTML-escaped on output, and pages send a strict Content-Security-Policy with no scripts.

## The report format

The store reads what `retrysafe test` writes: format version 1, `docs/report.schema.json`, `docs/report-format.md`. It does not have a second format. `src/schema.ts` validates every field of that shape, refuses unknown fields at every level (422 `invalid_report`), and refuses a report whose verdict its own scenarios contradict.

From the report it derives what the store needs:

- The page address (slug) comes from the server name the server announced, lowercased with anything outside `a-z 0-9 . _ -` turned into a hyphen. A server that announced no usable name (`unknown`) is refused.
- The verdict, the reason, the mode (the server on its own, or with the RetrySafe runtime in front), the protocol version and the time of the run.
- Per tool: the key carrier, the verdict and reason, and each scenario's result with the reporter's one-sentence summary.
- A harness version, if the report carries a `harnessVersion` field. The reporter does not write one today.

It does not keep the per-request trace, the notes, the list of skipped tools, the program name or the tool annotations. They are checked for shape and scanned for secrets, then dropped.

Anyone can upload a report under any server name. Only an upload signed by a GitHub Actions run in the server's own repository sets the badge. See "Signed uploads" and `docs/limits.md`.

## Signed uploads

The GitHub Action (`upload: true`, with `permissions: id-token: write`) asks GitHub for an OpenID Connect identity token whose audience is the store, and sends it as `Authorization: Bearer <token>` with the report. `src/oidc.ts` verifies it with WebCrypto, no JWT library:

1. The header algorithm must be exactly `RS256`. `none`, HS256 and every other algorithm are refused before a key is looked at.
2. The `kid` must name a key in GitHub's key set (`https://token.actions.githubusercontent.com/.well-known/jwks`) and the RS256 signature must verify. The key set is fetched by the Worker, cached for an hour in memory, refetched at most once a minute when a token names an unknown key, and an older copy (up to a day) is used if GitHub cannot be reached. Keys under 2048 bits are ignored.
3. `iss` must be exactly `https://token.actions.githubusercontent.com`. `aud` must equal the store's audience. `exp` is required. `exp`, `nbf` and `iat` are checked with a 60 second clock-skew allowance.
4. The token's `repository` must equal the report's `repository` field, ignoring case.
5. A server name (slug) is tied to a repository by the first verified upload. A later verified upload from another repository is stored, marked unverified, and does not change the badge.

Anything that fails is stored as unverified with a plain reason. The token is never stored, logged or echoed; the store keeps the repository name, workflow ref and run id from a verified token.

The audience is `OIDC_AUDIENCE` when set, otherwise the store's public base URL (`PUBLIC_BASE_URL`, else the request origin) without a trailing slash. The Action asks for the origin of its `store-url`, so with the defaults the two agree and a token made for one store cannot be replayed at another.

## Local development

No Cloudflare account, wrangler or network is needed.

```
pnpm install
pnpm --filter @retrysafe/store typecheck
pnpm test                      # from the repo root; the store tests run in the "unit" project
npx vitest run --project unit apps/store
```

The Worker is written against standard `Request`/`Response` and a small D1 interface (`src/d1.ts`). Tests (`test/`) apply the real SQL files from `migrations/` to an in-memory better-sqlite3 database through a D1-compatible adapter (`test/sqlite-d1.ts`), then call `handleRequest` directly.

Why not `@cloudflare/vitest-pool-workers`: its install tree pulls in an LGPL package (sharp's libvips), which the repo's licence rule forbids.

## What a deploy needs

Do all of this deliberately.

1. A Cloudflare account with the retrysafe.com zone, and an API token scoped to Workers and D1 (`CLOUDFLARE_API_TOKEN`, from `.env`, never committed).
2. Create the database: `npx wrangler d1 create retrysafe-store`. Put the returned ID into `wrangler.toml` in place of `PLACEHOLDER-D1-DATABASE-ID`. The file deliberately holds no account ID.
3. Apply migrations: `npx wrangler d1 migrations apply retrysafe-store --remote`.
4. Set `IP_HASH_SALT` as a secret: `npx wrangler secret put IP_HASH_SALT`. This is a required deploy step. Without it the store keeps no client address data and the per-address limit is off, with only one warning line in the Worker log. Check the log after the first request.
5. Deploy to a preview URL first: `npx wrangler deploy`. Check the four endpoints, then point DNS for retrysafe.com.
6. Confirm `PUBLIC_BASE_URL`, `RATE_LIMIT_MAX` and `RATE_LIMIT_WINDOW_SECONDS` in `wrangler.toml`. `PUBLIC_BASE_URL` is also the audience a signed upload must be made for, unless you set `OIDC_AUDIENCE`. Set one of them to the exact address the GitHub Action will use (`https://retrysafe.com` for the official store). No secret is needed for signed uploads. The Worker makes one outbound `fetch` to GitHub's key set, which needs no binding or key.
7. Consider a Cloudflare rate-limiting rule or WAF in front of `POST /v1/reports` as a second layer; the in-database limit is a fixed window and is not a defence against a large distributed flood.
8. `wrangler` is not a dependency of this package. Run it with `npx` at deploy time, outside the pnpm workspace licence check, and check its licences first.

## Preview deploy (October 15)

A preview copy runs at https://retrysafe-store-preview.retrysafe.workers.dev on Cloudflare's free tier. It is a separate Worker (`retrysafe-store-preview`) with its own D1 database (`retrysafe-store-preview`). It holds neutral data only: reports from RetrySafe's own fake servers, uploaded without a signature, so every badge reads "not verified". Nothing points retrysafe.com at it.

How it was deployed, so it can be repeated:

- Wrangler 4.151.0 was run from a scratch folder outside the repo, installed with `--omit=optional`. That leaves out an LGPL image library that wrangler pulls in optionally and does not need for a deploy. The remaining packages are MIT, Apache-2.0, ISC or CC0.
- The deploy config lives outside the repo too, because it holds the database ID. It is this file's settings with `name = "retrysafe-store-preview"`, the preview database's ID, and `PUBLIC_BASE_URL` set to the preview address.
- Steps: `wrangler d1 create`, `wrangler d1 migrations apply --remote`, `wrangler deploy`, then `wrangler secret put IP_HASH_SALT` with a random value piped in, so it is never printed.
- The API token is read from the env file into the environment for each command, and is never printed.
