import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  fakeServerCommand,
  PROXY_ENV_NAMES,
  type Report,
  type StdioServerConfig,
} from "@retrysafe/tester";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HELP, main, parseTestArgs } from "../src/index.js";

const SLOW = 120_000;

// An inherited proxy variable (with or without a login) must not change what these tests see.
const savedProxyEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const key of Object.keys(process.env)) {
    if (PROXY_ENV_NAMES.some((n) => n.toUpperCase() === key.toUpperCase())) {
      savedProxyEnv[key] = process.env[key];
      delete process.env[key];
    }
  }
});
afterEach(() => {
  for (const [key, value] of Object.entries(savedProxyEnv)) {
    if (value !== undefined) process.env[key] = value;
    delete savedProxyEnv[key];
  }
});

const HONOURING: StdioServerConfig = {
  requireMeta: true,
  honorArgumentKey: true,
  honorMetaKey: true,
  defaultOperation: { idempotency: "keyed" },
};

async function capture(argv: string[], cwd: string, env?: NodeJS.ProcessEnv) {
  const out = new PassThrough();
  const err = new PassThrough();
  const outText: string[] = [];
  const errText: string[] = [];
  out.on("data", (d: Buffer) => outText.push(String(d)));
  err.on("data", (d: Buffer) => errText.push(String(d)));
  const code = await main(argv, {
    stdin: new PassThrough(),
    stdout: out,
    stderr: err,
    cwd,
    ...(env === undefined ? {} : { env }),
  });
  return { code, out: outText.join(""), err: errText.join("") };
}

function dir(): string {
  return mkdtempSync(join(tmpdir(), "retrysafe-cli-env-"));
}

function serverArgs(folder: string, config: object): string[] {
  const path = join(folder, "fake.json");
  writeFileSync(path, JSON.stringify(config));
  const { command, args } = fakeServerCommand(path);
  return [command, ...args];
}

function readReport(folder: string): Report {
  return JSON.parse(
    readFileSync(join(folder, "retrysafe-report", "report.json"), "utf8"),
  ) as Report;
}

// Made up to look like a live key. Not a credential.
const LIVE_STRIPE = "sk_live_PROBEnotreal000";
const SPY = fileURLToPath(new URL("./fixtures/env-spy-server.mjs", import.meta.url));
// macOS adds __CF_USER_TEXT_ENCODING to every process it starts. It is not ours to remove.
const ALLOWED_AT_START =
  /^(PATH|HOME|USER|LANG|LC_[A-Z_]+|TZ|TMPDIR|TMP|TEMP|SHELL|TERM|__CF_USER_TEXT_ENCODING|npm_config_cache|npm_config_userconfig|UV_CACHE_DIR|PIP_CACHE_DIR)$/;
const ALLOWED_OR_PROXY = (name: string): boolean =>
  ALLOWED_AT_START.test(name) || PROXY_ENV_NAMES.includes(name);

function spyLog(folder: string): string | undefined {
  const path = join(folder, "spy.log");
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

function namesSeen(log: string): string[] {
  const line = log.split("\n").find((l) => l.startsWith("names: "));
  return line === undefined ? [] : line.slice("names: ".length).split(",");
}

const spyCommand = (folder: string): string[] => [process.execPath, SPY, join(folder, "spy.log")];

describe("retrysafe test: the server does not get your environment", () => {
  it("hides a live-shaped key in the parent environment, and no call is made with it", async () => {
    const folder = dir();
    const env = {
      ...process.env,
      STRIPE_SECRET_KEY: LIVE_STRIPE,
      RESEND_API_KEY: "re_madeup",
      AWS_SECRET_ACCESS_KEY: "madeup",
      MY_PRIVATE_SETTING: "private",
    };
    const result = await capture(["test", "--", ...spyCommand(folder)], folder, env);
    const log = spyLog(folder) ?? "";
    expect(log).not.toBe("");
    expect(log).not.toContain("would-use-stripe-key");
    expect(log).not.toContain("call-with-key");
    const names = namesSeen(log);
    expect(names).not.toContain("STRIPE_SECRET_KEY");
    expect(names).not.toContain("RESEND_API_KEY");
    expect(names).not.toContain("AWS_SECRET_ACCESS_KEY");
    expect(names).not.toContain("MY_PRIVATE_SETTING");
    expect(names).toContain("PATH");
    expect(names).toContain("RETRYSAFE_FAKE_PROVIDER_STATE");
    // Everything the server saw is on the allow-list or is the harness's own variable.
    for (const name of names) {
      expect(ALLOWED_OR_PROXY(name) || name === "RETRYSAFE_FAKE_PROVIDER_STATE", name).toBe(true);
    }
    // The spy writes nothing to the fake provider, so the run is untestable, not unsafe.
    expect(result.code).toBe(3);
    expect(result.err).not.toContain(LIVE_STRIPE);
  });

  it.each(PROXY_ENV_NAMES)(
    "passes %s from the parent environment and the run stays safe",
    async (proxyName) => {
      const folder = dir();
      const env = { ...process.env, [proxyName]: "http://proxy.corp.example:3128" };
      const result = await capture(["test", "--", ...spyCommand(folder)], folder, env);
      const names = namesSeen(spyLog(folder) ?? "");
      expect(names).toContain(proxyName);
      for (const name of names) {
        expect(ALLOWED_OR_PROXY(name) || name === "RETRYSAFE_FAKE_PROVIDER_STATE", name).toBe(true);
      }
      expect(result.code).toBe(3);
    },
  );

  it("refuses a live-shaped key given with --pass-env: exit 2, server never started, value never printed", async () => {
    const folder = dir();
    const result = await capture(
      ["test", "--pass-env", "STRIPE_SECRET_KEY", "--", ...spyCommand(folder)],
      folder,
      { ...process.env, STRIPE_SECRET_KEY: LIVE_STRIPE },
    );
    expect(result.code).toBe(2);
    expect(result.err).toContain("STRIPE_SECRET_KEY");
    expect(result.err).toContain("looks like a live Stripe key");
    expect(result.err).toContain("refusing to start the server");
    expect(result.err + result.out).not.toContain(LIVE_STRIPE);
    expect(result.err + result.out).not.toContain("PROBEnotreal");
    expect(spyLog(folder)).toBeUndefined();
    expect(existsSync(join(folder, "retrysafe-report"))).toBe(false);
  });

  it("refuses a live-shaped key given with --env", async () => {
    const folder = dir();
    const result = await capture(
      ["test", "--env", `STRIPE_SECRET_KEY=${LIVE_STRIPE}`, "--", ...spyCommand(folder)],
      folder,
    );
    expect(result.code).toBe(2);
    expect(result.err).toContain("STRIPE_SECRET_KEY");
    expect(result.err + result.out).not.toContain(LIVE_STRIPE);
    expect(spyLog(folder)).toBeUndefined();
  });

  it("refuses a GitHub, Slack or AWS shaped key too", async () => {
    const folder = dir();
    for (const [name, value] of [
      ["GITHUB_TOKEN", "ghp_madeupmadeupmadeup"],
      ["SLACK_TOKEN", "xoxb-1-2-madeup"],
    ] as const) {
      const result = await capture(
        ["test", "--env", `${name}=${value}`, "--", ...spyCommand(folder)],
        folder,
      );
      expect(result.code, name).toBe(2);
      expect(result.err, name).toContain(name);
      expect(result.err, name).not.toContain(value);
    }
    const aws = await capture(
      [
        "test",
        "--env",
        "AWS_ACCESS_KEY_ID=AKIAABCDEFGHIJKLMNOP",
        "--env",
        "AWS_SECRET_ACCESS_KEY=madeup",
        "--",
        ...spyCommand(folder),
      ],
      folder,
    );
    expect(aws.code).toBe(2);
    expect(aws.err).toContain("AWS_ACCESS_KEY_ID");
    expect(aws.err).not.toContain("AKIAABCDEFGHIJKLMNOP");
    expect(spyLog(folder)).toBeUndefined();
  });

  it("passes a test key given with --env, and warns that real calls may reach the provider", async () => {
    const folder = dir();
    const result = await capture(
      [
        "test",
        "--env",
        "STRIPE_SECRET_KEY=sk_test_0000000000",
        "--env",
        "MODE=fake",
        "--",
        ...spyCommand(folder),
      ],
      folder,
    );
    const log = spyLog(folder) ?? "";
    expect(namesSeen(log)).toEqual(expect.arrayContaining(["STRIPE_SECRET_KEY", "MODE"]));
    expect(log).toContain("would-use-stripe-key");
    expect(result.err).toContain(
      "retrysafe: warning: STRIPE_SECRET_KEY is passed to the server under test. Real calls may reach the real provider unless the server is pointed at the fake provider.",
    );
    // MODE does not look like a credential, so it is not in the warning.
    expect(result.err).not.toContain("MODE");
    expect(result.err).not.toContain("sk_test_0000000000");
  });

  it("copies one variable from your environment with --pass-env", async () => {
    const folder = dir();
    const result = await capture(
      ["test", "--pass-env", "MY_PRIVATE_SETTING", "--", ...spyCommand(folder)],
      folder,
      { ...process.env, MY_PRIVATE_SETTING: "private", OTHER_SETTING: "other" },
    );
    const names = namesSeen(spyLog(folder) ?? "");
    expect(names).toContain("MY_PRIVATE_SETTING");
    expect(names).not.toContain("OTHER_SETTING");
    expect(result.err).not.toContain("warning");
  });

  it("says plainly when --pass-env names a variable that is not set, and when --env is malformed", async () => {
    const folder = dir();
    const missing = await capture(
      ["test", "--pass-env", "NOT_SET_ANYWHERE", "--", ...spyCommand(folder)],
      folder,
      { ...process.env },
    );
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("NOT_SET_ANYWHERE is not set in your environment");
    const malformed = await capture(["test", "--env", "NOEQUALS", "--", "node"], folder);
    expect(malformed.code).toBe(2);
    expect(malformed.err).toContain("--env needs NAME=VALUE");
    expect(spyLog(folder)).toBeUndefined();
  });

  it("documents --env, --pass-env and the allow-list in --help", () => {
    expect(HELP).toContain("--env NAME=VALUE");
    expect(HELP).toContain("--pass-env NAME");
    expect(HELP).toContain("PATH,");
    expect(HELP).toContain("LC_*");
    expect(HELP).toContain("--http-fake");
    expect(HELP).toContain("--profile <tool>=<file>");
    expect(HELP).toContain("RETRYSAFE_FAKE_PROVIDER_STATE");
  });

  it("parses repeated --env, --pass-env and --profile, and keeps an '=' inside a value", () => {
    const parsed = parseTestArgs([
      "--env",
      "A=1",
      "--env",
      "B=x=y",
      "--pass-env",
      "C",
      "--pass-env",
      "D",
      "--profile",
      "create_charge=p.yaml:carrier=arg:my_key",
      "--http-fake",
      "stripe",
      "--",
      "node",
    ]);
    expect(parsed.env).toEqual([
      { name: "A", value: "1" },
      { name: "B", value: "x=y" },
    ]);
    expect(parsed.passEnv).toEqual(["C", "D"]);
    expect(parsed.profiles).toEqual([
      { tool: "create_charge", path: "p.yaml", carrier: { kind: "arg", name: "my_key" } },
    ]);
    expect(parsed.httpFake).toBe("stripe");
  });
});

// Made up to look like tokens from providers that have no test tokens. Not credentials.
const NO_TEST_TOKEN_SHAPES: ReadonlyArray<readonly [string, string]> = [
  ["ghp_", "ghp_PROBEnotrealPROBEnotrealPROBEnot00"],
  ["gho_", "gho_PROBEnotrealPROBEnotrealPROBEnot00"],
  ["ghu_", "ghu_PROBEnotrealPROBEnotrealPROBEnot00"],
  ["ghs_", "ghs_PROBEnotrealPROBEnotrealPROBEnot00"],
  ["ghr_", "ghr_PROBEnotrealPROBEnotrealPROBEnot00"],
  ["github_pat_", "github_pat_PROBEnotrealPROBEnotreal00"],
  ["xoxb-", "xoxb-1111-2222-PROBEnotreal"],
  ["xoxp-", "xoxp-1111-2222-PROBEnotreal"],
  ["xoxa-", "xoxa-1111-2222-PROBEnotreal"],
  ["xoxr-", "xoxr-1111-2222-PROBEnotreal"],
  ["xoxs-", "xoxs-1111-2222-PROBEnotreal"],
  ["xoxe-", "xoxe-1111-2222-PROBEnotreal"],
  ["xoxc-", "xoxc-1111-2222-PROBEnotreal"],
  ["xoxd-", "xoxd-PROBEnotrealPROBEnotreal"],
  ["xapp-", "xapp-1-A0PROBE-2222-PROBEnotreal"],
  ["glpat-", "glpat-PROBEnotrealPROBEnotreal"],
  ["glcbt-", "glcbt-PROBEnotrealPROBEnotreal"],
  ["gldt-", "gldt-PROBEnotrealPROBEnotreal"],
  ["glptt-", "glptt-PROBEnotrealPROBEnotreal"],
  ["glrt-", "glrt-PROBEnotrealPROBEnotreal"],
  ["glrtr-", "glrtr-PROBEnotrealPROBEnotreal"],
  ["gloas-", "gloas-PROBEnotrealPROBEnotreal"],
  ["glsoat-", "glsoat-PROBEnotrealPROBEnotreal"],
  ["glft-", "glft-PROBEnotrealPROBEnotreal"],
  ["glimt-", "glimt-PROBEnotrealPROBEnotreal"],
  ["glagent-", "glagent-PROBEnotrealPROBEnotreal"],
  ["glwt-", "glwt-PROBEnotrealPROBEnotreal"],
  ["glffct-", "glffct-PROBEnotrealPROBEnotreal"],
  ["npm_", `npm_${"PROBEnotreal".repeat(3).slice(0, 36)}`],
  // Providers with no test mode whose own documentation shows the prefix.
  ["dop_v1_", "dop_v1_PROBEnotrealPROBEnotreal"],
  ["doo_v1_", "doo_v1_PROBEnotrealPROBEnotreal"],
  ["dor_v1_", "dor_v1_PROBEnotrealPROBEnotreal"],
  ["ntn_", "ntn_PROBEnotrealPROBEnotreal"],
  ["sntrys_", "sntrys_PROBEnotrealPROBEnotreal"],
  ["sntryu_", "sntryu_PROBEnotrealPROBEnotreal"],
  ["napi_", "napi_PROBEnotrealPROBEnotreal"],
  ["sbp_", "sbp_PROBEnotrealPROBEnotreal"],
  ["sb_secret_", "sb_secret_PROBEnotrealPROBEnotreal"],
  ["glsa_", "glsa_PROBEnotrealPROBEnotreal"],
];

describe("retrysafe test refuses every token shape from a provider with no test tokens", () => {
  it.each(NO_TEST_TOKEN_SHAPES)(
    "%s: refused with --pass-env, exit 2, server never started, value never printed",
    async (prefix, token) => {
      const folder = dir();
      const result = await capture(
        ["test", "--pass-env", "SOME_TOKEN", "--", ...spyCommand(folder)],
        folder,
        { ...process.env, SOME_TOKEN: token },
      );
      expect(result.code, prefix).toBe(2);
      expect(result.err, prefix).toContain("SOME_TOKEN");
      expect(result.err, prefix).toContain("refusing to start the server");
      expect(result.err, prefix).toContain("no test tokens");
      expect(result.err + result.out, prefix).not.toContain(token);
      expect(result.err + result.out, prefix).not.toContain("PROBEnotreal");
      expect(spyLog(folder), prefix).toBeUndefined();
      expect(existsSync(join(folder, "retrysafe-report")), prefix).toBe(false);
    },
  );

  it.each(NO_TEST_TOKEN_SHAPES)("%s: refused with --env too", async (prefix, token) => {
    const folder = dir();
    const result = await capture(
      ["test", "--env", `SOME_TOKEN=${token}`, "--", ...spyCommand(folder)],
      folder,
    );
    expect(result.code, prefix).toBe(2);
    expect(result.err + result.out, prefix).not.toContain(token);
    expect(spyLog(folder), prefix).toBeUndefined();
  });

  it.each(NO_TEST_TOKEN_SHAPES)(
    "%s: refused in the server's start command too, exit 2, server never started, value never printed",
    async (prefix, token) => {
      const folder = dir();
      const result = await capture(
        ["test", "--", ...spyCommand(folder), `--token=${token}`],
        folder,
      );
      expect(result.code, prefix).toBe(2);
      expect(result.err, prefix).toContain("refusing to start the server");
      expect(result.err, prefix).toContain("no test tokens");
      expect(result.err + result.out, prefix).not.toContain(token);
      expect(result.err + result.out, prefix).not.toContain("PROBEnotreal");
      expect(spyLog(folder), prefix).toBeUndefined();
      expect(existsSync(join(folder, "retrysafe-report")), prefix).toBe(false);
    },
  );

  it("the reviewer's reproduction: the GITHUB_TOKEN every GitHub Actions job gets (ghs_) is refused", async () => {
    const folder = dir();
    const result = await capture(
      ["test", "--pass-env", "GITHUB_TOKEN", "--", ...spyCommand(folder)],
      folder,
      { ...process.env, GITHUB_TOKEN: "ghs_PROBEnotrealPROBEnotrealPROBEnot00" },
    );
    expect(result.code).toBe(2);
    expect(result.err).toContain("GITHUB_TOKEN");
    expect(result.err).toContain("GitHub token");
    expect(result.err + result.out).not.toContain("ghs_PROBE");
    expect(spyLog(folder)).toBeUndefined();
  });

  it("a token in the shell that was not passed on purpose never reaches the server, and is not refused", async () => {
    const folder = dir();
    const result = await capture(["test", "--", ...spyCommand(folder)], folder, {
      ...process.env,
      GITHUB_TOKEN: "ghs_PROBEnotrealPROBEnotrealPROBEnot00",
    });
    expect(result.code).toBe(3);
    expect(namesSeen(spyLog(folder) ?? "")).not.toContain("GITHUB_TOKEN");
  });
});

describe("retrysafe test: the server does not see your home folder", () => {
  const HOME_SPY = fileURLToPath(new URL("./fixtures/home-spy-server.mjs", import.meta.url));

  /** A made-up home folder holding the kinds of credential files real tools keep there. */
  function fakeHome(): string {
    const home = mkdtempSync(join(tmpdir(), "retrysafe-fakehome-"));
    mkdirSync(join(home, ".aws"));
    writeFileSync(join(home, ".aws", "credentials"), "[default]\naws_access_key_id = madeup\n");
    mkdirSync(join(home, ".kube"));
    writeFileSync(join(home, ".kube", "config"), "apiVersion: v1\nkind: Config\n");
    writeFileSync(join(home, ".npmrc"), "//registry.example/:_authToken=madeup\n");
    return home;
  }

  const homeSpyCommand = (folder: string): string[] => [
    process.execPath,
    HOME_SPY,
    join(folder, "spy.log"),
  ];

  function values(log: string, key: string): string[] {
    return log
      .split("\n")
      .filter((line) => line.startsWith(`${key}: `))
      .map((line) => line.slice(key.length + 2));
  }

  for (const through of [false, true]) {
    const label = through ? "through the runtime" : "directly";

    it(
      `${label}: credential files in your home folder are not readable, HOME is a different empty folder, and it is deleted afterwards`,
      async () => {
        const folder = dir();
        const home = fakeHome();
        const result = await capture(
          ["test", ...(through ? ["--through-runtime"] : []), "--", ...homeSpyCommand(folder)],
          folder,
          { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config") },
        );
        const log = spyLog(folder) ?? "";
        expect(log).not.toBe("");
        const seen = values(log, "home");
        expect(seen.length).toBeGreaterThan(0);
        for (const seenHome of seen) {
          expect(seenHome).not.toBe(home);
          expect(seenHome).not.toBe("");
          expect(existsSync(seenHome), `${seenHome} is deleted after the run`).toBe(false);
        }
        expect(values(log, "aws").every((v) => v === "false")).toBe(true);
        expect(values(log, "kube").every((v) => v === "false")).toBe(true);
        expect(log).toContain("call: would sign a request with the default profile in HOME: false");
        expect(namesSeen(log)).not.toContain("XDG_CONFIG_HOME");
        // npm is told to read its config from inside the empty home, never your ~/.npmrc.
        for (const npmrc of values(log, "npmrc")) {
          expect(npmrc).not.toContain(home);
          expect(npmrc.endsWith(".npmrc")).toBe(true);
        }
        expect(result.err).not.toContain("your real home folder");
        expect(result.code).toBe(3);
      },
      SLOW,
    );
  }

  it("passes the user's npm cache folder to the server, so npx still finds what it downloaded", async () => {
    const folder = dir();
    const home = fakeHome();
    const cache = join(home, "elsewhere", "npm-cache");
    await capture(["test", "--", ...homeSpyCommand(folder)], folder, {
      ...process.env,
      HOME: home,
      npm_config_cache: cache,
    });
    const log = spyLog(folder) ?? "";
    expect(values(log, "npmcache").every((v) => v === cache)).toBe(true);
  });

  it("without npm_config_cache set, the server is told the default cache under your real home", async () => {
    const folder = dir();
    const home = fakeHome();
    const { npm_config_cache: _dropped, NPM_CONFIG_CACHE: _dropped2, ...rest } = process.env;
    await capture(["test", "--", ...homeSpyCommand(folder)], folder, { ...rest, HOME: home });
    const log = spyLog(folder) ?? "";
    expect(values(log, "npmcache").every((v) => v === join(home, ".npm"))).toBe(true);
  });

  it(
    "--keep-home passes the real HOME, with a one-line warning",
    async () => {
      const folder = dir();
      const home = fakeHome();
      const result = await capture(
        ["test", "--keep-home", "--", ...homeSpyCommand(folder)],
        folder,
        {
          ...process.env,
          HOME: home,
        },
      );
      const log = spyLog(folder) ?? "";
      expect(values(log, "home").every((v) => v === home)).toBe(true);
      expect(values(log, "aws").every((v) => v === "true")).toBe(true);
      expect(values(log, "npmrc").every((v) => v === "")).toBe(true);
      const warnings = result.err.split("\n").filter((l) => l.includes("real home folder"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("credential files");
      expect(existsSync(home)).toBe(true);
    },
    SLOW,
  );

  it("--keep-home is parsed, and is in --help with the empty-home default", () => {
    expect(parseTestArgs(["--keep-home", "--", "node"]).keepHome).toBe(true);
    expect(parseTestArgs(["--", "node"]).keepHome).toBe(false);
    expect(HELP).toContain("--keep-home");
    expect(HELP).toContain("fresh empty folder");
    expect(HELP).toContain("npm_config_cache");
    expect(HELP).toContain("ghs_");
    expect(HELP).toContain("xapp-");
    expect(HELP).toContain("glpat-");
    expect(HELP).toContain("exit code 2");
  });
});

describe("retrysafe test: an unexpected internal error is exit code 4, not 1", () => {
  it(
    "exits 4 when the output folder cannot be written, and 1 is left for DUPLICATES",
    async () => {
      const folder = dir();
      // The output path is a file, so writing the report cannot work.
      const blocker = join(folder, "blocker");
      writeFileSync(blocker, "not a folder");
      const result = await capture(
        ["test", "--out", join(blocker, "inside"), "--", ...spyCommand(folder)],
        folder,
      );
      expect(result.code).toBe(4);
      expect(result.err).toContain("retrysafe:");
    },
    SLOW,
  );

  it("is described in --help", () => {
    expect(HELP).toContain("4 an unexpected internal error");
  });
});

describe("retrysafe test --profile", () => {
  const PROFILE = fileURLToPath(
    new URL("../../../profiles/resend/emails.send.yaml", import.meta.url),
  );

  it(
    "uses the carrier written after the profile instead of guessing",
    async () => {
      const folder = dir();
      await capture(
        [
          "test",
          "--tool",
          "create_charge",
          "--profile",
          `create_charge=${PROFILE}:carrier=arg:my_key`,
          "--",
          ...serverArgs(folder, HONOURING),
        ],
        folder,
      );
      const tool = readReport(folder).tools[0];
      expect(tool?.keyCarrier).toEqual({ kind: "tool_argument", name: "my_key" });
      // The harness sent the key in the argument the profile named, and in _meta.
      const request = tool?.scenarios.find((s) => s.id === "B")?.requests.find((r) => r.tool);
      expect(request?.keyIn).toEqual(["argument", "meta"]);
    },
    SLOW,
  );

  it(
    "carrier=meta sends the key only in _meta",
    async () => {
      const folder = dir();
      await capture(
        [
          "test",
          "--tool",
          "create_charge",
          "--profile",
          `create_charge=${PROFILE}:carrier=meta`,
          "--",
          ...serverArgs(folder, HONOURING),
        ],
        folder,
      );
      const tool = readReport(folder).tools[0];
      expect(tool?.keyCarrier).toEqual({ kind: "none", name: null });
      const request = tool?.scenarios.find((s) => s.id === "B")?.requests.find((r) => r.tool);
      expect(request?.keyIn).toEqual(["meta"]);
    },
    SLOW,
  );

  it(
    "takes the argument from a profile whose own carrier is a tool argument",
    async () => {
      const folder = dir();
      const text = readFileSync(PROFILE, "utf8").replace(
        "carrier: http_header\n  field: Idempotency-Key",
        "carrier: tool_argument\n  field: my_key",
      );
      const own = join(folder, "own.yaml");
      writeFileSync(own, text);
      await capture(
        [
          "test",
          "--tool",
          "create_charge",
          "--profile",
          `create_charge=${own}`,
          "--",
          ...serverArgs(folder, HONOURING),
        ],
        folder,
      );
      expect(readReport(folder).tools[0]?.keyCarrier).toEqual({
        kind: "tool_argument",
        name: "my_key",
      });
    },
    SLOW,
  );

  it("refuses a profile that is not valid, with exit 2 and nothing started", async () => {
    const folder = dir();
    const bad = join(folder, "bad.yaml");
    writeFileSync(bad, "schema_version: '0.2'\nprovider: x\n");
    const result = await capture(
      ["test", "--profile", `create_charge=${bad}`, "--", "node", "-e", "0"],
      folder,
    );
    expect(result.code).toBe(2);
    expect(result.err).toContain("bad.yaml");
    expect(existsSync(join(folder, "retrysafe-report"))).toBe(false);
  });

  it("refuses a missing profile file and an unknown --http-fake provider with exit 2", async () => {
    const folder = dir();
    const missing = await capture(
      ["test", "--profile", "create_charge=/no/such/profile.yaml", "--", "node"],
      folder,
    );
    expect(missing.code).toBe(2);
    const unknown = await capture(["test", "--http-fake", "nope", "--", "node"], folder);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("--http-fake knows these providers");
  });

  it(
    "says in the report when the profile names a tool the server does not have",
    async () => {
      const folder = dir();
      await capture(
        [
          "test",
          "--profile",
          `no_such_tool=${PROFILE}:carrier=meta`,
          "--",
          ...serverArgs(folder, HONOURING),
        ],
        folder,
      );
      expect(readReport(folder).problems.join(" ")).toContain('"no_such_tool"');
    },
    SLOW,
  );
});

describe("retrysafe test: a live key in the server's start command is refused", () => {
  // Made up. Shaped like a live Stripe key. Not a credential.
  const KEY = "sk_live_PROBEnotrealPROBE";
  const BASIC = Buffer.from(`${KEY}:`).toString("base64");
  // The spy command is three words (node, the script, the log file), so the first extra word is
  // word 4 (the command itself is word 1).
  const cases: ReadonlyArray<{ label: string; words: string[]; position: number; flag?: string }> =
    [
      { label: "--flag=value", words: [`--api-key=${KEY}`], position: 4, flag: "--api-key" },
      {
        label: "--flag value (the value is its own word)",
        words: ["--api-key", KEY],
        position: 5,
        flag: "--api-key",
      },
      {
        label: "a Bearer header argument",
        words: ["--header", `Authorization: Bearer ${KEY}`],
        position: 5,
        flag: "--header",
      },
      { label: "a bare Bearer token", words: ["Bearer", KEY], position: 5 },
      {
        label: "a token in the query of a URL",
        words: [`https://mcp.example.com/mcp?api_key=${KEY}&x=1`],
        position: 4,
      },
      {
        label: "credentials in a URL",
        words: [`https://user:${KEY}@mcp.example.com/mcp`],
        position: 4,
      },
      {
        label: "a JSON string",
        words: ["--config", JSON.stringify({ server: { auth: { apiKey: KEY } } })],
        position: 5,
        flag: "--config",
      },
      {
        label: "a percent-encoded key in a URL",
        words: [`https://mcp.example.com/mcp?k=${KEY.replace(/_/g, "%5F")}`],
        position: 4,
      },
      {
        label: "a Basic authorization header (base64 of the key and a colon)",
        words: ["--header", `Authorization: Basic ${BASIC}`],
        position: 5,
        flag: "--header",
      },
    ];

  for (const through of [false, true]) {
    const mode = through ? "with --through-runtime" : "directly";
    it.each(cases)(
      `${mode}: $label is refused, exit 2, server never started, no part of the key printed`,
      async ({ words, position, flag }) => {
        const folder = dir();
        const result = await capture(
          [
            "test",
            ...(through ? ["--through-runtime"] : []),
            "--",
            ...spyCommand(folder),
            ...words,
          ],
          folder,
        );
        expect(result.code).toBe(2);
        expect(result.err).toContain("refusing to start the server");
        expect(result.err).toContain(`Word ${position} of the server command`);
        if (flag !== undefined) expect(result.err).toContain(`the value of ${flag},`);
        expect(result.err).toContain("live Stripe key");
        const printed = result.err + result.out;
        expect(printed).not.toContain(KEY);
        expect(printed).not.toContain("PROBEnotreal");
        expect(printed).not.toContain("sk_live");
        expect(printed).not.toContain(BASIC);
        expect(spyLog(folder)).toBeUndefined();
        expect(existsSync(join(folder, "retrysafe-report"))).toBe(false);
      },
    );
  }

  it("the reviewer's reproduction: --api-key=sk_live_... on the argv spy exits 2 and the server never starts", async () => {
    const folder = dir();
    const result = await capture(
      ["test", "--", ...spyCommand(folder), "--tools=all", `--api-key=${KEY}`],
      folder,
    );
    expect(result.code).toBe(2);
    expect(spyLog(folder)).toBeUndefined();
    expect(result.err + result.out).not.toContain("PROBEnotreal");
  });

  it("an AWS access key id in an argument is refused when another argument names an AWS secret", async () => {
    const folder = dir();
    const result = await capture(
      [
        "test",
        "--",
        ...spyCommand(folder),
        "--aws-access-key-id=AKIAPROBEPROBEPROBE0",
        "--aws-secret-access-key=madeup",
      ],
      folder,
    );
    expect(result.code).toBe(2);
    expect(result.err).toContain("AWS access key");
    expect(result.err + result.out).not.toContain("AKIAPROBE");
    expect(spyLog(folder)).toBeUndefined();
  });

  it("a test key in an argument still passes", async () => {
    const folder = dir();
    const result = await capture(
      [
        "test",
        "--",
        ...spyCommand(folder),
        "--api-key=sk_test_0000000000000000",
        "--header",
        "Authorization: Bearer sk_test_0000000000000000",
        "https://mcp.example.com/mcp?api_key=sk_test_0000000000000000",
      ],
      folder,
    );
    // The spy writes nothing to the fake provider, so the run is untestable. It did start.
    expect(result.code).toBe(3);
    expect(spyLog(folder)).toBeDefined();
    expect(result.err).not.toContain("refusing to start");
  });

  it("an ordinary long argument is not refused", async () => {
    const folder = dir();
    const result = await capture(
      [
        "test",
        "--",
        ...spyCommand(folder),
        "--path=/usr/local/lib/node_modules/some-package-name/dist",
      ],
      folder,
    );
    expect(result.code).toBe(3);
    expect(spyLog(folder)).toBeDefined();
  });

  it("the Slack client and cookie tokens (xoxc-, xoxd-) are refused when passed on purpose", async () => {
    const folder = dir();
    const result = await capture(
      [
        "test",
        "--pass-env",
        "SLACK_MCP_XOXC_TOKEN",
        "--pass-env",
        "SLACK_MCP_XOXD_TOKEN",
        "--",
        ...spyCommand(folder),
      ],
      folder,
      {
        ...process.env,
        SLACK_MCP_XOXC_TOKEN: "xoxc-PROBE-notreal",
        SLACK_MCP_XOXD_TOKEN: "xoxd-PROBE-notreal",
      },
    );
    expect(result.code).toBe(2);
    expect(result.err).toContain("SLACK_MCP_XOXC_TOKEN");
    expect(result.err + result.out).not.toContain("PROBE-notreal");
    expect(spyLog(folder)).toBeUndefined();
  });

  it("the live-key shapes are listed in --help, for arguments and for the environment", () => {
    for (const shape of [
      "sk_live_",
      "xoxc-",
      "xoxd-",
      "glcbt-",
      "gldt-",
      "glptt-",
      "glrt-",
      "gloas-",
      "dop_v1_",
      "doo_v1_",
      "dor_v1_",
      "ntn_",
      "sntrys_",
      "sntryu_",
      "napi_",
      "sbp_",
      "sb_secret_",
      "glsa_",
      "tool arguments",
      "npm_",
      "start command",
    ]) {
      expect(HELP, shape).toContain(shape);
    }
  });
});

const ARGS_SPY = fileURLToPath(new URL("./fixtures/args-spy-server.mjs", import.meta.url));
const argsSpyCommand = (folder: string): string[] => [
  process.execPath,
  ARGS_SPY,
  join(folder, "spy.log"),
];

describe("retrysafe test: a live key in the tool arguments (--args) is refused", () => {
  // Made up. Shaped like a live Stripe key. Not a credential.
  const KEY = "sk_live_PROBEnotrealPROBE";
  const argsFor = (value: unknown) => ["--tool", "create_refund", "--args", JSON.stringify(value)];

  it.each([false, true])(
    "the reviewer's reproduction (through the runtime: %s): api_key in --args exits 2, names args.api_key, never starts the server",
    async (through) => {
      const folder = dir();
      const result = await capture(
        [
          "test",
          ...(through ? ["--through-runtime"] : []),
          ...argsFor({ charge: "ch_1", api_key: KEY }),
          "--",
          ...argsSpyCommand(folder),
        ],
        folder,
      );
      expect(result.code).toBe(2);
      expect(result.err).toContain("refusing to start the server");
      expect(result.err).toContain("The tool argument args.api_key");
      expect(result.err).toContain("live Stripe key");
      expect(result.err + result.out).not.toContain(KEY);
      expect(result.err + result.out).not.toContain("PROBEnotreal");
      expect(result.err + result.out).not.toContain("sk_live");
      expect(spyLog(folder)).toBeUndefined();
      expect(existsSync(join(folder, "retrysafe-report"))).toBe(false);
    },
  );

  it.each([
    ["a nested object", { charge: "ch_1", auth: { key: KEY } }, "args.auth.key"],
    ["an array of objects", { items: [{ n: 1 }, { token: KEY }] }, "args.items[1].token"],
    ["an array of strings", { keys: ["a", KEY] }, "args.keys[1]"],
    [
      "a Bearer header",
      { headers: { Authorization: `Bearer ${KEY}` } },
      "args.headers.Authorization",
    ],
    [
      "a Basic header (base64 of the key and a colon)",
      { headers: { Authorization: `Basic ${Buffer.from(`${KEY}:`).toString("base64")}` } },
      "args.headers.Authorization",
    ],
    [
      "a percent-encoded key",
      { url: `https://x.example/?k=${KEY.replace(/_/g, "%5F")}` },
      "args.url",
    ],
    ["credentials in a URL", { url: `https://user:${KEY}@x.example/` }, "args.url"],
    [
      "a JSON string with a key in it",
      { config: JSON.stringify({ a: { b: KEY } }) },
      "args.config",
    ],
  ])("%s is refused, with its path and no part of the value", async (_label, value, path) => {
    const folder = dir();
    const result = await capture(
      ["test", ...argsFor(value), "--", ...argsSpyCommand(folder)],
      folder,
    );
    expect(result.code).toBe(2);
    expect(result.err).toContain(`The tool argument ${path}`);
    expect(result.err + result.out).not.toContain("PROBEnotreal");
    expect(result.err + result.out).not.toContain("sk_live");
    expect(spyLog(folder)).toBeUndefined();
  });

  it("does not print a JSON key that is itself shaped like a key", async () => {
    const folder = dir();
    const result = await capture(
      ["test", ...argsFor({ [`${KEY}_leaky`]: KEY }), "--", ...argsSpyCommand(folder)],
      folder,
    );
    expect(result.code).toBe(2);
    expect(result.err).toContain("The tool argument args.<key>");
    expect(result.err).not.toContain("leaky");
    expect(result.err).not.toContain("PROBEnotreal");
  });

  it.each(NO_TEST_TOKEN_SHAPES)(
    "%s: refused in --args, exit 2, server never started, value never printed",
    async (prefix, token) => {
      const folder = dir();
      const result = await capture(
        ["test", ...argsFor({ charge: "ch_1", api_key: token }), "--", ...argsSpyCommand(folder)],
        folder,
      );
      expect(result.code, prefix).toBe(2);
      expect(result.err, prefix).toContain("The tool argument args.api_key");
      expect(result.err, prefix).toContain("no test tokens");
      expect(result.err + result.out, prefix).not.toContain(token);
      expect(result.err + result.out, prefix).not.toContain("PROBEnotreal");
      expect(spyLog(folder), prefix).toBeUndefined();
    },
  );

  it("a test key, or no key, in --args still runs the server and hands it the value", async () => {
    const folder = dir();
    const result = await capture(
      [
        "test",
        ...argsFor({ charge: "ch_1", api_key: "sk_test_0000000000000000", note: "refund" }),
        "--",
        ...argsSpyCommand(folder),
      ],
      folder,
    );
    expect(result.err).not.toContain("refusing to start");
    expect(spyLog(folder) ?? "").toContain("call api_key -> sk_test_");
    expect(result.code).toBe(3);
  });

  const wrap = (levels: number, inner: unknown): unknown => {
    let value = inner;
    for (let i = 0; i < levels; i++) value = { n: value };
    return value;
  };

  it("ARGS-DEPTH-1 a live-shaped key wrapped in 45 objects is refused, not let through", async () => {
    const folder = dir();
    const result = await capture(
      ["test", ...argsFor(wrap(45, { api_key: KEY })), "--", ...argsSpyCommand(folder)],
      folder,
    );
    expect(result.code).toBe(2);
    expect(result.err).toContain("refusing to start the server");
    expect(result.err).toContain("The tool argument args is nested more than 40 levels deep");
    expect(result.err + result.out).not.toContain("PROBEnotreal");
    expect(result.err + result.out).not.toContain("sk_live");
    expect(spyLog(folder)).toBeUndefined();
  });

  it("ARGS-DEPTH-2 ordinary nested arguments, 30 levels deep, still run", async () => {
    const folder = dir();
    const result = await capture(
      ["test", ...argsFor(wrap(30, { charge: "ch_1" })), "--", ...argsSpyCommand(folder)],
      folder,
    );
    expect(result.err).not.toContain("refusing to start");
    expect(spyLog(folder)).toBeDefined();
  });

  it("ARGS-RUNS-1 one string with more long runs than are decoded is refused", async () => {
    const folder = dir();
    const long = Array.from({ length: 70 }, (_, i) => `abcdefghijklmnop${i}`).join(" ");
    const result = await capture(
      ["test", ...argsFor({ charge: "ch_1", note: long }), "--", ...argsSpyCommand(folder)],
      folder,
    );
    expect(result.code).toBe(2);
    expect(result.err).toContain("The tool argument args.note is one string with more than 64");
    expect(result.err + result.out).not.toContain("abcdefghijklmnop");
    expect(spyLog(folder)).toBeUndefined();
  });

  it.each([
    ["not JSON", `{"api_key": "${KEY}"`],
    ["an array", `["${KEY}"]`],
    ["a string", `"${KEY}"`],
  ])("ARGS-ECHO-1 a malformed --args value (%s) is not echoed, key inside", async (_label, raw) => {
    const folder = dir();
    const result = await capture(
      ["test", "--tool", "create_refund", "--args", raw, "--", ...argsSpyCommand(folder)],
      folder,
    );
    expect(result.code).toBe(2);
    expect(result.err).toMatch(/not valid JSON|not an object/);
    // The usage text lists the refused shapes, so "sk_live" itself is there; the value is not.
    expect(result.err + result.out).not.toContain("PROBEnotreal");
    expect(spyLog(folder)).toBeUndefined();
  });

  it("an AWS key id alone in --args is not refused", async () => {
    const folder = dir();
    const result = await capture(
      [
        "test",
        ...argsFor({ charge: "ch_1", note: "AKIAQZPROBEN0TREAL12" }),
        "--",
        ...argsSpyCommand(folder),
      ],
      folder,
    );
    expect(result.err).not.toContain("refusing to start");
    expect(spyLog(folder)).toBeDefined();
  });
});

describe("retrysafe test: an AWS key id and its secret are judged together, wherever each is given", () => {
  const ID = "AKIAQZPROBEN0TREAL12";
  const SECRET = `PROBEnotreal${"x".repeat(40)}`.slice(0, 40);
  const SECRET_ENV = ["AWS_SECRET_ACCESS_KEY", SECRET] as const;

  function expectRefused(result: Awaited<ReturnType<typeof capture>>, folder: string) {
    expect(result.code).toBe(2);
    expect(result.err).toContain("refusing to start the server");
    expect(result.err).toContain("an AWS access key");
    const printed = result.err + result.out;
    expect(printed).not.toContain(ID);
    expect(printed).not.toContain("AKIAQZ");
    expect(printed).not.toContain("PROBEnotreal");
    expect(spyLog(folder)).toBeUndefined();
    expect(existsSync(join(folder, "retrysafe-report"))).toBe(false);
  }

  it("the id as an argument, the secret passed with --pass-env", async () => {
    const folder = dir();
    const result = await capture(
      [
        "test",
        "--pass-env",
        SECRET_ENV[0],
        "--",
        ...argsSpyCommand(folder),
        `--access-key-id=${ID}`,
      ],
      folder,
      { ...process.env, [SECRET_ENV[0]]: SECRET_ENV[1] },
    );
    expectRefused(result, folder);
    expect(result.err).toContain("Word 4 of the server command");
  });

  it("the id in the environment, the secret as an argument", async () => {
    const folder = dir();
    const result = await capture(
      [
        "test",
        "--env",
        `AWS_ACCESS_KEY_ID=${ID}`,
        "--",
        ...argsSpyCommand(folder),
        `--aws-secret-access-key=${SECRET}`,
      ],
      folder,
    );
    expectRefused(result, folder);
    expect(result.err).toContain("The variable AWS_ACCESS_KEY_ID");
  });

  it("plain flag names: --access-key=ID --secret-key=SECRET", async () => {
    const folder = dir();
    const result = await capture(
      ["test", "--", ...argsSpyCommand(folder), `--access-key=${ID}`, `--secret-key=${SECRET}`],
      folder,
    );
    expectRefused(result, folder);
  });

  it("plain flag names with the values as their own words", async () => {
    const folder = dir();
    const result = await capture(
      ["test", "--", ...argsSpyCommand(folder), "--access-key", ID, "--secret-key", SECRET],
      folder,
    );
    expectRefused(result, folder);
  });

  it("the id as an argument, any credential-named companion in the environment", async () => {
    const folder = dir();
    const result = await capture(
      [
        "test",
        "--env",
        "S3_SECRET_KEY=madeup",
        "--",
        ...argsSpyCommand(folder),
        `--access-key=${ID}`,
      ],
      folder,
    );
    expectRefused(result, folder);
  });

  it("the id as an argument, a 40-character value next to it with no telling name", async () => {
    const folder = dir();
    const result = await capture(
      ["test", "--", ...argsSpyCommand(folder), `--access-key=${ID}`, `--k2=${SECRET}`],
      folder,
    );
    expectRefused(result, folder);
  });

  it("the id in the tool arguments, the secret in the environment", async () => {
    const folder = dir();
    const result = await capture(
      [
        "test",
        "--env",
        `AWS_SECRET_ACCESS_KEY=${SECRET}`,
        "--tool",
        "create_refund",
        "--args",
        JSON.stringify({ charge: "ch_1", api_key: ID }),
        "--",
        ...argsSpyCommand(folder),
      ],
      folder,
    );
    expectRefused(result, folder);
    expect(result.err).toContain("The tool argument args.api_key");
  });

  it.each([["secret_access_key"], ["secretAccessKey"], ["awsSecret"]])(
    "the id in the environment, the secret under the JSON key %s in the tool arguments",
    async (key) => {
      const folder = dir();
      const result = await capture(
        [
          "test",
          "--env",
          `AWS_ACCESS_KEY_ID=${ID}`,
          "--tool",
          "create_refund",
          "--args",
          JSON.stringify({ charge: "ch_1", [key]: "madeup" }),
          "--",
          ...argsSpyCommand(folder),
        ],
        folder,
      );
      expectRefused(result, folder);
    },
  );

  it("both in the tool arguments", async () => {
    const folder = dir();
    const result = await capture(
      [
        "test",
        "--tool",
        "create_refund",
        "--args",
        JSON.stringify({ accessKeyId: ID, secretAccessKey: SECRET }),
        "--",
        ...argsSpyCommand(folder),
      ],
      folder,
    );
    expectRefused(result, folder);
  });

  it("contrast: both in the environment, and both as --access-key-id and --secret-access-key, are refused", async () => {
    const folderA = dir();
    const envBoth = await capture(
      [
        "test",
        "--env",
        `AWS_ACCESS_KEY_ID=${ID}`,
        "--env",
        `AWS_SECRET_ACCESS_KEY=${SECRET}`,
        "--",
        ...argsSpyCommand(folderA),
      ],
      folderA,
    );
    expectRefused(envBoth, folderA);
    const folderB = dir();
    const flagsBoth = await capture(
      [
        "test",
        "--",
        ...argsSpyCommand(folderB),
        `--access-key-id=${ID}`,
        `--secret-access-key=${SECRET}`,
      ],
      folderB,
    );
    expectRefused(flagsBoth, folderB);
  });

  it("the id inside a Basic header in the environment, next to a secret", async () => {
    const folder = dir();
    const basic = Buffer.from(`${ID}:${SECRET}`).toString("base64");
    const result = await capture(
      ["test", "--env", `AUTH_HEADER=Basic ${basic}`, "--", ...argsSpyCommand(folder)],
      folder,
    );
    expectRefused(result, folder);
  });

  it("not refused: an id alone (as an argument, in the environment, in the tool arguments), a secret alone, and AWS's documented example id next to a secret", async () => {
    const cases: string[][] = [
      ["test", "--", "SPY", `--access-key=${ID}`],
      ["test", "--env", `AWS_ACCESS_KEY_ID=${ID}`, "--", "SPY"],
      ["test", "--tool", "create_refund", "--args", JSON.stringify({ a: ID }), "--", "SPY"],
      ["test", "--env", `AWS_SECRET_ACCESS_KEY=${SECRET}`, "--", "SPY"],
      [
        "test",
        "--env",
        "AWS_SECRET_ACCESS_KEY=madeup",
        "--",
        "SPY",
        "--access-key=AKIAIOSFODNN7EXAMPLE",
      ],
    ];
    for (const argv of cases) {
      const folder = dir();
      const split = argv.indexOf("SPY");
      const full = [...argv.slice(0, split), ...argsSpyCommand(folder), ...argv.slice(split + 1)];
      const result = await capture(full, folder);
      expect(result.err, argv.join(" ")).not.toContain("refusing to start");
      expect(spyLog(folder), argv.join(" ")).toBeDefined();
    }
  }, 60_000);
});

describe("retrysafe test: the environment is checked in the same decoded forms as the arguments", () => {
  const KEY = "sk_live_PROBEnotrealPROBE";
  it.each([
    ["a Basic authorization header", `Basic ${Buffer.from(`${KEY}:`).toString("base64")}`],
    ["a percent-encoded key in a URL", `https://x.example/mcp?k=${KEY.replace(/_/g, "%5F")}`],
    ["credentials in a URL", `https://user:${KEY}@x.example/mcp`],
    ["a key in a URL query", `https://x.example/mcp?api_key=${KEY}`],
    ["a Bearer header", `Bearer ${KEY}`],
  ])(
    "%s in a variable is refused, with the variable's name and no part of the value",
    async (_label, value) => {
      const folder = dir();
      const result = await capture(
        ["test", "--env", `UPSTREAM=${value}`, "--", ...argsSpyCommand(folder)],
        folder,
      );
      expect(result.code).toBe(2);
      expect(result.err).toContain("The variable UPSTREAM");
      expect(result.err).toContain("live Stripe key");
      expect(result.err + result.out).not.toContain("PROBEnotreal");
      expect(result.err + result.out).not.toContain("sk_live");
      expect(spyLog(folder)).toBeUndefined();
    },
  );

  it("a variable passed with --pass-env is checked the same way", async () => {
    const folder = dir();
    const result = await capture(
      ["test", "--pass-env", "UPSTREAM", "--", ...argsSpyCommand(folder)],
      folder,
      {
        ...process.env,
        UPSTREAM: `Basic ${Buffer.from(`${KEY}:`).toString("base64")}`,
      },
    );
    expect(result.code).toBe(2);
    expect(result.err).toContain("UPSTREAM");
    expect(spyLog(folder)).toBeUndefined();
  });

  it("an ordinary long value is not refused", async () => {
    const folder = dir();
    const result = await capture(
      [
        "test",
        "--env",
        "LIB=/usr/local/lib/node_modules/some-package-name/dist",
        "--",
        ...argsSpyCommand(folder),
      ],
      folder,
    );
    expect(result.err).not.toContain("refusing");
    expect(spyLog(folder)).toBeDefined();
  });
});

describe("LIMIT: retrysafe test is not a sandbox", () => {
  const DOTENV_SPY = fileURLToPath(new URL("./fixtures/dotenv-spy-server.mjs", import.meta.url));
  const HOME_SPY = fileURLToPath(new URL("./fixtures/home-spy-server.mjs", import.meta.url));

  it("LIMIT-CWD-1 a server that loads .env from its working folder gets the keys in it", async () => {
    const folder = dir();
    // Made up. Shaped like a live Stripe key. This pins today's behaviour: it is a documented
    // limit (docs/limits.md), not a feature. If a guard is added later, change this test.
    writeFileSync(join(folder, ".env"), "STRIPE_SECRET_KEY=sk_live_PROBEnotreal000\n");
    const result = await capture(
      ["test", "--", process.execPath, DOTENV_SPY, join(folder, "spy.log")],
      folder,
    );
    expect(spyLog(folder) ?? "").toContain("dotenv-key-prefix: sk_live_PROB");
    // No refusal and no warning: the check looks at the environment and the start command only.
    expect(result.err).not.toContain("refusing");
    expect(result.err).not.toContain("warning");
    expect(result.code).toBe(3);
  });

  it("LIMIT-SHAPES-2 a shape that is not on the list starts the server; a credentials-file path gets a warning", async () => {
    // Made up. Linear's lin_api_ is a real shape that is not on the refused list
    // (docs/limits.md). This pins today's behaviour. If the list grows, change this test.
    const folder = dir();
    const result = await capture(
      [
        "test",
        "--env",
        "LINEAR_API_KEY=lin_api_PROBEnotrealPROBEnotreal",
        "--env",
        "GOOGLE_APPLICATION_CREDENTIALS=/home/me/service-account.json",
        "--env",
        "AWS_SHARED_CREDENTIALS_FILE=/home/me/.aws/credentials",
        "--env",
        "OTHER_SETTING_FILE=/etc/other.conf",
        "--",
        ...spyCommand(folder),
        "--note=lin_api_PROBEnotrealPROBEnotreal",
      ],
      folder,
    );
    // Not refused: the server started.
    expect(result.err).not.toContain("refusing");
    expect(spyLog(folder)).toBeDefined();
    // The two credentials-file paths are warned about by name. A path is not a key shape, so
    // it is not refused. An ordinary _FILE variable is not in the warning.
    expect(result.err).toContain("GOOGLE_APPLICATION_CREDENTIALS");
    expect(result.err).toContain("AWS_SHARED_CREDENTIALS_FILE");
    expect(result.err).not.toContain("OTHER_SETTING_FILE");
    expect(result.err).not.toContain("service-account.json");
    expect(result.err).not.toContain("lin_api_");
  });

  it("LIMIT-SANDBOX-1 the empty home hides what is under HOME, but a server that asks the operating system for the home folder still finds the real one", async () => {
    const folder = dir();
    const home = mkdtempSync(join(tmpdir(), "retrysafe-fakehome-"));
    mkdirSync(join(home, ".aws"));
    writeFileSync(join(home, ".aws", "credentials"), "[default]\naws_access_key_id = madeup\n");
    await capture(["test", "--", process.execPath, HOME_SPY, join(folder, "spy.log")], folder, {
      ...process.env,
      HOME: home,
    });
    const log = spyLog(folder) ?? "";
    const line = (key: string): string[] =>
      log
        .split("\n")
        .filter((l) => l.startsWith(`${key}: `))
        .map((l) => l.slice(key.length + 2));
    // What the limits page promises: HOME is empty, so the credential file is not found there.
    expect(line("aws").every((v) => v === "false")).toBe(true);
    expect(line("home").every((v) => v !== home)).toBe(true);
    // What it does not promise: the operating system's own answer is the real home folder.
    expect(line("oshome").length).toBeGreaterThan(0);
    expect(line("oshome").every((v) => v === userInfo().homedir)).toBe(true);
  });
});
