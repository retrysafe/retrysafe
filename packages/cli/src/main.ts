import { relative, resolve as resolvePath } from "node:path";
import type { Readable, Writable } from "node:stream";
import { defaultLedgerPath } from "@retrysafe/core";
import {
  formatReport,
  loadProfile,
  type Profile,
  type ProfileError,
  type ValidateReport,
  validateCommand,
} from "@retrysafe/profiles";
import {
  LedgerLockedError,
  type McpKeyCarrier,
  startHttpProxy,
  startStdioProxy,
} from "@retrysafe/proxy";
import {
  isHttpRun,
  type ProfileFlag,
  parseHistoryUploadArgs,
  parseOpsListArgs,
  parseOpsResolveArgs,
  parseRunArgs,
  parseRunHttpArgs,
  type RunHttpArgs,
  type TeamFlags,
  UsageError,
} from "./args.js";
import {
  describeHistoryDryRun,
  describeHistoryUpload,
  HistoryUploadError,
  runHistoryUpload,
} from "./history-upload.js";
import { isInteractiveTerminal, opsList, opsResolve } from "./ops.js";
import {
  applyTeamProfiles,
  describeTeamDryRun,
  fetchTeamProfiles,
  type TeamProfile,
  TeamProfilesError,
  teamKeyFromEnv,
  teamOnlyProfile,
  teamProfilesEndpoint,
} from "./team-profiles.js";
import { EXIT_INTERNAL_ERROR, runTestCommand } from "./test-command.js";

export interface CliIo {
  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly stderr: Writable;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Injectable for tests. Default: the current time. */
  readonly now?: () => Date;
  /** Aborting this stops an HTTP proxy, like Ctrl-C does. */
  readonly signal?: AbortSignal;
  /**
   * Injectable for tests: whether a person is at a terminal. Default: true only when both
   * `stdin` and `stdout` are terminals.
   */
  readonly interactive?: boolean;
  /** Injectable for tests: how `history upload` reaches the site. Default: the global fetch. */
  readonly fetch?: typeof fetch;
}

export const HELP = `retrysafe: stop AI agents from repeating real-world actions blindly.

Usage:
  retrysafe test [options] -- <server command> [args...]
      Check whether a server repeats an action when a reply is lost. Starts the server, loses
      replies on purpose, sends the request again, and counts what really happened on a fake
      provider. Writes report.json, report.md and badge.svg. Exit code: 0 safe, 1 an action was
      repeated, 2 a problem with the command line or a live key was refused, 3 could not be
      tested, 4 an unexpected internal error (no verdict; any report.json left in the output
      folder is from an earlier run).

      The harness sees what the fake provider shows, so the server has to write its effects to
      the file named in RETRYSAFE_FAKE_PROVIDER_STATE, or be pointed at the web-API fake
      (--http-fake). A server that does neither comes back untestable. See
      https://retrysafe.com/docs#quick-start

      --tool <name>             Test only this tool (default: every tool that changes something)
      --args <json>             Arguments for --tool, e.g. '{"amount": 500, "currency": "usd"}'
                                A string anywhere in them that looks like a live key is
                                refused like one in the environment (the message names the
                                JSON path, never the value).
      --out <dir>               Where to write the three files (default ./retrysafe-report)
      --through-runtime         Run the same checks with the RetrySafe runtime in front, to
                                show the fix
      --env NAME=VALUE          Give the server one more environment variable. Repeatable.
      --pass-env NAME           Copy one variable from your environment to the server.
                                Repeatable.
                                The server does not get your environment. It gets only PATH,
                                USER, LANG, LC_*, TZ, TMPDIR, TMP, TEMP, SHELL and TERM
                                (on Windows also SYSTEMROOT, COMSPEC, PATHEXT, WINDIR), the
                                variables the harness sets, and what you add with --env and
                                --pass-env. A value that looks like a key from a provider is
                                refused with exit code 2, before anything starts. The shapes:
                                Stripe sk_live_ rk_live_ pk_live_; an AWS access key id next
                                to anything that looks like its secret, wherever each is
                                given; GitHub ghp_ gho_ ghu_ ghs_ ghr_ github_pat_;
                                Slack xoxb- xoxp- xoxa- xoxr- xoxs- xoxe- xoxc- xoxd- xapp-;
                                GitLab glpat- gloas- gldt- glrt- glrtr- glcbt- glptt- glft-
                                glimt- glagent- glwt- glsoat- glffct-; npm npm_ plus 36
                                characters; DigitalOcean dop_v1_ doo_v1_ dor_v1_; Notion
                                ntn_; Sentry sntrys_ sntryu_; Neon napi_; Supabase sbp_ sb_secret_;
                                Grafana glsa_ (each of the last group plus 16 characters).
                                None of those has test tokens, so any token of those shapes
                                is live. The same shapes are refused in the tool arguments
                                (--args), and in the server's start command, in any word of it
                                (--api-key=KEY, --api-key KEY, "Authorization: Bearer KEY", a
                                URL with KEY in its query or as its password, a JSON string,
                                a percent-encoded or Basic-header form of KEY). The message
                                names the word's position, never the key. Other keys cannot
                                be told apart, so passing one prints a warning: point the
                                server at the fake provider.
                                The server also runs in the folder you start the test from.
                                A .env file there is not hidden: a server that loads it gets
                                the keys in it, live ones included. Run retrysafe test from a
                                folder with no live keys in its .env.
      --keep-home               The server does not get your home folder either: HOME (and
                                USERPROFILE on Windows) is a fresh empty folder, deleted after
                                the run, because credential files live there (~/.aws/credentials,
                                ~/.kube/config, ~/.npmrc, ~/.config/gh, ~/.docker/config.json).
                                npm, uv and pip keep working: the server is told where your
                                package caches are (npm_config_cache, UV_CACHE_DIR,
                                PIP_CACHE_DIR), never your config files. --keep-home passes
                                your real HOME instead, with a warning that the server can
                                read credential files there. A launcher that keeps itself in
                                the home folder (pyenv, rbenv, asdf, uv, Volta) may need
                                --pass-env or --keep-home; uv may also download a Python
                                again into the empty home. This is not a sandbox: a server that looks up
                                your home folder by other means can still find it.
      --http-fake <provider>    Watch the server through the web-API fake of this provider
                                (stripe, resend, github, kubernetes, shopify, generic). Write
                                {fake-url} in an --env value to give the server the fake's
                                address, e.g. --env STRIPE_BASE_URL={fake-url}
      --profile <tool>=<file>[:carrier=meta|arg:<name>|none]
                                Use an Effect Profile (YAML) to say where this tool takes its
                                idempotency key, instead of guessing from the tool's input
                                format. Repeatable. The carrier works as for retrysafe run;
                                without it, a profile whose key carrier is a tool argument
                                names that argument. The profile is validated first.
      --upload                  Not available here. Use the GitHub Action for a signed upload and
                                badge: set "upload: true" and the "id-token: write" permission.
                                See https://retrysafe.com/docs#badge

  retrysafe test <url>
      Not available yet.

  retrysafe run [options] -- <server command> [args...]
      Run an MCP server (stdio) behind RetrySafe. Point your agent at this command instead of
      the server. Actions that change things are recorded first, and if a reply is lost they
      are not run a second time until you know whether the first one happened.

      --ledger <path>           Where to keep the record (default: <server id>.db in
                                $XDG_STATE_HOME/retrysafe, or ~/.retrysafe, wherever you start)
      --server-id <id>          A name for this server in the record (default: the command's
                                name and a short hash of the whole command line)
      --profile <tool>=<file>[:carrier=meta|arg:<name>|none]
                                Use an Effect Profile (YAML) for this tool. Repeatable.
                                Add :carrier= to say how the server receives the idempotency
                                key: "meta" if it reads _meta.idempotencyKey, or "arg:<name>"
                                if it takes the key as the tool argument <name> (RetrySafe sets
                                it). With a carrier, a lost reply is recovered by sending the
                                same request again with the same key, but only while the
                                profile says the provider still remembers the key. Without it,
                                a lost reply stays uncertain and nothing is sent again.
                                arg:<name> is checked against the tool's input format when the
                                agent lists the tools: a name the tool does not list is refused
                                with a message, and the tool is then treated as having no
                                carrier. Until the tools are listed, nothing is sent again.
                                meta prints a warning at start: use it only for a server that
                                reads _meta.idempotencyKey.
                                A server can say which argument it takes its key in (the
                                hardened servers do: _meta "com.retrysafe/carrier" =
                                "arg:operation_id"). RetrySafe uses that only to read the
                                agent's operation ID from that argument, never to send a call
                                again: that needs your own :carrier=meta or :carrier=arg:<name>
                                here. How a tool's calls are read is fixed at the first
                                listing that shows the tool and kept in the record. A call
                                before any listing reads "no argument" until that listing. A
                                later change in the server's listing is ignored, with a
                                warning, so it can never let a blocked retry through. Your
                                :carrier= replaces what was kept, even across restarts, but
                                only once every earlier call of the tool is settled. Until
                                then the old reading stays, the tool runs as if it had no
                                carrier (nothing of it is sent again), and a warning prints
                                the ops list and ops resolve commands that settle them.
                                :carrier=none ignores the server's declaration for the tool.
      --trust-annotations       Believe the server's own read-only labels on its tools
      --call-timeout-ms <ms>    How long to wait for a reply to a changing action (default 30000).
                                It starts again at each message the server sends about the call,
                                and it stops counting while the agent is being asked something.
      --call-max-ms <ms>        The most one changing action may take in all, even while the agent
                                is being asked something (default 600000). A call that reaches
                                it ends as "may or may not have happened" if it could have run.
      --team-profiles           Also use your team's shared profiles (Team plan and above).
                                Needs your team key in the environment variable
                                RETRYSAFE_TEAM_KEY, never as an option; it is never printed,
                                is the only thing sent, and is not passed on to the
                                server. Each team profile is laid over the
                                --profile you gave for the same provider and operation, and
                                can only make handling stricter, never looser. A team profile
                                on its own is used with --profile <tool>=team:<provider>/<operation>,
                                at the COMMUNITY trust level. If the profiles cannot be fetched,
                                or one is not valid, nothing runs.
      --team-profiles --dry-run Print the address that would be fetched, and the name and hash of
                                each team profile, then stop. No server is started and nothing
                                runs. --site <address> changes the site (default
                                https://retrysafe.com).

  retrysafe run --http <url> [--port <n>] [options]
      The same protection for an MCP server that is already running at a web address. Starts a
      local endpoint on 127.0.0.1; point your agent at it instead of <url>. If a connection
      breaks and the agent sends the same action again, it is stopped, not repeated. Run it on
      the agent's own machine: an agent across a network that hangs up just as a reply is
      written, then sends the same action again with no operation ID, may have it run twice.
      Set RETRYSAFE_DEBUG=1 to print debug notes, such as a cancel that was ignored.

      --port <n>                Local port to listen on (default: any free port, printed on start)
      (the other options above work here too, including --call-max-ms)

  retrysafe ops list [--server-id <id> | --ledger <path>] [--state <STATE>]
      List recorded actions: id, tool, age, and what each state means in plain words, such as
      "may have happened, check before retrying". Reads the record without changing it. With
      no option it reads the only ledger in the state folder. States: PLANNED, DISPATCHED,
      UNCERTAIN, RECONCILING, RECONCILED, CONFIRMED, FAILED_SAFE, COMPENSATED.

  retrysafe ops resolve <operation-id> (--confirmed | --not-executed) --note "why"
                        [--server-id <id> | --ledger <path>]
      Record, by hand, what happened to an action RetrySafe could not be sure about. First check
      with the provider. Then say what you found: --confirmed means it happened, --not-executed
      means it did not. The note is required; it is saved with your user name and the time.
      This sends nothing and asks no provider. It works only on an action whose outcome is not
      known (shown by ops list as "may have happened"); anything already known is refused.
      After --confirmed, an identical request with no operation ID runs as a new action. After
      --not-executed, a retry sends it once. The message RetrySafe gives a blocked action names
      the exact command, with the operation ID filled in. A person, a script or an agent may run
      it; RetrySafe records how it was run. Settling without checking the provider first is a
      guess, and a wrong guess can double an action. It works while the runtime runs. A record
      written by a pre-release development build is refused, with what to do instead.

  retrysafe history upload [options]
      Send your finished actions to your team's hosted history (it needs a plan; protecting
      your actions on your own machine never does). Needs your team key in the environment
      variable RETRYSAFE_TEAM_KEY. The key is read from the environment only, never from an
      option, so it stays out of your shell history and CI logs, and it is never printed. Each
      action is sent as five things and nothing else: a hash of its operation ID (the ID itself
      stays here), the tool name, how it ended, the times, and who settled it by hand, if anyone
      did. Never the arguments, the provider's answer, notes, or any customer data. Run it twice
      and nothing is counted twice. Exit code: 0 done (or a dry run), 1 not sent (no key, key
      refused, no plan, no ledger, could not reach the site), 2 a problem with the command line.

      --ledger <file>           A ledger file. Repeatable. Default: every ledger in the RetrySafe
                                state folder.
      --since-days <n>          Leave out actions last changed more than n days ago (default 90)
      --no-settled-by           Do not send who settled an action by hand
      --no-ci                   Do not send the GitHub Actions run marker (repository, run
                                number and commit), which is added when run inside Actions
      --dry-run                 Print how many records would be sent and every record's fields,
                                send nothing, and need no key
      --site <address>          Where the hosted history is (default https://retrysafe.com)

  retrysafe profile validate <path...>
      Check Effect Profiles (YAML) against the schema and its rules. Each path is a profile file
      or a folder of them laid out as <provider>/<operation>.yaml. Prints one line per file and
      every problem with where it is. Exit code: 0 all valid, 1 a profile is invalid or none was
      found.

  retrysafe --help
`;

/** File paths in a validate report as the person typed them: relative to where they ran it. */
function relativeReport(report: ValidateReport, cwd: string): ValidateReport {
  return {
    ...report,
    files: report.files.map((file) => {
      const shown = relative(cwd, file.path);
      return { ...file, path: shown === "" || shown.startsWith("..") ? file.path : shown };
    }),
  };
}

function write(stream: Writable, text: string): void {
  if (text !== "") stream.write(text);
}

interface LoadedProfiles {
  readonly profiles: Record<string, Profile>;
  readonly toolProfileMap: Record<string, string>;
  readonly keyCarriers: Record<string, McpKeyCarrier>;
}

function loadProfiles(
  specs: readonly ProfileFlag[],
  io: CliIo,
  team: readonly TeamProfile[] | undefined = undefined,
): LoadedProfiles | undefined {
  const profiles: Record<string, Profile> = {};
  const toolProfileMap: Record<string, string> = {};
  const keyCarriers: Record<string, McpKeyCarrier> = {};
  const local: Record<string, Profile> = {};
  const usedAlone = new Set<string>();
  for (const { tool, path, carrier } of specs) {
    try {
      if (path.startsWith("team:")) {
        if (team === undefined) {
          throw new TeamProfilesError(`--profile ${tool}=${path} needs --team-profiles.`);
        }
        const [provider = "", operation = ""] = path.slice("team:".length).split("/");
        const found = teamOnlyProfile(team, provider, operation);
        if (found === undefined) {
          throw new TeamProfilesError(
            `Your team has no shared profile ${provider}/${operation}. Nothing was run.`,
          );
        }
        profiles[path] = found;
        usedAlone.add(`${provider}/${operation}`);
      } else {
        const loaded = loadProfile(path);
        profiles[path] = loaded;
        local[path] = loaded;
      }
    } catch (error) {
      write(io.stderr, `${(error as ProfileError).message}\n`);
      return undefined;
    }
    toolProfileMap[tool] = path;
    if (carrier !== undefined) keyCarriers[tool] = carrier;
  }
  if (team !== undefined) {
    const applied = applyTeamProfiles(local, team, usedAlone);
    Object.assign(profiles, applied.profiles);
    for (const note of applied.notes) write(io.stderr, `${note}\n`);
  }
  return { profiles, toolProfileMap, keyCarriers };
}

/**
 * `--team-profiles`: fetches the team's profiles, or prints a dry run. Returns the profiles to
 * lay over the local ones, undefined when the flag is off, or an exit code when the run must not
 * go on (a dry run, or a failure, which never falls back to looser rules).
 */
async function prepareTeam(
  team: TeamFlags,
  io: CliIo,
): Promise<{ profiles: readonly TeamProfile[] | undefined } | { exit: number }> {
  if (!team.teamProfiles) return { profiles: undefined };
  const env = io.env ?? process.env;
  const options = {
    site: team.site,
    env,
    ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
  };
  try {
    if (team.dryRun) {
      const endpoint = teamProfilesEndpoint(options);
      const fetched = teamKeyFromEnv(env) === "" ? undefined : await fetchTeamProfiles(options);
      write(io.stdout, describeTeamDryRun(endpoint, fetched));
      return { exit: 0 };
    }
    return { profiles: (await fetchTeamProfiles(options)).profiles };
  } catch (error) {
    if (!(error instanceof TeamProfilesError)) throw error;
    write(io.stderr, `retrysafe: ${error.message}\n`);
    return { exit: 1 };
  }
}

/** The environment for the server RetrySafe starts: the team key stays with RetrySafe. */
function withoutTeamKey(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { RETRYSAFE_TEAM_KEY: _kept, ...rest } = env;
  return rest;
}

/** The upstream URL as shown to people: no user name, password or query, which may hold secrets. */
function shownUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "(invalid URL)";
  }
}

async function runHttp(args: RunHttpArgs, io: CliIo): Promise<number> {
  const team = await prepareTeam(args.team, io);
  if ("exit" in team) return team.exit;
  const loaded = loadProfiles(args.profiles, io, team.profiles);
  if (loaded === undefined) return 1;
  let proxy: Awaited<ReturnType<typeof startHttpProxy>>;
  try {
    proxy = await startHttpProxy({
      upstreamUrl: args.upstreamUrl,
      listen: { port: args.port },
      ledgerPath: args.ledger ?? defaultLedgerPath(args.serverId, { env: io.env ?? process.env }),
      serverId: args.serverId,
      profiles: loaded.profiles,
      toolProfileMap: loaded.toolProfileMap,
      keyCarriers: loaded.keyCarriers,
      warn: (message: string) => write(io.stderr, `${message}\n`),
      trustServerAnnotations: args.trustAnnotations,
      ...(args.callTimeoutMs === undefined ? {} : { callTimeoutMs: args.callTimeoutMs }),
      ...(args.callMaxMs === undefined ? {} : { callMaxMs: args.callMaxMs }),
      cwd: io.cwd ?? process.cwd(),
      ...((io.env ?? process.env).RETRYSAFE_DEBUG
        ? { debug: (message: string) => write(io.stderr, `${message}\n`) }
        : {}),
    });
  } catch (error) {
    write(io.stderr, `retrysafe: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (proxy.recovered.length > 0) {
    write(
      io.stderr,
      `retrysafe: ${proxy.recovered.length} action(s) from an earlier run were cut off and are now marked UNCERTAIN. See: retrysafe ops list --ledger ${proxy.ledgerPath} --state UNCERTAIN\n`,
    );
  }
  write(
    io.stderr,
    `retrysafe: listening on ${proxy.url} and forwarding to ${shownUrl(args.upstreamUrl)}\n`,
  );

  const stop = (): void => {
    proxy.stop().catch(() => {});
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  if (io.signal?.aborted === true) stop();
  io.signal?.addEventListener("abort", stop, { once: true });
  try {
    await proxy.done;
    return 0;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    io.signal?.removeEventListener("abort", stop);
  }
}

async function run(argv: readonly string[], io: CliIo): Promise<number> {
  if (isHttpRun(argv)) return runHttp(parseRunHttpArgs(argv), io);
  const cwd = io.cwd ?? process.cwd();
  const args = parseRunArgs(argv, cwd);

  const team = await prepareTeam(args.team, io);
  if ("exit" in team) return team.exit;
  const loaded = loadProfiles(args.profiles, io, team.profiles);
  if (loaded === undefined) return 1;
  const { profiles, toolProfileMap, keyCarriers } = loaded;

  let proxy: Awaited<ReturnType<typeof startStdioProxy>>;
  try {
    proxy = await startStdioProxy({
      command: args.command,
      args: args.commandArgs,
      ledgerPath: args.ledger ?? defaultLedgerPath(args.serverId, { env: io.env ?? process.env }),
      serverId: args.serverId,
      profiles,
      toolProfileMap,
      keyCarriers,
      warn: (message: string) => write(io.stderr, `${message}\n`),
      trustServerAnnotations: args.trustAnnotations,
      ...(args.callTimeoutMs === undefined ? {} : { callTimeoutMs: args.callTimeoutMs }),
      ...(args.callMaxMs === undefined ? {} : { callMaxMs: args.callMaxMs }),
      input: io.stdin,
      output: io.stdout,
      cwd,
      env: withoutTeamKey(io.env ?? process.env),
    });
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    const unwritable =
      code === "EACCES" || code === "ENOENT" || code === "EROFS" || code === "EPERM";
    write(
      io.stderr,
      `retrysafe: ${error instanceof LedgerLockedError ? error.message : error instanceof Error ? error.message : String(error)}\n`,
    );
    if (unwritable) {
      write(
        io.stderr,
        "retrysafe: the ledger folder could not be created or written. Give the run a writable folder with --ledger <file>, or set XDG_STATE_HOME or HOME to one.\n",
      );
    }
    return 1;
  }
  if (proxy.recovered.length > 0) {
    write(
      io.stderr,
      `retrysafe: ${proxy.recovered.length} action(s) from an earlier run were cut off and are now marked UNCERTAIN. See: retrysafe ops list --ledger ${proxy.ledgerPath} --state UNCERTAIN\n`,
    );
  }

  const stop = (): void => proxy.stop();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const exit = await proxy.done;
    // A silent exit is a bug: say why the run ended whenever the server did not end cleanly.
    if (exit.signal !== null) {
      write(io.stderr, `retrysafe: the server was ended by signal ${exit.signal}.\n`);
    } else if (exit.exitCode === null) {
      write(io.stderr, "retrysafe: the server ended without an exit code.\n");
    } else if (exit.exitCode !== 0) {
      write(io.stderr, `retrysafe: the server exited with code ${exit.exitCode}.\n`);
    }
    return exit.exitCode ?? 1;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

async function historyUpload(
  args: ReturnType<typeof parseHistoryUploadArgs>,
  io: CliIo,
): Promise<number> {
  const cwd = io.cwd ?? process.cwd();
  try {
    const report = await runHistoryUpload({
      ledgers: args.ledgers.map((path) => resolvePath(cwd, path)),
      ...(args.site === undefined ? {} : { site: args.site }),
      ...(args.sinceDays === undefined ? {} : { sinceDays: args.sinceDays }),
      includeSettledBy: args.includeSettledBy,
      includeCi: args.includeCi,
      dryRun: args.dryRun,
      env: io.env ?? process.env,
      ...(io.now === undefined ? {} : { now: io.now().getTime() }),
      ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
    });
    write(
      io.stdout,
      `${report.dryRun ? describeHistoryDryRun(report) : describeHistoryUpload(report)}\n`,
    );
    return 0;
  } catch (error) {
    // The messages are fixed sentences. They never hold the key.
    write(
      io.stderr,
      `retrysafe: ${error instanceof HistoryUploadError ? error.message : "The upload failed. Nothing was changed."}\n`,
    );
    return 1;
  }
}

/** Run the command line. Returns the process exit code; never calls process.exit. */
export async function main(argv: readonly string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command === undefined) {
      write(io.stderr, HELP);
      return 2;
    }
    if (command === "--help" || command === "-h" || command === "help") {
      write(io.stdout, HELP);
      return 0;
    }
    if (command === "run") return await run(rest, io);
    if (command === "test") {
      try {
        return await runTestCommand(rest, io);
      } catch (error) {
        if (error instanceof UsageError) throw error;
        // Not 1: that means an action was repeated.
        write(io.stderr, `retrysafe: ${error instanceof Error ? error.message : String(error)}\n`);
        return EXIT_INTERNAL_ERROR;
      }
    }
    if (command === "history") {
      const [sub, ...historyRest] = rest;
      if (sub !== "upload") throw new UsageError("Usage: retrysafe history upload [options]");
      return await historyUpload(parseHistoryUploadArgs(historyRest), io);
    }
    if (command === "profile") {
      const [sub, ...paths] = rest;
      if (sub !== "validate") {
        throw new UsageError("Usage: retrysafe profile validate <path...>");
      }
      if (paths.length === 0) {
        throw new UsageError(
          "profile validate needs at least one profile file or folder. Usage: retrysafe profile validate <path...>",
        );
      }
      const cwd = io.cwd ?? process.cwd();
      const { ok, report } = validateCommand(paths.map((path) => resolvePath(cwd, path)));
      write(io.stdout, `${formatReport(relativeReport(report, cwd))}\n`);
      return ok ? 0 : 1;
    }
    if (command === "ops") {
      const [sub, ...opsRest] = rest;
      if (sub === "list") {
        const result = opsList(
          parseOpsListArgs(opsRest),
          io.cwd ?? process.cwd(),
          (io.now ?? (() => new Date()))(),
          io.env ?? process.env,
        );
        write(io.stdout, result.out);
        write(io.stderr, result.err);
        return result.exitCode;
      }
      if (sub === "resolve") {
        const result = opsResolve(
          parseOpsResolveArgs(opsRest),
          io.cwd ?? process.cwd(),
          (io.now ?? (() => new Date()))(),
          io.env ?? process.env,
          undefined,
          (io.interactive ?? isInteractiveTerminal(io)) ? "interactive" : "script",
        );
        write(io.stdout, result.out);
        write(io.stderr, result.err);
        return result.exitCode;
      }
      throw new UsageError("Usage: retrysafe ops list | retrysafe ops resolve");
    }
    throw new UsageError(`Unknown command "${command}"`);
  } catch (error) {
    if (error instanceof UsageError) {
      write(io.stderr, `retrysafe: ${error.message}\n\n${HELP}`);
      return 2;
    }
    throw error;
  }
}
