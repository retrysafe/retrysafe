import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Writable } from "node:stream";
import { loadProfile, type ProfileError } from "@retrysafe/profiles";
import {
  ALL_HTTP_FAKE_PROFILES,
  buildReport,
  buildServerEnv,
  credentialWarning,
  exitCodeFor,
  type HttpFakeProfile,
  httpFakeProviderAdapter,
  KEEP_HOME_WARNING,
  type KeyCarrier,
  LiveKeyRefusedError,
  type ProviderBinding,
  proxyOmissionNotice,
  renderTextSummary,
  runHarness,
  type ServerEnv,
  ServerEnvError,
  stateFileProviderAdapter,
  writeReportFiles,
} from "@retrysafe/tester";
import { type ProfileFlag, parseTestArgs } from "./args.js";
import type { CliIo } from "./main.js";
import { createRuntimeLauncher } from "./runtime-launcher.js";

export const URL_NOT_YET =
  "retrysafe: testing a server by URL is not available yet. Test a local server instead: retrysafe test -- <server command>\n";
/** Exit code for an unexpected internal error. 1 is DUPLICATES, so it needs its own code. */
export const EXIT_INTERNAL_ERROR = 4;

export const UPLOAD_NOT_YET =
  "retrysafe: --upload is not available in the command line tool. Nothing was uploaded. Use the GitHub Action for a signed upload and badge: set `upload: true` and the `id-token: write` permission. See https://retrysafe.com/docs#badge\n";

/** How the tester starts the words for a plain call that left no effect on the fake provider. */
const NO_EFFECT_REASON_START = "A plain call left no effect on the fake provider.";

/**
 * The two lines printed after an untestable result when no tool showed any effect: the server
 * neither wrote to the state file nor was watched through a stand-in. Known providers are read
 * from the tester, never written by hand.
 */
export function nothingObservedNotice(): string {
  return (
    "retrysafe: Nothing was observed: the server did not write to RetrySafe's state file and was not watched through a stand-in provider.\n" +
    `retrysafe: Point it at a stand-in with --http-fake <provider> (known: ${Object.keys(ALL_HTTP_FAKE_PROFILES).join(", ")}) and --env. See https://retrysafe.com/docs#quick-start\n`
  );
}

function write(stream: Writable, text: string): void {
  if (text !== "") stream.write(text);
}

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

/** In an `--env` value, this stands for the address of the web-API fake given by `--http-fake`. */
export const FAKE_URL_PLACEHOLDER = "{fake-url}";

/**
 * Where each tool takes its idempotency key, from `--profile tool=file[:carrier=...]`. The
 * `:carrier=` part wins; without it, a profile whose own carrier is a tool argument names it.
 * Returns an error text if a profile cannot be loaded.
 */
function keyCarriersFrom(
  flags: readonly ProfileFlag[],
  cwd: string,
): { carriers: Record<string, KeyCarrier> } | { error: string } {
  const carriers: Record<string, KeyCarrier> = {};
  for (const { tool, path, carrier } of flags) {
    let profile: ReturnType<typeof loadProfile>;
    try {
      profile = loadProfile(resolve(cwd, path));
    } catch (error) {
      return { error: (error as ProfileError).message };
    }
    if (carrier !== undefined) {
      carriers[tool] =
        carrier.kind === "arg"
          ? { kind: "tool_argument", name: carrier.name }
          : { kind: "none", name: null };
    } else if (profile.idempotency.carrier === "tool_argument" && profile.idempotency.field) {
      carriers[tool] = { kind: "tool_argument", name: profile.idempotency.field };
    }
  }
  return { carriers };
}

/** `--args`, in the shape the live-key check takes. Paths in a refusal start with "args". */
function liveKeyToolArgs(toolArgs: Record<string, unknown> | undefined) {
  return toolArgs === undefined ? [] : [{ root: "args", value: toolArgs }];
}

/**
 * `retrysafe test`: fault-test a server, write report.json, report.md and badge.svg, print the
 * summary. Exit code 0 for SAFE, 1 for DUPLICATES, 2 for a problem with the command line or a
 * refused live key, 3 for UNTESTABLE, 4 for an unexpected internal error.
 *
 * The server under test never gets your environment. It gets a short allow-list of harmless
 * variables, the harness's own, and what you pass on purpose with --env and --pass-env. It does
 * not get your home folder either: HOME is a fresh empty folder, deleted after the run, unless
 * you pass --keep-home.
 */
export async function runTestCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const args = parseTestArgs(argv);
  if (args.url !== undefined || args.command === undefined) {
    write(io.stderr, URL_NOT_YET);
    return 2;
  }
  const cwd = io.cwd ?? process.cwd();
  const parent = stringEnv(io.env ?? process.env);

  let httpFakeProfile: HttpFakeProfile | undefined;
  if (args.httpFake !== undefined) {
    httpFakeProfile = ALL_HTTP_FAKE_PROFILES[args.httpFake];
    if (httpFakeProfile === undefined) {
      write(
        io.stderr,
        `retrysafe: --http-fake knows these providers: ${Object.keys(ALL_HTTP_FAKE_PROFILES).join(", ")}. Got "${args.httpFake}".\n`,
      );
      return 2;
    }
  }
  const loaded = keyCarriersFrom(args.profiles, cwd);
  if ("error" in loaded) {
    write(io.stderr, `${loaded.error}\n`);
    return 2;
  }

  // Refuse a live-looking key before anything is started. One check covers everything the server
  // or the tool is given: the environment, the start command and its arguments (a key given as
  // --api-key=..., a Bearer header, a URL), and the tool arguments (--args).
  const toolArgs = liveKeyToolArgs(args.toolArgs);
  let checked: ServerEnv;
  try {
    // The folder name is a placeholder here: nothing is created before the check passes.
    checked = buildServerEnv({
      parent,
      set: args.env,
      pass: args.passEnv,
      command: args.command,
      args: args.commandArgs,
      toolArgs,
      home: args.keepHome
        ? { kind: "real" }
        : { kind: "empty", dir: join(tmpdir(), "retrysafe-home-placeholder") },
    });
  } catch (error) {
    if (error instanceof LiveKeyRefusedError || error instanceof ServerEnvError) {
      write(io.stderr, `retrysafe: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
  const credentialNames = checked.credentialNames;
  const pointedAtFake =
    httpFakeProfile !== undefined &&
    args.env.some((entry) => entry.value.includes(FAKE_URL_PLACEHOLDER));
  if (credentialNames.length > 0 && !pointedAtFake) {
    write(io.stderr, `retrysafe: ${credentialWarning(credentialNames)}\n`);
  }
  if (checked.omittedProxyNames.length > 0) {
    write(io.stderr, `retrysafe: ${proxyOmissionNotice(checked.omittedProxyNames)}\n`);
  }
  if (checked.homeExposed) write(io.stderr, `retrysafe: ${KEEP_HOME_WARNING}\n`);
  if (args.upload) write(io.stderr, UPLOAD_NOT_YET);

  const workdir = mkdtempSync(join(tmpdir(), "retrysafe-test-"));
  let provider: ProviderBinding | undefined;
  try {
    let fakeUrl = "";
    provider =
      httpFakeProfile === undefined
        ? await stateFileProviderAdapter.bind(workdir)
        : await httpFakeProviderAdapter({
            name: `http-fake:${httpFakeProfile.name}`,
            profile: httpFakeProfile,
            env: (url) => {
              fakeUrl = url;
              return {};
            },
          }).bind(workdir);
    const set = args.env.map(({ name, value }) => ({
      name,
      value: value.split(FAKE_URL_PLACEHOLDER).join(fakeUrl),
    }));
    // A fresh, empty home folder inside the run's temporary folder. It is deleted with it.
    const emptyHome = join(workdir, "home");
    mkdirSync(emptyHome, { mode: 0o700 });
    const { env, folderVariables } = buildServerEnv({
      parent,
      set,
      pass: args.passEnv,
      harness: provider.env,
      command: args.command,
      args: args.commandArgs,
      toolArgs,
      home: args.keepHome ? { kind: "real" } : { kind: "empty", dir: emptyHome },
    });
    const result = await runHarness({
      server: {
        command: args.command,
        args: args.commandArgs,
        cwd,
        env,
        exactEnv: true,
        folderVariables,
      },
      provider,
      workdir,
      mode: args.throughRuntime ? "through-runtime" : "direct",
      ...(args.throughRuntime ? { runtime: createRuntimeLauncher({ cwd }) } : {}),
      ...(args.tool === undefined ? {} : { tool: args.tool }),
      ...(args.toolArgs === undefined ? {} : { args: args.toolArgs }),
      ...(Object.keys(loaded.carriers).length === 0 ? {} : { keyCarriers: loaded.carriers }),
      ...(io.now === undefined ? {} : { clock: io.now }),
    });
    const report = buildReport(result);
    const files = writeReportFiles(report, resolve(cwd, args.out));
    write(io.stdout, renderTextSummary(report));
    if (
      report.verdict === "UNTESTABLE" &&
      report.tools.length > 0 &&
      report.tools.every((t) => t.verdictReason.startsWith(NO_EFFECT_REASON_START))
    ) {
      write(io.stdout, `\n${nothingObservedNotice()}`);
    }
    write(io.stdout, `\nWrote ${files.json}\n      ${files.markdown}\n      ${files.badge}\n`);
    return exitCodeFor(report.verdict);
  } catch (error) {
    write(io.stderr, `retrysafe: ${error instanceof Error ? error.message : String(error)}\n`);
    return error instanceof LiveKeyRefusedError || error instanceof ServerEnvError
      ? 2
      : EXIT_INTERNAL_ERROR;
  } finally {
    await provider?.dispose?.();
    rmSync(workdir, { recursive: true, force: true });
  }
}
