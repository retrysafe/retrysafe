/**
 * The environment the server under test gets.
 *
 * `retrysafe test` must not hand your shell to a program it is about to hit with lost replies
 * and repeats. A provider key exported in your shell would be used for real calls. So the
 * server starts with a short allow-list of harmless variables, the harness's own variables, and
 * whatever you add on purpose (`--env NAME=VALUE`, `--pass-env NAME`).
 *
 * A value that looks like a live provider key is refused, whichever way it arrived. Keys with
 * no live marker (a Resend key, for one) cannot be told apart from a test key, so for those the
 * run goes ahead with a warning.
 *
 * The home folder is not handed over either. Credential files live there (~/.aws/credentials,
 * ~/.kube/config, ~/.npmrc, ~/.config/gh, ~/.docker/config.json), and a server that reads them
 * would make real calls with real credentials. By default HOME points at an empty folder that
 * the run deletes afterwards. Only package cache locations are passed on, so that npx, uvx and
 * pip still find what they already downloaded. `--keep-home` opts out.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, win32 } from "node:path";

/**
 * Variables copied from the user's environment when they are set. HOME is on the list but is
 * only copied with `--keep-home`; by default HOME is replaced by an empty folder.
 */
export const ALLOWED_ENV_NAMES: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SHELL",
  "TERM",
];
/**
 * Proxy and certificate settings, passed on by default when they are set. Behind an office proxy,
 * an inner `npx` or `uvx` cannot reach the package registry without them. They hold addresses and
 * file paths, not provider keys. A proxy address may carry a login (`user:pass@host`); such a
 * value is NOT passed by default (see `carriesLogin`). The user can pass it with `--pass-env NAME`.
 * The live-key check reads every value like any other. A value of a live key shape
 * is refused, and the message names the variable and says it was passed on by default.
 * Names are matched exactly, and on Windows without regard to case.
 */
export const PROXY_ENV_NAMES: readonly string[] = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "npm_config_proxy",
  "npm_config_https_proxy",
  "npm_config_noproxy",
  "npm_config_cafile",
  "NPM_CONFIG_PROXY",
  "NPM_CONFIG_HTTPS_PROXY",
  "NPM_CONFIG_NOPROXY",
  "NPM_CONFIG_CAFILE",
];

/**
 * Does this proxy setting hold a user name or password (`http://user:pass@host`, `user@host`)?
 * Only proxy address variables are asked: NO_PROXY is a list of hosts, and certificate settings
 * are file paths.
 */
export function carriesLogin(name: string, value: string): boolean {
  if (!/proxy/i.test(name) || /no_?proxy/i.test(name)) return false;
  const rest = value.replace(/^\s*[A-Za-z][A-Za-z0-9+.-]*:\/\//, "");
  const authority = rest.split(/[/?#]/, 1)[0] ?? "";
  return authority.includes("@");
}

/** One plain line for a proxy setting left out because it carries a login. Never holds the value. */
export function proxyOmissionNotice(names: readonly string[]): string {
  const list = names.join(", ");
  return `${list} ${names.length === 1 ? "was" : "were"} not passed because ${names.length === 1 ? "it contains" : "they contain"} a user name or password; use --pass-env ${names.join(" --pass-env ")} to pass ${names.length === 1 ? "it" : "them"}.`;
}

/** Every variable whose name starts with this is allowed too (LC_ALL, LC_CTYPE, ...). */
export const ALLOWED_ENV_PREFIX = "LC_";
/** Added to the allow-list on Windows only. */
export const ALLOWED_ENV_NAMES_WINDOWS: readonly string[] = [
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
];

/** A key name that suggests a credential. Used only to decide whether to warn. */
const CREDENTIAL_NAME = /KEY|TOKEN|SECRET|PASSWORD|AUTH/i;
/**
 * A name that points at a credentials file rather than holding a key: GOOGLE_APPLICATION_CREDENTIALS,
 * AWS_SHARED_CREDENTIALS_FILE, or a name that ends in _FILE and also mentions a key, secret,
 * token, credential or auth. A path is not a key shape, so it is warned about, not refused.
 */
const CREDENTIAL_FILE_NAME = /CREDENTIALS|(?=.*(?:KEY|SECRET|TOKEN|CREDENTIAL|AUTH)).*_FILE$/i;
const VALID_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface LiveMarker {
  readonly kind: string;
  readonly test: RegExp;
  /** The provider has no test form of this credential: every one is live. */
  readonly noTestTokens: boolean;
}

/** The characters after a prefix in the newer markers. A long run, so "napi_build" is not a token. */
const BODY = "[A-Za-z0-9_+/=-]{16,}";

/**
 * Credential shapes that are refused outright. GitHub, Slack, GitLab, npm and the providers
 * further down have no test tokens, so any value of these shapes is live. The left edge check
 * keeps an ordinary word that happens to contain "ghs_" from matching. The newer markers also
 * need a long body after the prefix, so a file name such as "napi_build" is not mistaken for a
 * token.
 */
const LIVE_MARKERS: readonly LiveMarker[] = [
  { kind: "live Stripe key", test: /(?:sk|rk|pk)_live_/, noTestTokens: false },
  // ghp_ personal, gho_ OAuth, ghu_ app user, ghs_ app installation (the token every GitHub
  // Actions job gets), ghr_ refresh, github_pat_ fine-grained personal.
  { kind: "GitHub token", test: /(?<![A-Za-z0-9])gh[pousr]_|github_pat_/, noTestTokens: true },
  // xoxb- bot, xoxp- user, xoxa- app, xoxr- refresh, xoxs- session, xoxe- rotating, xoxc- client,
  // xoxd- cookie, xapp- app-level.
  { kind: "Slack token", test: /(?<![A-Za-z0-9])(?:xox[bparsecd]-|xapp-)/, noTestTokens: true },
  // GitLab's own token-prefix table (docs.gitlab.com/security/tokens): glpat- personal, project,
  // group and impersonation, gloas- OAuth application secret, gldt- deploy, glrt- and glrtr-
  // runner, glcbt- CI job, glptt- trigger, glft- feed, glimt- incoming mail, glagent- Kubernetes
  // agent, glwt- workspace, glsoat- SCIM, glffct- feature flags client.
  {
    kind: "GitLab token",
    test: /(?<![A-Za-z0-9])gl(?:pat|oas|dt|rtr?|cbt|ptt|ft|imt|agent|wt|soat|ffct)-/,
    noTestTokens: true,
  },
  { kind: "npm token", test: /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}/, noTestTokens: true },
  // The providers below have no test mode, and each one's own documentation shows the prefix.
  // DigitalOcean (docs.digitalocean.com/notes/2022/api-token-format): dop_v1_ personal access
  // token, doo_v1_ OAuth access token, dor_v1_ OAuth refresh token.
  {
    kind: "DigitalOcean token",
    test: new RegExp(`(?<![A-Za-z0-9])do[opr]_v1_${BODY}`),
    noTestTokens: true,
  },
  // Notion's guide "Create a Notion integration" (developers.notion.com) shows
  // NOTION_API_KEY=ntn_***. The older `secret_` prefix is left out: it is too generic.
  { kind: "Notion token", test: new RegExp(`(?<![A-Za-z0-9])ntn_${BODY}`), noTestTokens: true },
  // Sentry's token formats page (docs.sentry.io/security-legal-pii/security/token-formats):
  // sntrys_ organization auth token, sntryu_ personal auth token.
  {
    kind: "Sentry token",
    test: new RegExp(`(?<![A-Za-z0-9])sntry[su]_${BODY}`),
    noTestTokens: true,
  },
  // Neon's API reference (neon.com/docs/reference/api/api-keys) shows keys that start napi_.
  { kind: "Neon API key", test: new RegExp(`(?<![A-Za-z0-9])napi_${BODY}`), noTestTokens: true },
  // Supabase's CLI reference (supabase.com/docs/reference/cli/supabase-login) shows personal
  // access tokens as sbp_; its access-token guide documents scoped ones as sbp_fc.
  {
    kind: "Supabase access token",
    test: new RegExp(`(?<![A-Za-z0-9])sbp_${BODY}`),
    noTestTokens: true,
  },
  // Supabase's API keys guide (supabase.com/docs/guides/getting-started/api-keys) lists secret
  // keys as sb_secret_..., for backend use with full access to the project's data. Self-hosting
  // docs give sb_secret_<22 characters>_<8 character checksum>.
  {
    kind: "Supabase secret key",
    test: new RegExp(`(?<![A-Za-z0-9])sb_secret_${BODY}`),
    noTestTokens: true,
  },
  // Grafana's service-account guide (grafana.com/docs/grafana/latest/administration/
  // service-accounts) shows tokens that start glsa_.
  {
    kind: "Grafana service account token",
    test: new RegExp(`(?<![A-Za-z0-9])glsa_${BODY}`),
    noTestTokens: true,
  },
  // Left out, because no page of the provider's own could be found that shows the prefix:
  // Linear lin_api_, Grafana Cloud glc_, HubSpot pat-na1- and pat-eu1-. Only third-party secret
  // scanners document those.
];

const AWS_ACCESS_KEY_ID = /(?:AKIA|ASIA)[0-9A-Z]{16}/g;
/**
 * Text that suggests the secret half of an AWS credential: a name with "secret", "token",
 * "password" or "credential" in it (an environment variable, a flag, a JSON key), or a
 * 40-character base64-looking run, which is what an AWS secret access key looks like. An AWS
 * access key id is not secret by itself, so one is refused only when something like this sits
 * next to it, in the environment, the start command or the tool arguments, taken together.
 */
const AWS_COMPANION_NAME = /secret|token|passw|credential/i;
const AWS_SECRET_SHAPE = /(?<![A-Za-z0-9/+])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/;

/** Access key ids in `text`. AWS's own documented examples (they end in EXAMPLE) are no keys. */
function awsKeyIds(text: string): string[] {
  return (text.match(AWS_ACCESS_KEY_ID) ?? []).filter((id) => !id.endsWith("EXAMPLE"));
}

export interface LiveKeyFinding {
  /** The variable's name, or "word N", or the tool argument's path. Never a value. */
  readonly variable: string;
  /** What it looks like, in words. */
  readonly kind: string;
  /** True when the provider has no test form of this credential. */
  readonly noTestTokens?: boolean;
  /** Set when the key was in the server's start command: where it was, never what it was. */
  readonly argument?: { readonly position: number; readonly flag?: string };
  /** Set when the key was in the tool arguments: the JSON path, such as args.api_key. */
  readonly toolArgument?: { readonly path: string };
  /** Extra plain words for the refusal message. */
  readonly note?: string;
  /**
   * Set when the tool-arguments check could not finish looking, so it refuses rather than let
   * the value through: the JSON was deeper than the limit, or one string had more long runs
   * than are decoded.
   */
  readonly unreadable?: "depth" | "runs";
}

/**
 * Other forms of one string that could hide a key: the percent-decoded text, and the text of
 * any long base64 run in it (a `Basic` authorization header is base64 of `key:`). Used for the
 * environment, the start command and the tool arguments alike, only to look for the shapes in
 * LIVE_MARKERS. Nothing here is ever printed.
 */
export function stringViews(text: string): string[] {
  return stringViewsChecked(text).views;
}

/** The deepest JSON level the tool-arguments check reads. Deeper than this, the run is refused. */
export const MAX_TOOL_ARGS_DEPTH = 40;
/** How many long base64-looking runs of one string are decoded. More than this, the run is refused. */
export const MAX_RUNS_PER_STRING = 64;

/** Like `stringViews`, and says whether runs were left undecoded because there were too many. */
export function stringViewsChecked(text: string): { views: string[]; truncated: boolean } {
  const views = [text];
  if (text.includes("%")) {
    try {
      views.push(decodeURIComponent(text));
    } catch {
      // Not valid percent-encoding. The raw text is already checked.
    }
  }
  const runs = text.match(/[A-Za-z0-9+/_-]{16,}={0,2}/g) ?? [];
  for (const run of runs.slice(0, MAX_RUNS_PER_STRING)) {
    const decoded = Buffer.from(run.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString(
      "latin1",
    );
    // Random bytes cannot hold a key shape, so only text is worth checking.
    if (/^[\x20-\x7e]+$/.test(decoded)) views.push(decoded);
  }
  return { views, truncated: runs.length > MAX_RUNS_PER_STRING };
}

/** A name that is safe to print: plain characters, short, and not itself a key shape. */
function printableName(raw: string, pattern: RegExp): string | undefined {
  if (!pattern.test(raw)) return undefined;
  if (LIVE_MARKERS.some((marker) => marker.test.test(raw))) return undefined;
  return awsKeyIds(raw).length > 0 ? undefined : raw;
}

/** A flag name that is safe to print. */
function printableFlag(raw: string): string | undefined {
  return printableName(raw, /^-{1,2}[A-Za-z][A-Za-z0-9_.-]{0,39}$/);
}

/** Where a value came from. */
type Place =
  | { readonly kind: "variable"; readonly name: string }
  | { readonly kind: "word"; readonly position: number; readonly flag?: string }
  | { readonly kind: "toolArgument"; readonly path: string };

/** One string the server or the tool gets, with the name it goes by (if it has one). */
interface Source {
  readonly place: Place;
  /** The variable or JSON key it is under. Empty for a word of the start command. */
  readonly name: string;
  /** Empty for a key with no string under it: the name still counts as a companion. */
  readonly value: string;
  /** Set on a stand-in for JSON nested deeper than the check reads. */
  readonly unreadable?: "depth";
}

/** What `findLiveKeyIn` looks at: everything the server, and then the tool, would be given. */
export interface LiveKeyInputs {
  /** The final environment of the server. */
  readonly env?: Readonly<Record<string, string>>;
  /** The start command and its arguments. */
  readonly command?: string;
  readonly args?: readonly string[];
  /**
   * Values sent to a tool on every call (`--args`, a compensation). Every string anywhere in
   * them is checked. `root` is the first part of the path in a refusal, such as "args".
   */
  readonly toolArgs?: ReadonlyArray<{ readonly root: string; readonly value: unknown }>;
  /**
   * Variables in `env` that the tool itself copied from the user's environment or set, not the
   * user on purpose: PATH, TMPDIR, the language settings, the empty home, the package caches.
   * They hold folders and settings, and a folder path can be 40 characters of letters, digits and
   * slashes, so their values are never read as an AWS secret. Their names still count.
   */
  readonly folderVariables?: ReadonlySet<string>;
}

function pathSegment(key: string): string {
  return printableName(key, /^[A-Za-z0-9_-]{1,40}$/) ?? "<key>";
}

function walkToolArgs(value: unknown, path: string, name: string, out: Source[], depth: number) {
  if (depth > MAX_TOOL_ARGS_DEPTH) {
    // Do not skip what cannot be read: say so, and the run is refused.
    out.push({ place: { kind: "toolArgument", path }, name, value: "", unreadable: "depth" });
    return;
  }
  if (typeof value === "string") {
    out.push({ place: { kind: "toolArgument", path }, name, value });
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => {
      walkToolArgs(item, `${path}[${index}]`, name, out, depth + 1);
    });
  } else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      const child = `${path}.${pathSegment(key)}`;
      out.push({ place: { kind: "toolArgument", path: child }, name: key, value: "" });
      walkToolArgs(item, child, key, out, depth + 1);
    }
  }
}

function sourcesOf(input: LiveKeyInputs): Source[] {
  const out: Source[] = [];
  const env = input.env ?? {};
  for (const name of Object.keys(env).sort()) {
    out.push({ place: { kind: "variable", name }, name, value: env[name] ?? "" });
  }
  if (input.command !== undefined) {
    const words = [input.command, ...(input.args ?? [])];
    words.forEach((word, index) => {
      const prior = index > 0 ? (words[index - 1] ?? "") : "";
      const equals = word.startsWith("-") ? word.indexOf("=") : -1;
      const flag = printableFlag(equals > 0 ? word.slice(0, equals) : prior);
      out.push({
        place: { kind: "word", position: index + 1, ...(flag === undefined ? {} : { flag }) },
        name: "",
        value: word,
      });
    });
  }
  for (const { root, value } of input.toolArgs ?? []) walkToolArgs(value, root, "", out, 0);
  return out;
}

function finding(
  source: Source,
  kind: string,
  noTestTokens: boolean,
  note?: string,
): LiveKeyFinding {
  const extra = note === undefined ? {} : { note };
  switch (source.place.kind) {
    case "variable":
      return { variable: source.place.name, kind, noTestTokens, ...extra };
    case "word":
      return {
        variable: `word ${source.place.position}`,
        kind,
        noTestTokens,
        argument: {
          position: source.place.position,
          ...(source.place.flag === undefined ? {} : { flag: source.place.flag }),
        },
        ...extra,
      };
    case "toolArgument":
      return {
        variable: source.place.path,
        kind,
        noTestTokens,
        toolArgument: { path: source.place.path },
        ...extra,
      };
  }
}

function unreadableFinding(source: Source, why: "depth" | "runs"): LiveKeyFinding {
  const path = source.place.kind === "toolArgument" ? source.place.path : "";
  // A path 41 levels deep is long and says nothing more than where it starts.
  const shown = why === "depth" ? (path.split(/[.[]/)[0] ?? path) : path;
  return {
    variable: shown,
    kind: "value the check could not finish reading",
    toolArgument: { path: shown },
    unreadable: why,
  };
}

/** Does anything in `sources` look like the secret that goes with the AWS key id in `holder`? */
function hasAwsCompanion(
  sources: readonly Source[],
  holder: Source,
  folderVariables: ReadonlySet<string>,
): boolean {
  return sources.some((source) => {
    const folders = source.place.kind === "variable" && folderVariables.has(source.name);
    const texts = source.value === "" || folders ? [] : stringViews(source.value);
    // The holder's own name is not its companion; the rest of its text can be (a JSON string).
    if (source !== holder && source.name !== "") texts.push(source.name);
    return texts.some((text) => {
      const rest = text.replace(AWS_ACCESS_KEY_ID, "");
      return AWS_COMPANION_NAME.test(rest) || AWS_SECRET_SHAPE.test(rest);
    });
  });
}

const AWS_NOTE =
  "AWS has no test keys, and a key id next to its secret is a live pair, wherever each one is given.";

/**
 * The first place in `input` that holds what looks like a live provider key, or undefined.
 *
 * The same shapes apply to the environment, the words of the start command and every string in
 * the tool arguments, in the forms a key could be hidden in: as is, percent-decoded, and as the
 * text of a base64 run (a `Basic` header). So all of these count: `--api-key=KEY`,
 * `--api-key KEY` (the value is its own word), `Authorization: Bearer KEY`, a `Basic` header,
 * `https://host/mcp?api_key=KEY`, `https://user:KEY@host`, a JSON string with a key in it, and
 * any of those percent-encoded.
 *
 * An AWS access key id counts as live when something that looks like its secret is anywhere in
 * the union of the three. The id and its secret need not be in the same place. Names are
 * reported (a variable, a word position and flag, a JSON path), values never are.
 */
export function findLiveKeyIn(input: LiveKeyInputs): LiveKeyFinding | undefined {
  const sources = sourcesOf(input);
  let unreadable: LiveKeyFinding | undefined;
  for (const source of sources) {
    if (source.unreadable !== undefined) {
      unreadable ??= unreadableFinding(source, "depth");
      continue;
    }
    if (source.value === "") continue;
    const { views, truncated } = stringViewsChecked(source.value);
    if (truncated && source.place.kind === "toolArgument") {
      unreadable ??= unreadableFinding(source, "runs");
    }
    for (const view of views) {
      for (const marker of LIVE_MARKERS) {
        if (marker.test.test(view)) return finding(source, marker.kind, marker.noTestTokens);
      }
    }
  }
  for (const source of sources) {
    if (source.value === "") continue;
    if (stringViews(source.value).some((view) => awsKeyIds(view).length > 0)) {
      if (hasAwsCompanion(sources, source, input.folderVariables ?? new Set())) {
        return finding(source, "AWS access key", false, AWS_NOTE);
      }
    }
  }
  // A key that was found is reported first. If none was found but part of a tool argument
  // could not be read, that is refused too: what was not checked is not known to be safe.
  return unreadable;
}

/**
 * The first variable in `env` whose value looks like a live provider key, or undefined.
 * Names are reported, values never are.
 */
export function findLiveKey(env: Readonly<Record<string, string>>): LiveKeyFinding | undefined {
  return findLiveKeyIn({ env });
}

/**
 * The first word of the server's start command (the command, then each argument, in order)
 * that holds what looks like a live provider key, or undefined. Positions start at 1 for the
 * command itself. The value is never reported.
 */
export function findLiveKeyInCommand(
  command: string,
  args: readonly string[],
): LiveKeyFinding | undefined {
  return findLiveKeyIn({ command, args });
}

function isProxyVariable(name: string): boolean {
  const upper = name.toUpperCase();
  return PROXY_ENV_NAMES.some((known) => known.toUpperCase() === upper);
}

function withArticle(kind: string): string {
  return /^[aeiou]/i.test(kind) ? `an ${kind}` : `a ${kind}`;
}

/**
 * The text printed when a live key is refused. It names the variable, the position of the
 * word in the start command, or the path in the tool arguments, and never the value or any
 * part of it.
 */
export function liveKeyMessage(finding: LiveKeyFinding): string {
  if (finding.unreadable !== undefined && finding.toolArgument !== undefined) {
    const path = finding.toolArgument.path;
    const why =
      finding.unreadable === "depth"
        ? `The tool argument ${path} is nested more than ${MAX_TOOL_ARGS_DEPTH} levels deep, so the check cannot finish looking inside it for a live key.`
        : `The tool argument ${path} is one string with more than ${MAX_RUNS_PER_STRING} long runs of letters and digits, more than the check decodes, so it cannot finish looking inside it for a live key.`;
    return `refusing to start the server. ${why} retrysafe test will not pass on a value it could not check. ${finding.unreadable === "depth" ? "Flatten the JSON in --args" : "Shorten that string"} and run again.`;
  }
  const where =
    finding.toolArgument !== undefined
      ? `The tool argument ${finding.toolArgument.path} (from --args)`
      : finding.argument === undefined
        ? `The variable ${finding.variable}`
        : `Word ${finding.argument.position} of the server command (the command itself is word 1)${finding.argument.flag === undefined ? "" : `, the value of ${finding.argument.flag},`}`;
  const proxyNote = isProxyVariable(finding.variable)
    ? ` ${finding.variable} is a proxy or certificate setting that retrysafe test passes to the server by default, and a proxy address with a login in it is read like any other value. Take the key out of it (or unset ${finding.variable} for this run) and run again.`
    : "";
  const note = finding.note === undefined ? "" : ` ${finding.note}`;
  if (finding.noTestTokens === true) {
    return `refusing to start the server. ${where} holds what looks like ${withArticle(finding.kind)}. This provider has no test tokens, so any token of this shape is live, and retrysafe test only runs against fakes and sandboxes. Point the server at the fake provider (--http-fake) and run again without the token.${proxyNote}`;
  }
  return `refusing to start the server. ${where} holds what looks like ${withArticle(finding.kind)}.${note} retrysafe test only runs against fakes and sandboxes, so it will not pass that to the server. Use a test key, or point the server at the fake provider, and run again.${proxyNote}`;
}

/** A live-looking key was found in the environment the server would get. */
export class LiveKeyRefusedError extends Error {
  readonly variable: string;
  readonly kind: string;

  constructor(finding: LiveKeyFinding) {
    super(liveKeyMessage(finding));
    this.name = "LiveKeyRefusedError";
    this.variable = finding.variable;
    this.kind = finding.kind;
  }
}

/** An `--env` or `--pass-env` option that cannot be used. */
export class ServerEnvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ServerEnvError";
  }
}

/**
 * Which home folder the server under test sees.
 * - `empty`: HOME (and USERPROFILE on Windows) point at `dir`, a fresh empty folder the caller
 *   makes and deletes. The default.
 * - `real`: the user's own HOME is passed on. This is `--keep-home`.
 */
export type ServerHome =
  | { readonly kind: "empty"; readonly dir: string }
  | { readonly kind: "real" };

export interface ServerEnvInput {
  /** The user's environment (normally `process.env`). */
  readonly parent: Readonly<Record<string, string | undefined>>;
  /** Which home folder the server sees. There is no default: say it. */
  readonly home: ServerHome;
  /** Does this path exist? Default `fs.existsSync`. Injectable for tests. */
  readonly exists?: (path: string) => boolean;
  /** `--env NAME=VALUE`, in order. */
  readonly set?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  /** `--pass-env NAME`: copy these from `parent`. */
  readonly pass?: readonly string[];
  /** Variables the harness itself sets (for example the provider state file). */
  readonly harness?: Readonly<Record<string, string>>;
  /** Default `process.platform`. */
  readonly platform?: string;
  /**
   * The server's start command and arguments, and the values sent to a tool on every call.
   * They are not part of the environment, but they are checked with it: a live key is a live
   * key wherever the server or the tool gets it.
   */
  readonly command?: string;
  readonly args?: readonly string[];
  readonly toolArgs?: LiveKeyInputs["toolArgs"];
}

export interface ServerEnv {
  /** The complete environment for the server. Nothing else is inherited. */
  readonly env: Record<string, string>;
  /** Names the user passed on purpose that look like credentials. */
  readonly credentialNames: readonly string[];
  /** Names in `env` the tool copied or set itself, not the user on purpose (see `LiveKeyInputs`). */
  readonly folderVariables: readonly string[];
  /** Proxy settings left out because the value carries a user name or password. Names only. */
  readonly omittedProxyNames: readonly string[];
  /** True when the server can see the user's real home folder (`--keep-home`, or HOME passed on purpose). */
  readonly homeExposed: boolean;
}

/** One line, printed when the server is given the real home folder. */
export const KEEP_HOME_WARNING =
  "warning: the server under test is given your real home folder. It can read credential files there (for example ~/.aws/credentials, ~/.kube/config, ~/.npmrc, ~/.config/gh) and use them for real calls.";

/**
 * Where the user's package caches are, so that npx, uvx and pip find what they already
 * downloaded when the server runs with an empty home folder. Cache folders only: never a
 * config file (no .npmrc, no pip.conf, nothing under ~/.config).
 */
export function packageCacheEnv(
  parent: Readonly<Record<string, string | undefined>>,
  platform: string,
  exists: (path: string) => boolean,
): Record<string, string> {
  const windows = platform === "win32";
  const path = windows ? win32 : { join };
  const realHome = (windows ? (parent.USERPROFILE ?? parent.HOME) : parent.HOME) ?? homedir();
  const localAppData = parent.LOCALAPPDATA ?? path.join(realHome, "AppData", "Local");
  const out: Record<string, string> = {};

  // npm: the folder that holds _cacache. Set even if it does not exist yet: npm makes it.
  out.npm_config_cache =
    parent.npm_config_cache ??
    parent.NPM_CONFIG_CACHE ??
    (windows ? path.join(localAppData, "npm-cache") : path.join(realHome, ".npm"));

  const defaultCache = (tool: "uv" | "pip"): string => {
    if (platform === "darwin") return path.join(realHome, "Library", "Caches", tool);
    if (windows) {
      return tool === "uv"
        ? path.join(localAppData, "uv", "cache")
        : path.join(localAppData, "pip", "Cache");
    }
    return path.join(parent.XDG_CACHE_HOME ?? path.join(realHome, ".cache"), tool);
  };
  const uv = parent.UV_CACHE_DIR ?? defaultCache("uv");
  if (parent.UV_CACHE_DIR !== undefined || exists(uv)) out.UV_CACHE_DIR = uv;
  const pip = parent.PIP_CACHE_DIR ?? defaultCache("pip");
  if (parent.PIP_CACHE_DIR !== undefined || exists(pip)) out.PIP_CACHE_DIR = pip;
  return out;
}

/** Warn about explicitly passed credential-like variables. One line, names only. */
export function credentialWarning(names: readonly string[]): string {
  return `warning: ${names.join(", ")} ${names.length === 1 ? "is" : "are"} passed to the server under test. Real calls may reach the real provider unless the server is pointed at the fake provider.`;
}

/**
 * Build the server's complete environment. Throws `LiveKeyRefusedError` for a live-looking key
 * (explicit or not) and `ServerEnvError` for an option that cannot be used.
 */
export function buildServerEnv(input: ServerEnvInput): ServerEnv {
  const platform = input.platform ?? process.platform;
  const windows = platform === "win32";
  const keepHome = input.home.kind === "real";
  const allowed = new Set(ALLOWED_ENV_NAMES);
  if (windows) for (const name of ALLOWED_ENV_NAMES_WINDOWS) allowed.add(name);
  if (windows && keepHome) allowed.add("USERPROFILE");
  // The real home folder is only passed on with --keep-home.
  if (!keepHome) allowed.delete("HOME");
  const fold = (name: string): string => (windows ? name.toUpperCase() : name);

  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.parent)) {
    if (value === undefined) continue;
    const key = fold(name);
    if (allowed.has(key) || key.startsWith(ALLOWED_ENV_PREFIX)) env[name] = value;
  }
  const proxyNames = new Set(PROXY_ENV_NAMES.map(fold));
  const omittedProxyNames: string[] = [];
  // Left out of the server's environment, but still read by the live-key check below.
  const leftOut: Record<string, string> = {};
  const passByName = new Set(input.pass ?? []);
  for (const [name, value] of Object.entries(input.parent)) {
    if (value === undefined || value === "" || !proxyNames.has(fold(name))) continue;
    if (carriesLogin(name, value) && !passByName.has(name)) {
      omittedProxyNames.push(name);
      leftOut[name] = value;
    } else env[name] = value;
  }
  if (input.home.kind === "empty") {
    const dir = input.home.dir;
    env.HOME = dir;
    if (windows) env.USERPROFILE = dir;
    // npm must not read the user's real ~/.npmrc (it can hold registry tokens). It gets a path
    // inside the empty home, where there is no file. The cache location is passed separately.
    env.npm_config_userconfig = (windows ? win32 : { join }).join(dir, ".npmrc");
    Object.assign(env, packageCacheEnv(input.parent, platform, input.exists ?? existsSync));
  }

  const explicit: Record<string, string> = {};
  for (const { name, value } of input.set ?? []) {
    if (!VALID_NAME.test(name)) {
      throw new ServerEnvError(`--env needs NAME=VALUE with a plain variable name, got "${name}".`);
    }
    explicit[name] = value;
  }
  for (const name of input.pass ?? []) {
    if (!VALID_NAME.test(name)) {
      throw new ServerEnvError(`--pass-env needs a plain variable name, got "${name}".`);
    }
    const value = input.parent[name];
    if (value === undefined) {
      throw new ServerEnvError(
        `--pass-env ${name}: ${name} is not set in your environment, so there is nothing to pass.`,
      );
    }
    explicit[name] = value;
  }
  const folderVariables = new Set(Object.keys(env));
  for (const name of [...Object.keys(explicit), ...Object.keys(input.harness ?? {})]) {
    folderVariables.delete(name);
  }
  Object.assign(env, explicit, input.harness ?? {});
  // The refusal comes before anything is started. It looks at the final environment, the start
  // command and the tool arguments together, so an AWS key id in one and its secret in another
  // is still seen.
  const finding = findLiveKeyIn({
    env: { ...leftOut, ...env },
    folderVariables,
    ...(input.command === undefined ? {} : { command: input.command, args: input.args ?? [] }),
    ...(input.toolArgs === undefined ? {} : { toolArgs: input.toolArgs }),
  });
  if (finding !== undefined) throw new LiveKeyRefusedError(finding);

  const realHome =
    (windows ? (input.parent.USERPROFILE ?? input.parent.HOME) : input.parent.HOME) ?? "";
  const passedOnPurpose = ["HOME", "USERPROFILE"].some(
    (name) => realHome !== "" && explicit[name] === realHome,
  );
  return {
    env,
    credentialNames: Object.keys(explicit).filter(
      (name) => CREDENTIAL_NAME.test(name) || CREDENTIAL_FILE_NAME.test(name),
    ),
    folderVariables: [...folderVariables].sort(),
    omittedProxyNames: omittedProxyNames.sort(),
    homeExposed: keepHome || passedOnPurpose,
  };
}
