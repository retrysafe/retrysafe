/**
 * `retrysafe run --team-profiles`: pulls your team's shared Effect Profiles from the site, with
 * the team key, and lays them over the profiles you gave with `--profile`.
 *
 * - The key comes from the environment (`RETRYSAFE_TEAM_KEY`) only, goes in one request header,
 *   and is never printed or put in an error message.
 * - Nothing local is sent: one GET with the key and no body.
 * - Stricter only, as with community profiles: a team profile can make a provider's handling
 *   stricter, never looser (`mergeStricter`). A team profile with nothing to compare against is
 *   capped at COMMUNITY.
 * - It fails closed. A fetch that fails, a refused key or a profile that is not valid stops the
 *   run with a plain message. It never carries on with looser rules.
 */
import { createHash } from "node:crypto";
import { capToCommunity, mergeStricter, type Profile, parseProfile } from "@retrysafe/profiles";

export const DEFAULT_TEAM_PROFILES_SITE = "https://retrysafe.com";
const MAX_PROFILES = 200;
const MAX_BODY_CHARS = 4_000_000;
/** How long the fetch may take before the run stops. */
export const TEAM_PROFILES_TIMEOUT_MS = 15_000;

export class TeamProfilesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TeamProfilesError";
  }
}

export interface TeamProfile {
  readonly provider: string;
  readonly operation: string;
  /** SHA-256 of the file text, first 16 hex characters. */
  readonly hash: string;
  readonly profile: Profile;
}

export interface FetchedTeamProfiles {
  readonly endpoint: string;
  /** The key's own team, as the site names it. Empty when the site did not say. */
  readonly teamName: string;
  readonly profiles: readonly TeamProfile[];
}

export interface TeamProfilesOptions {
  readonly site?: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch | undefined;
  /** Test hook: the time limit for the fetch, in milliseconds. */
  readonly timeoutMs?: number | undefined;
}

export function teamProfilesEndpoint(options: TeamProfilesOptions): string {
  const raw = (options.site ?? options.env.RETRYSAFE_SITE_URL ?? DEFAULT_TEAM_PROFILES_SITE).trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TeamProfilesError("The site address is not a web address. Nothing was run.");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new TeamProfilesError("The site address must use https. Nothing was run.");
  }
  return `${url.origin}/v1/team-profiles`;
}

export function teamKeyFromEnv(env: Readonly<Record<string, string | undefined>>): string {
  return env.RETRYSAFE_TEAM_KEY?.trim() ?? "";
}

/** Fetches and checks the team's profiles. Throws TeamProfilesError on any problem. */
export async function fetchTeamProfiles(
  options: TeamProfilesOptions,
): Promise<FetchedTeamProfiles> {
  const key = teamKeyFromEnv(options.env);
  if (key === "") {
    throw new TeamProfilesError(
      "Set RETRYSAFE_TEAM_KEY to your team key to use --team-profiles. Nothing was run.",
    );
  }
  const endpoint = teamProfilesEndpoint(options);
  const send = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await send(endpoint, {
      method: "GET",
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      // A redirect could carry the key to another address. Refuse it.
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? TEAM_PROFILES_TIMEOUT_MS),
    });
  } catch (error) {
    const slow =
      error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new TeamProfilesError(
      slow
        ? "The site did not answer in time with your team's profiles. Nothing was run, and no looser rules were used."
        : "Could not reach the site to get your team's profiles. Nothing was run, and no looser rules were used.",
    );
  }
  if (response.status === 401) {
    throw new TeamProfilesError(
      "The site did not accept the team key. Check RETRYSAFE_TEAM_KEY. Nothing was run.",
    );
  }
  if (response.status === 403) {
    throw new TeamProfilesError("Shared profiles need the Team plan or above. Nothing was run.");
  }
  if (!response.ok) {
    throw new TeamProfilesError(
      `The site answered ${response.status} when asked for your team's profiles. Nothing was run.`,
    );
  }
  let body: unknown;
  try {
    const text = await response.text();
    if (text.length > MAX_BODY_CHARS) throw new Error("too big");
    body = JSON.parse(text);
  } catch {
    throw new TeamProfilesError("The site's answer was not readable. Nothing was run.");
  }
  const rawName = (body as { team?: { name?: unknown } } | null)?.team?.name;
  const teamName =
    typeof rawName === "string"
      ? Array.from(rawName, (c) => {
          // C0 controls, DEL and the C1 range (128 to 159), so no terminal escape gets through.
          const code = c.charCodeAt(0);
          return code < 32 || (code >= 127 && code <= 159) ? " " : c;
        })
          .join("")
          .slice(0, 80)
      : "";
  const list = (body as { profiles?: unknown } | null)?.profiles;
  if (!Array.isArray(list) || list.length > MAX_PROFILES) {
    throw new TeamProfilesError("The site's answer was not the expected list. Nothing was run.");
  }
  const profiles: TeamProfile[] = [];
  for (const item of list) {
    const text = (item as { text?: unknown } | null)?.text;
    if (typeof text !== "string") {
      throw new TeamProfilesError("A team profile came without its text. Nothing was run.");
    }
    const parsed = parseProfile(text);
    if (!parsed.ok) {
      const first = parsed.errors[0];
      const name = `${String((item as { provider?: unknown }).provider)}/${String((item as { operation?: unknown }).operation)}`;
      throw new TeamProfilesError(
        `The team profile ${name} is not valid (${first === undefined ? "unknown problem" : `${first.path} ${first.message}`}). Nothing was run.`,
      );
    }
    profiles.push({
      provider: parsed.profile.provider,
      operation: parsed.profile.operation,
      hash: createHash("sha256").update(text).digest("hex").slice(0, 16),
      profile: parsed.profile,
    });
  }
  return { endpoint, teamName, profiles };
}

export interface TeamApplied {
  /** The local profiles with the team's laid over them, by the same keys. */
  readonly profiles: Record<string, Profile>;
  /** Plain lines to show the person. */
  readonly notes: string[];
}

/**
 * Lays each team profile over the local profile for the same provider and operation, stricter
 * values only. Team profiles with no local profile for them are listed as not used.
 */
export function applyTeamProfiles(
  local: Readonly<Record<string, Profile>>,
  team: readonly TeamProfile[],
  /** "provider/operation" names already used on their own with --profile <tool>=team:... */
  usedAlone: ReadonlySet<string> = new Set(),
): TeamApplied {
  const profiles: Record<string, Profile> = { ...local };
  const notes: string[] = [];
  const used = new Set<TeamProfile>();
  for (const [path, base] of Object.entries(local)) {
    const overlay = team.find(
      (t) => t.provider === base.provider && t.operation === base.operation,
    );
    if (overlay === undefined) continue;
    used.add(overlay);
    const merged = mergeStricter(base, overlay.profile);
    profiles[path] = merged.profile;
    notes.push(
      `retrysafe: team profile ${overlay.provider}/${overlay.operation} laid over ${path}${merged.kept.length > 0 ? `; kept your rules where the team's were looser: ${merged.kept.join(", ")}` : ""}`,
    );
  }
  for (const t of team) {
    if (used.has(t) || usedAlone.has(`${t.provider}/${t.operation}`)) continue;
    notes.push(
      `retrysafe: team profile ${t.provider}/${t.operation} not used: no --profile for it (use --profile <tool>=team:${t.provider}/${t.operation})`,
    );
  }
  return { profiles, notes };
}

/** A team profile on its own, with nothing to compare against: COMMUNITY at best. */
export function teamOnlyProfile(
  team: readonly TeamProfile[],
  provider: string,
  operation: string,
): Profile | undefined {
  const found = team.find((t) => t.provider === provider && t.operation === operation);
  return found === undefined ? undefined : capToCommunity(found.profile);
}

/** What a dry run prints: the address, who it is for, and each profile's name and hash. */
export function describeTeamDryRun(
  endpoint: string,
  fetched: FetchedTeamProfiles | undefined,
): string {
  const lines = [
    "retrysafe: dry run, no server was started and nothing was run.",
    `  would fetch: GET ${endpoint}`,
    "  sent: only your team key, in a request header. Nothing from this machine.",
    `  team: ${fetched !== undefined && fetched.teamName !== "" ? fetched.teamName : "the team your key belongs to"}`,
  ];
  if (fetched === undefined) {
    lines.push("  profiles: not fetched (RETRYSAFE_TEAM_KEY is not set)");
  } else if (fetched.profiles.length === 0) {
    lines.push("  profiles: none shared yet");
  } else {
    lines.push(`  profiles: ${fetched.profiles.length}`);
    for (const p of fetched.profiles) {
      lines.push(`    ${p.provider}/${p.operation}  ${p.hash}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
