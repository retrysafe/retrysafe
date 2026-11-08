import { describe, expect, it } from "vitest";
import {
  ALLOWED_ENV_NAMES,
  ALLOWED_ENV_NAMES_WINDOWS,
  ALLOWED_ENV_PREFIX,
  buildServerEnv,
  credentialWarning,
  findLiveKey,
  findLiveKeyIn,
  findLiveKeyInCommand,
  KEEP_HOME_WARNING,
  LiveKeyRefusedError,
  liveKeyMessage,
  packageCacheEnv,
  ServerEnvError,
  type ServerHome,
} from "../src/index.ts";

// Shaped like live keys but made up. Never a real credential.
const LIVE_STRIPE = "sk_live_0000000000000000madeup";
const LIVE_AWS = "AKIAABCDEFGHIJKLMNOP";

const REAL: ServerHome = { kind: "real" };
const EMPTY: ServerHome = { kind: "empty", dir: "/work/home" };
const NOTHING_EXISTS = (): boolean => false;

describe("the default environment for a server under test", () => {
  it("is exactly the documented allow-list", () => {
    expect([...ALLOWED_ENV_NAMES].sort()).toEqual(
      ["HOME", "LANG", "PATH", "SHELL", "TERM", "TMP", "TEMP", "TMPDIR", "TZ", "USER"].sort(),
    );
    expect(ALLOWED_ENV_PREFIX).toBe("LC_");
    expect([...ALLOWED_ENV_NAMES_WINDOWS].sort()).toEqual(
      ["COMSPEC", "PATHEXT", "SYSTEMROOT", "WINDIR"].sort(),
    );
  });

  it("keeps the allow-list and the harness's own variables, and drops everything else", () => {
    const { env, credentialNames } = buildServerEnv({
      parent: {
        PATH: "/usr/bin",
        HOME: "/home/me",
        USER: "me",
        LANG: "en_GB.UTF-8",
        LC_ALL: "C",
        TZ: "UTC",
        TMPDIR: "/tmp",
        SHELL: "/bin/zsh",
        TERM: "xterm",
        STRIPE_SECRET_KEY: LIVE_STRIPE,
        RESEND_API_KEY: "re_madeup",
        AWS_SECRET_ACCESS_KEY: "madeup",
        NODE_OPTIONS: "--inspect",
        SYSTEMROOT: "C:\\Windows",
      },
      harness: { RETRYSAFE_FAKE_PROVIDER_STATE: "/work/state.jsonl" },
      platform: "linux",
      home: REAL,
    });
    expect(Object.keys(env).sort()).toEqual(
      [
        "HOME",
        "LANG",
        "LC_ALL",
        "PATH",
        "RETRYSAFE_FAKE_PROVIDER_STATE",
        "SHELL",
        "TERM",
        "TMPDIR",
        "TZ",
        "USER",
      ].sort(),
    );
    expect(env.HOME).toBe("/home/me");
    expect(credentialNames).toEqual([]);
  });

  it("also keeps the Windows variables on Windows, whatever their case", () => {
    const { env } = buildServerEnv({
      parent: { Path: "C:\\bin", SystemRoot: "C:\\Windows", COMSPEC: "cmd.exe", Secret: "x" },
      platform: "win32",
      home: REAL,
    });
    expect(Object.keys(env).sort()).toEqual(["COMSPEC", "Path", "SystemRoot"]);
  });
});

describe("the home folder the server under test sees", () => {
  const parent = {
    PATH: "/usr/bin",
    HOME: "/Users/me",
    USER: "me",
    XDG_CONFIG_HOME: "/Users/me/.config",
    XDG_DATA_HOME: "/Users/me/.local/share",
    XDG_CACHE_HOME: "/Users/me/.cache",
    KUBECONFIG: "/Users/me/.kube/config",
    AWS_SHARED_CREDENTIALS_FILE: "/Users/me/.aws/credentials",
    GOOGLE_APPLICATION_CREDENTIALS: "/Users/me/gcp.json",
  };

  it("is a fresh empty folder by default: HOME is not the real one", () => {
    const { env, homeExposed } = buildServerEnv({
      parent,
      home: EMPTY,
      platform: "linux",
      exists: NOTHING_EXISTS,
    });
    expect(env.HOME).toBe("/work/home");
    expect(homeExposed).toBe(false);
    // Nothing that points back at the real home, and no XDG folders.
    for (const [name, value] of Object.entries(env)) {
      if (name === "npm_config_cache") continue;
      expect(value, name).not.toContain("/Users/me");
    }
    expect(env.XDG_CONFIG_HOME).toBeUndefined();
    expect(env.XDG_DATA_HOME).toBeUndefined();
    expect(env.XDG_CACHE_HOME).toBeUndefined();
    expect(env.KUBECONFIG).toBeUndefined();
    expect(env.AWS_SHARED_CREDENTIALS_FILE).toBeUndefined();
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
  });

  it("on Windows sets USERPROFILE to the empty folder too, and never the real one", () => {
    const { env } = buildServerEnv({
      parent: { Path: "C:\\bin", USERPROFILE: "C:\\Users\\me", HOME: "C:\\Users\\me" },
      home: { kind: "empty", dir: "C:\\work\\home" },
      platform: "win32",
      exists: NOTHING_EXISTS,
    });
    expect(env.USERPROFILE).toBe("C:\\work\\home");
    expect(env.HOME).toBe("C:\\work\\home");
    expect(env.npm_config_userconfig).toBe("C:\\work\\home\\.npmrc");
  });

  it("tells npm to read its config from inside the empty home, never ~/.npmrc", () => {
    const { env } = buildServerEnv({
      parent,
      home: EMPTY,
      platform: "linux",
      exists: NOTHING_EXISTS,
    });
    expect(env.npm_config_userconfig).toBe("/work/home/.npmrc");
  });

  it("passes the npm cache folder so npx still finds what it downloaded: the default, or the user's own setting", () => {
    expect(
      buildServerEnv({ parent, home: EMPTY, platform: "linux", exists: NOTHING_EXISTS }).env
        .npm_config_cache,
    ).toBe("/Users/me/.npm");
    expect(
      buildServerEnv({
        parent: { ...parent, npm_config_cache: "/data/npm-cache" },
        home: EMPTY,
        platform: "linux",
        exists: NOTHING_EXISTS,
      }).env.npm_config_cache,
    ).toBe("/data/npm-cache");
  });

  it("passes uv and pip cache folders, and only when they exist (macOS paths)", () => {
    const exists = (path: string): boolean =>
      path === "/Users/me/Library/Caches/uv" || path === "/Users/me/Library/Caches/pip";
    const { env } = buildServerEnv({ parent, home: EMPTY, platform: "darwin", exists });
    expect(env.UV_CACHE_DIR).toBe("/Users/me/Library/Caches/uv");
    expect(env.PIP_CACHE_DIR).toBe("/Users/me/Library/Caches/pip");
    const none = buildServerEnv({
      parent,
      home: EMPTY,
      platform: "darwin",
      exists: NOTHING_EXISTS,
    });
    expect(none.env.UV_CACHE_DIR).toBeUndefined();
    expect(none.env.PIP_CACHE_DIR).toBeUndefined();
  });

  it("finds the Linux uv and pip caches under ~/.cache, or under the user's XDG cache folder, without passing XDG_CACHE_HOME on", () => {
    const seen: string[] = [];
    const exists = (path: string): boolean => {
      seen.push(path);
      return true;
    };
    const home = { PATH: "/bin", HOME: "/home/me" };
    expect(packageCacheEnv(home, "linux", exists)).toEqual({
      npm_config_cache: "/home/me/.npm",
      UV_CACHE_DIR: "/home/me/.cache/uv",
      PIP_CACHE_DIR: "/home/me/.cache/pip",
    });
    expect(packageCacheEnv({ ...home, XDG_CACHE_HOME: "/x/cache" }, "linux", exists)).toEqual({
      npm_config_cache: "/home/me/.npm",
      UV_CACHE_DIR: "/x/cache/uv",
      PIP_CACHE_DIR: "/x/cache/pip",
    });
  });

  it("honours UV_CACHE_DIR and PIP_CACHE_DIR set by the user", () => {
    const out = packageCacheEnv(
      { HOME: "/home/me", UV_CACHE_DIR: "/u", PIP_CACHE_DIR: "/p" },
      "linux",
      NOTHING_EXISTS,
    );
    expect(out.UV_CACHE_DIR).toBe("/u");
    expect(out.PIP_CACHE_DIR).toBe("/p");
  });

  it("passes only cache folders: no config file, nothing under ~/.config, no ~/.npmrc", () => {
    const names = Object.keys(
      packageCacheEnv(
        { HOME: "/home/me", XDG_CONFIG_HOME: "/home/me/.config" },
        "linux",
        () => true,
      ),
    ).sort();
    expect(names).toEqual(["PIP_CACHE_DIR", "UV_CACHE_DIR", "npm_config_cache"]);
    for (const value of Object.values(packageCacheEnv({ HOME: "/home/me" }, "linux", () => true))) {
      expect(value).not.toMatch(/\.npmrc|\.config|credentials|\.aws|\.kube|\.docker/);
    }
  });

  it("--keep-home passes the real HOME, adds no cache variables, and says the home is exposed", () => {
    const { env, homeExposed } = buildServerEnv({ parent, home: REAL, platform: "linux" });
    expect(env.HOME).toBe("/Users/me");
    expect(env.npm_config_userconfig).toBeUndefined();
    expect(env.npm_config_cache).toBeUndefined();
    expect(env.XDG_CONFIG_HOME).toBeUndefined();
    expect(homeExposed).toBe(true);
    expect(KEEP_HOME_WARNING).toContain("real home folder");
    expect(KEEP_HOME_WARNING).toContain("credential files");
  });

  it("--keep-home on Windows also passes USERPROFILE", () => {
    const { env } = buildServerEnv({
      parent: { Path: "C:\\bin", USERPROFILE: "C:\\Users\\me", HOME: "C:\\Users\\me" },
      home: REAL,
      platform: "win32",
    });
    expect(env.USERPROFILE).toBe("C:\\Users\\me");
  });

  it("passing HOME on purpose with --pass-env counts as exposing the real home", () => {
    const { env, homeExposed } = buildServerEnv({
      parent,
      home: EMPTY,
      pass: ["HOME"],
      platform: "linux",
      exists: NOTHING_EXISTS,
    });
    expect(env.HOME).toBe("/Users/me");
    expect(homeExposed).toBe(true);
  });
});

describe("--env and --pass-env", () => {
  it("adds only what was asked for, and warns about credential-looking names", () => {
    const { env, credentialNames } = buildServerEnv({
      parent: { PATH: "/bin", RESEND_API_KEY: "re_madeup", OTHER: "no" },
      set: [
        { name: "STRIPE_SECRET_KEY", value: "sk_test_0000000000" },
        { name: "MODE", value: "fake" },
      ],
      pass: ["RESEND_API_KEY"],
      home: REAL,
    });
    expect(env.STRIPE_SECRET_KEY).toBe("sk_test_0000000000");
    expect(env.RESEND_API_KEY).toBe("re_madeup");
    expect(env.MODE).toBe("fake");
    expect(env.OTHER).toBeUndefined();
    expect([...credentialNames].sort()).toEqual(["RESEND_API_KEY", "STRIPE_SECRET_KEY"]);
    expect(credentialWarning(["RESEND_API_KEY", "STRIPE_SECRET_KEY"])).toBe(
      "warning: RESEND_API_KEY, STRIPE_SECRET_KEY are passed to the server under test. Real calls may reach the real provider unless the server is pointed at the fake provider.",
    );
  });

  it("refuses a pass-env variable that is not set", () => {
    expect(() =>
      buildServerEnv({ parent: { PATH: "/bin" }, pass: ["MISSING"], home: REAL }),
    ).toThrow(ServerEnvError);
  });
});

describe("live provider keys", () => {
  it.each([
    ["Stripe secret", { STRIPE_SECRET_KEY: LIVE_STRIPE }, "STRIPE_SECRET_KEY"],
    ["Stripe restricted", { K: "rk_live_madeup" }, "K"],
    ["Stripe publishable", { K: "pk_live_madeup" }, "K"],
    ["GitHub personal ghp_", { GH: "ghp_madeupmadeupmadeup" }, "GH"],
    ["GitHub OAuth gho_", { GH: "gho_madeupmadeupmadeup" }, "GH"],
    ["GitHub app user ghu_", { GH: "ghu_madeupmadeupmadeup" }, "GH"],
    ["GitHub app installation ghs_", { GH: "ghs_madeupmadeupmadeup" }, "GH"],
    ["GitHub refresh ghr_", { GH: "ghr_madeupmadeupmadeup" }, "GH"],
    ["GitHub fine-grained", { GH: "github_pat_madeup" }, "GH"],
    [
      "GitHub inside a URL",
      { URL: "https://x-access-token:ghs_madeupmadeup@github.com/o/r" },
      "URL",
    ],
    ["Slack bot xoxb-", { SLACK: "xoxb-1-2-madeup" }, "SLACK"],
    ["Slack user xoxp-", { SLACK: "xoxp-1-2-madeup" }, "SLACK"],
    ["Slack xoxa-", { SLACK: "xoxa-1-2-madeup" }, "SLACK"],
    ["Slack xoxr-", { SLACK: "xoxr-1-2-madeup" }, "SLACK"],
    ["Slack xoxs-", { SLACK: "xoxs-1-2-madeup" }, "SLACK"],
    ["Slack xoxe-", { SLACK: "xoxe-1-2-madeup" }, "SLACK"],
    ["Slack app-level xapp-", { SLACK: "xapp-1-A0-2-madeup" }, "SLACK"],
    ["Slack client xoxc-", { SLACK: "xoxc-1-2-madeup" }, "SLACK"],
    ["Slack cookie xoxd-", { SLACK: "xoxd-madeupmadeup" }, "SLACK"],
    ["GitLab glpat-", { GL: "glpat-madeupmadeupmadeup" }, "GL"],
    ["GitLab CI job glcbt-", { GL: "glcbt-madeupmadeupmadeup" }, "GL"],
    ["GitLab deploy gldt-", { GL: "gldt-madeupmadeupmadeup" }, "GL"],
    ["GitLab trigger glptt-", { GL: "glptt-madeupmadeupmadeup" }, "GL"],
    ["GitLab runner glrt-", { GL: "glrt-madeupmadeupmadeup" }, "GL"],
    ["GitLab runner registration glrtr-", { GL: "glrtr-madeupmadeupmadeup" }, "GL"],
    ["GitLab OAuth secret gloas-", { GL: "gloas-madeupmadeupmadeup" }, "GL"],
    ["GitLab SCIM glsoat-", { GL: "glsoat-madeupmadeupmadeup" }, "GL"],
    ["GitLab feed glft-", { GL: "glft-madeupmadeupmadeup" }, "GL"],
    ["GitLab incoming mail glimt-", { GL: "glimt-madeupmadeupmadeup" }, "GL"],
    ["GitLab agent glagent-", { GL: "glagent-madeupmadeupmadeup" }, "GL"],
    ["GitLab workspace glwt-", { GL: "glwt-madeupmadeupmadeup" }, "GL"],
    ["GitLab feature flags glffct-", { GL: "glffct-madeupmadeupmadeup" }, "GL"],
    ["npm", { NPM: `npm_${"a1B2".repeat(9)}` }, "NPM"],
    [
      "AWS next to a secret",
      { AWS_ACCESS_KEY_ID: LIVE_AWS, AWS_SECRET_ACCESS_KEY: "madeup" },
      "AWS_ACCESS_KEY_ID",
    ],
  ])("are found: %s", (_label, env, variable) => {
    expect(findLiveKey(env)?.variable).toBe(variable);
  });

  it("are not found in test keys, a lone AWS id, short npm_ words, or ordinary values", () => {
    expect(findLiveKey({ STRIPE_SECRET_KEY: "sk_test_0000000000" })).toBeUndefined();
    expect(findLiveKey({ RESEND_API_KEY: "re_madeup" })).toBeUndefined();
    expect(findLiveKey({ AWS_ACCESS_KEY_ID: LIVE_AWS })).toBeUndefined();
    expect(findLiveKey({ MODE: "fake", PATH: "/bin" })).toBeUndefined();
    expect(
      findLiveKey({ npm_config_cache: "/Users/me/.npm", X: "npm_config_cache" }),
    ).toBeUndefined();
    expect(findLiveKey({ WORD: "doughs_recipe" })).toBeUndefined();
  });

  it("are refused when passed with --env or --pass-env, and the message never holds the value", () => {
    for (const options of [
      { set: [{ name: "STRIPE_SECRET_KEY", value: LIVE_STRIPE }] },
      { pass: ["STRIPE_SECRET_KEY"] },
    ]) {
      let caught: unknown;
      try {
        buildServerEnv({ parent: { STRIPE_SECRET_KEY: LIVE_STRIPE }, home: REAL, ...options });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(LiveKeyRefusedError);
      const message = (caught as Error).message;
      expect(message).toContain("STRIPE_SECRET_KEY");
      expect(message).toContain("live Stripe key");
      expect(message).not.toContain(LIVE_STRIPE);
      expect(message).not.toContain("0000000000000000");
    }
  });

  it("are refused even when the harness itself supplies them", () => {
    expect(() =>
      buildServerEnv({
        parent: {},
        harness: { SOME_URL_TOKEN: "ghp_madeupmadeupmadeup" },
        home: REAL,
      }),
    ).toThrow(LiveKeyRefusedError);
  });

  it("has a fixed message", () => {
    expect(liveKeyMessage({ variable: "STRIPE_SECRET_KEY", kind: "live Stripe key" })).toBe(
      "refusing to start the server. The variable STRIPE_SECRET_KEY holds what looks like a live Stripe key. retrysafe test only runs against fakes and sandboxes, so it will not pass that to the server. Use a test key, or point the server at the fake provider, and run again.",
    );
  });

  it("keep the not-alphanumeric-before-the-prefix rule for the new prefixes", () => {
    expect(findLiveKey({ W: "highglcbt-word", X: "lowxoxc-word" })).toBeUndefined();
    expect(findLiveKey({ W: "--glcbt-madeup" })?.variable).toBe("W");
  });

  it("are found in the start command, by position, and the message never holds the value", () => {
    const cases: ReadonlyArray<readonly [string[], number, string | undefined]> = [
      [["--api-key=sk_live_madeup0000"], 2, "--api-key"],
      [["--api-key", "sk_live_madeup0000"], 3, "--api-key"],
      [["--header", "Authorization: Bearer glcbt-madeup0000"], 3, "--header"],
      [["https://h.example/mcp?api_key=xoxc-madeup0000"], 2, undefined],
      [["https://u:ghs_madeup0000@h.example/mcp"], 2, undefined],
      [['{"auth":{"key":"sk_live_madeup0000"}}'], 2, undefined],
    ];
    for (const [args, position, flag] of cases) {
      const finding = findLiveKeyInCommand("node", args);
      expect(finding?.argument?.position, args.join(" ")).toBe(position);
      expect(finding?.argument?.flag, args.join(" ")).toBe(flag);
      const message = liveKeyMessage(finding as NonNullable<typeof finding>);
      expect(message).toContain(`Word ${position} of the server command`);
      expect(message).not.toContain("madeup0000");
    }
    expect(findLiveKeyInCommand("sk_live_madeup0000", [])?.argument?.position).toBe(1);
  });

  it("does not print a flag name that is itself shaped like a key", () => {
    const finding = findLiveKeyInCommand("node", ["--sk_live_leaky=sk_live_madeup0000"]);
    expect(finding?.argument?.flag).toBeUndefined();
    expect(liveKeyMessage(finding as NonNullable<typeof finding>)).not.toContain("leaky");
  });

  it("finds nothing in test keys or ordinary arguments", () => {
    expect(
      findLiveKeyInCommand("npx", [
        "-y",
        "@stripe/mcp",
        "--tools=all",
        "--api-key=sk_test_0000000000",
        "https://h.example/mcp?x=1",
        "--aws-access-key-id=AKIAABCDEFGHIJKLMNOP",
      ]),
    ).toBeUndefined();
  });

  it("says plainly that a provider with no test tokens has none, and still never holds the value", () => {
    const finding = findLiveKey({ GITHUB_TOKEN: "ghs_madeupmadeupmadeup" });
    expect(finding).toBeDefined();
    const message = liveKeyMessage(finding as NonNullable<typeof finding>);
    expect(message).toContain("GITHUB_TOKEN");
    expect(message).toContain("GitHub token");
    expect(message).toContain("no test tokens");
    expect(message).toContain("--http-fake");
    expect(message).not.toContain("madeup");
  });
});

// Made up. Shaped like the documented token prefixes of providers with no test mode.
const PROVIDER_TOKENS: ReadonlyArray<readonly [string, string, string]> = [
  ["dop_v1_", "DigitalOcean token", "dop_v1_PROBEnotrealPROBEnotreal"],
  ["doo_v1_", "DigitalOcean token", "doo_v1_PROBEnotrealPROBEnotreal"],
  ["dor_v1_", "DigitalOcean token", "dor_v1_PROBEnotrealPROBEnotreal"],
  ["ntn_", "Notion token", "ntn_PROBEnotrealPROBEnotreal"],
  ["sntrys_", "Sentry token", "sntrys_PROBEnotrealPROBEnotreal"],
  ["sntryu_", "Sentry token", "sntryu_PROBEnotrealPROBEnotreal"],
  ["napi_", "Neon API key", "napi_PROBEnotrealPROBEnotreal"],
  ["sbp_", "Supabase access token", "sbp_PROBEnotrealPROBEnotreal"],
  ["sb_secret_", "Supabase secret key", "sb_secret_PROBEnotrealPROBEnotreal"],
  ["glsa_", "Grafana service account token", "glsa_PROBEnotrealPROBEnotreal"],
];

describe("tokens from providers with no test mode", () => {
  it.each(PROVIDER_TOKENS)(
    "%s is found in the environment, a command word and a tool argument",
    (_prefix, kind, token) => {
      expect(findLiveKeyIn({ env: { X: token } })).toMatchObject({
        variable: "X",
        kind,
        noTestTokens: true,
      });
      expect(
        findLiveKeyIn({ command: "node", args: [`--token=${token}`] })?.argument?.position,
      ).toBe(2);
      expect(
        findLiveKeyIn({ toolArgs: [{ root: "args", value: { a: [{ b: token }] } }] })?.toolArgument
          ?.path,
      ).toBe("args.a[0].b");
    },
  );

  it("is not found in a file name, a path, a short word, or after a letter", () => {
    expect(
      findLiveKeyIn({
        env: {
          A: "/opt/napi_build",
          B: "sbp_x",
          C: "mysbp_PROBEnotrealPROBEnotreal",
          D: "see ntn_ docs",
          E: "/usr/lib/glsa_",
        },
      }),
    ).toBeUndefined();
  });

  it("leaves out the prefixes no provider page could be found for", () => {
    expect(
      findLiveKeyIn({
        env: {
          A: "lin_api_PROBEnotrealPROBEnotreal",
          B: "glc_PROBEnotrealPROBEnotreal",
          C: "pat-na1-00000000-0000-0000-0000-000000000000",
          D: "secret_PROBEnotrealPROBEnotreal",
        },
      }),
    ).toBeUndefined();
  });
});

describe("the tool-arguments check refuses what it cannot finish reading", () => {
  const wrap = (levels: number, inner: unknown): unknown => {
    let value = inner;
    for (let i = 0; i < levels; i++) value = { n: value };
    return value;
  };

  it("JSON deeper than the limit is refused with the root of the path, nothing else", () => {
    const found = findLiveKeyIn({
      toolArgs: [{ root: "args", value: wrap(45, { k: "sk_live_PROBEnotrealPROBE" }) }],
    });
    expect(found).toMatchObject({ unreadable: "depth", toolArgument: { path: "args" } });
    const message = liveKeyMessage(found as NonNullable<typeof found>);
    expect(message).toContain("refusing to start the server");
    expect(message).not.toContain("PROBE");
  });

  it("40 levels still read, and a key at that depth is found as a key", () => {
    expect(
      findLiveKeyIn({ toolArgs: [{ root: "args", value: wrap(30, { k: "ch_1" }) }] }),
    ).toBeUndefined();
    expect(
      findLiveKeyIn({
        toolArgs: [{ root: "args", value: wrap(30, { k: "sk_live_PROBEnotrealPROBE" }) }],
      }),
    ).toMatchObject({ kind: "live Stripe key" });
  });

  it("a string with more long runs than are decoded is refused in the tool arguments only", () => {
    const long = Array.from({ length: 70 }, (_, i) => `abcdefghijklmnop${i}`).join(" ");
    expect(findLiveKeyIn({ toolArgs: [{ root: "args", value: { note: long } }] })).toMatchObject({
      unreadable: "runs",
      toolArgument: { path: "args.note" },
    });
    expect(findLiveKeyIn({ env: { NOTE: long } })).toBeUndefined();
  });

  it("names that point at a credentials file are warned about, and nothing is refused", () => {
    const built = buildServerEnv({
      parent: {},
      home: { kind: "empty", dir: "/nowhere" },
      exists: () => false,
      set: [
        { name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/a/b.json" },
        { name: "AWS_SHARED_CREDENTIALS_FILE", value: "/a/c" },
        { name: "KUBE_TOKEN_FILE", value: "/a/d" },
        { name: "CONFIG_FILE", value: "/a/e" },
      ],
    });
    expect(built.credentialNames).toEqual([
      "GOOGLE_APPLICATION_CREDENTIALS",
      "AWS_SHARED_CREDENTIALS_FILE",
      "KUBE_TOKEN_FILE",
    ]);
  });
});

describe("findLiveKeyIn looks at the environment, the start command and the tool arguments together", () => {
  const ID = "AKIAQZPROBEN0TREAL12";
  const SECRET40 = `PROBEnotreal${"x".repeat(40)}`.slice(0, 40);
  type Input = Parameters<typeof findLiveKeyIn>[0];

  const refused: ReadonlyArray<readonly [string, Input, string]> = [
    [
      "id in env, secret named in env",
      { env: { AWS_ACCESS_KEY_ID: ID, AWS_SECRET_ACCESS_KEY: "m" } },
      "AWS_ACCESS_KEY_ID",
    ],
    [
      "id in env, secret as a flag",
      { env: { AWS_ACCESS_KEY_ID: ID }, command: "n", args: ["--aws-secret-access-key=m"] },
      "AWS_ACCESS_KEY_ID",
    ],
    [
      "id as a flag, secret in env",
      { env: { AWS_SECRET_ACCESS_KEY: "m" }, command: "n", args: [`--access-key-id=${ID}`] },
      "word 2",
    ],
    [
      "plain flag names",
      { command: "n", args: [`--access-key=${ID}`, "--secret-key=m"] },
      "word 2",
    ],
    [
      "an id word and a secret word",
      { command: "n", args: ["--access-key", ID, "--secret-key", "m"] },
      "word 3",
    ],
    [
      "a session token as the companion",
      { env: { AWS_SESSION_TOKEN: "m" }, command: "n", args: ["--key=ASIAQZPROBEN0TREAL12"] },
      "word 2",
    ],
    [
      "id in tool args, secret in env",
      { env: { AWS_SECRET_ACCESS_KEY: "m" }, toolArgs: [{ root: "args", value: { k: ID } }] },
      "args.k",
    ],
    [
      "id in env, secret under a JSON key",
      {
        env: { AWS_ACCESS_KEY_ID: ID },
        toolArgs: [{ root: "args", value: { cfg: { secretAccessKey: 1 } } }],
      },
      "AWS_ACCESS_KEY_ID",
    ],
    [
      "id in a word, 40 characters in the next word",
      { command: "n", args: [`--a=${ID}`, SECRET40] },
      "word 2",
    ],
    [
      "id and secret in one JSON word",
      {
        command: "n",
        args: [JSON.stringify({ accessKeyId: ID, secretAccessKey: "m" })],
      },
      "word 2",
    ],
    [
      "id:secret in one Basic header in env",
      { env: { H: `Basic ${Buffer.from(`${ID}:${SECRET40}`).toString("base64")}` } },
      "H",
    ],
  ];

  it.each(refused)("refuses: %s", (_label, input, where) => {
    const found = findLiveKeyIn(input);
    expect(found?.kind).toBe("AWS access key");
    expect(found?.variable).toBe(where);
    const message = liveKeyMessage(found as NonNullable<typeof found>);
    expect(message).not.toContain("AKIAQZ");
    expect(message).not.toContain("ASIAQZ");
    expect(message).toContain("an AWS access key");
  });

  it("passes: an id alone, a secret alone, the documented example id, and unrelated names", () => {
    expect(findLiveKeyIn({ env: { AWS_ACCESS_KEY_ID: ID } })).toBeUndefined();
    expect(
      findLiveKeyIn({ command: "n", args: [`--access-key=${ID}`, "--region=us-east-1"] }),
    ).toBeUndefined();
    expect(findLiveKeyIn({ env: { AWS_SECRET_ACCESS_KEY: "m" } })).toBeUndefined();
    expect(
      findLiveKeyIn({
        env: { AWS_SECRET_ACCESS_KEY: "m" },
        command: "n",
        args: ["--k=AKIAIOSFODNN7EXAMPLE"],
      }),
    ).toBeUndefined();
    expect(
      findLiveKeyIn({ toolArgs: [{ root: "args", value: { id: ID, region: "eu-west-1" } }] }),
    ).toBeUndefined();
  });

  it("SE-FOLDER-1: a 40-character folder path in the copied PATH or TMPDIR is never the secret; the same text given on purpose still is", () => {
    // Exactly 40 letters, digits and slashes between non-matching characters, as a real
    // project folder's node_modules/.bin entry in PATH can be.
    const folder = "/Users/example1/Documents/Projects1/node";
    expect(folder).toHaveLength(40);
    const parent = { PATH: `/usr/bin:${folder}_modules/.bin`, TMPDIR: `${folder}/` };
    const base = { parent, home: EMPTY, exists: () => false, command: "n" };
    expect(() => buildServerEnv({ ...base, args: [`--access-key=${ID}`] })).not.toThrow();
    // Given on purpose, by --env or --pass-env, it is read like any other value.
    expect(() =>
      buildServerEnv({
        ...base,
        set: [{ name: "EXTRA", value: folder }],
        args: [`--access-key=${ID}`],
      }),
    ).toThrow(LiveKeyRefusedError);
    expect(() => buildServerEnv({ ...base, pass: ["PATH"], args: [`--access-key=${ID}`] })).toThrow(
      LiveKeyRefusedError,
    );
    // A copied variable's name still counts, and a live pair elsewhere is still refused.
    expect(() =>
      buildServerEnv({ ...base, args: [`--access-key=${ID}`, "--secret-key=m"] }),
    ).toThrow(LiveKeyRefusedError);
  });

  it("decodes the environment as it decodes arguments", () => {
    const key = "sk_live_PROBEnotrealPROBE";
    for (const value of [
      `Basic ${Buffer.from(`${key}:`).toString("base64")}`,
      `https://h/?k=${key.replace(/_/g, "%5F")}`,
      `https://u:${key}@h/`,
      `https://h/?api_key=${key}`,
    ]) {
      expect(findLiveKey({ V: value })?.variable, value).toBe("V");
    }
  });

  it("names the JSON path, uses a placeholder for a key-shaped JSON key, and never holds the value", () => {
    const key = "sk_live_PROBEnotrealPROBE";
    const found = findLiveKeyIn({
      toolArgs: [{ root: "args", value: { [`${key}_leak`]: { list: ["ok", key] } } }],
    });
    expect(found?.toolArgument?.path).toBe("args.<key>.list[1]");
    const message = liveKeyMessage(found as NonNullable<typeof found>);
    expect(message).toContain("The tool argument args.<key>.list[1]");
    expect(message).not.toContain("PROBE");
    expect(message).not.toContain("leak");
  });

  it("is refused by buildServerEnv with the command and tool arguments given", () => {
    expect(() =>
      buildServerEnv({
        parent: {},
        home: REAL,
        set: [{ name: "AWS_SECRET_ACCESS_KEY", value: "m" }],
        command: "node",
        args: [`--access-key-id=${ID}`],
      }),
    ).toThrow(LiveKeyRefusedError);
    expect(() =>
      buildServerEnv({
        parent: {},
        home: REAL,
        toolArgs: [{ root: "args", value: { api_key: LIVE_STRIPE } }],
      }),
    ).toThrow(/The tool argument args\.api_key/);
  });
});
