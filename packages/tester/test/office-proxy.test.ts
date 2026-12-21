import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildServerEnv,
  carriesLogin,
  LiveKeyRefusedError,
  PROXY_ENV_NAMES,
  proxyOmissionNotice,
  runHarness,
} from "../src/index.ts";
import { downloaderHint, isDownloadingLauncher } from "../src/runner.ts";

const EMPTY = { kind: "empty", dir: "/work/home" } as const;
const NOTHING_EXISTS = (): boolean => false;

describe("proxy and certificate settings", () => {
  const parent = {
    PATH: "/usr/bin",
    HTTPS_PROXY: "http://proxy.corp.example:3128",
    http_proxy: "http://proxy2.corp.example:3128",
    NO_PROXY: "localhost,.corp.example",
    NODE_EXTRA_CA_CERTS: "/etc/ssl/corp-ca.pem",
    SSL_CERT_FILE: "/etc/ssl/cert.pem",
    npm_config_cafile: "/etc/ssl/corp-ca.pem",
    UNRELATED: "nope",
  };

  it("are passed through by default, and nothing else is", () => {
    const { env, credentialNames } = buildServerEnv({
      parent,
      home: EMPTY,
      exists: NOTHING_EXISTS,
      platform: "linux",
    });
    expect(env.HTTPS_PROXY).toBe(parent.HTTPS_PROXY);
    expect(env.http_proxy).toBe(parent.http_proxy);
    expect(env.NO_PROXY).toBe(parent.NO_PROXY);
    expect(env.NODE_EXTRA_CA_CERTS).toBe(parent.NODE_EXTRA_CA_CERTS);
    expect(env.SSL_CERT_FILE).toBe(parent.SSL_CERT_FILE);
    expect(env.npm_config_cafile).toBe(parent.npm_config_cafile);
    expect(env.UNRELATED).toBeUndefined();
    // A proxy login is an address, not a provider key: no credential warning.
    expect(credentialNames).toEqual([]);
  });

  it("are left out when not set", () => {
    const { env } = buildServerEnv({
      parent: { PATH: "/usr/bin" },
      home: EMPTY,
      exists: NOTHING_EXISTS,
      platform: "linux",
    });
    for (const name of PROXY_ENV_NAMES) expect(env[name]).toBeUndefined();
  });

  it("go through the key-shape check, and the refusal says they were passed by default", () => {
    const run = () =>
      buildServerEnv({
        parent: {
          PATH: "/usr/bin",
          HTTPS_PROXY: `http://me:${"ghp"}_0000000000000000000000madeup@proxy:3128`,
        },
        home: EMPTY,
        exists: NOTHING_EXISTS,
        platform: "linux",
      });
    expect(run).toThrow(LiveKeyRefusedError);
    try {
      run();
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("HTTPS_PROXY");
      expect(message).toContain("passes to the server by default");
      expect(message).not.toContain("_0000000000000000000000madeup");
    }
  });

  it("an ordinary proxy login is not refused, and is not passed by default", () => {
    const built = buildServerEnv({
      parent: { PATH: "/usr/bin", ALL_PROXY: "http://user:hunter2@proxy:3128" },
      home: EMPTY,
      exists: NOTHING_EXISTS,
      platform: "linux",
    });
    expect(built.env.ALL_PROXY).toBeUndefined();
    expect(built.omittedProxyNames).toEqual(["ALL_PROXY"]);
  });

  it("a proxy with a user name or password is left out, with one line that never shows the value", () => {
    const secret = "hunter2";
    for (const value of [
      `http://user:${secret}@host:8080`,
      "http://user@host:8080",
      `user:${secret}@host`,
    ]) {
      const built = buildServerEnv({
        parent: { PATH: "/usr/bin", HTTPS_PROXY: value, NO_PROXY: "a@b" },
        home: EMPTY,
        exists: NOTHING_EXISTS,
        platform: "linux",
      });
      expect(built.env.HTTPS_PROXY).toBeUndefined();
      expect(built.env.NO_PROXY).toBe("a@b");
      expect(built.omittedProxyNames).toEqual(["HTTPS_PROXY"]);
      const line = proxyOmissionNotice(built.omittedProxyNames);
      expect(line).toBe(
        "HTTPS_PROXY was not passed because it contains a user name or password; use --pass-env HTTPS_PROXY to pass it.",
      );
      expect(line).not.toContain(secret);
      expect(line).not.toContain("host");
    }
  });

  it("a plain proxy is still passed, with nothing left out", () => {
    const built = buildServerEnv({
      parent: { PATH: "/usr/bin", HTTPS_PROXY: "http://proxy.corp.example:8080/path@x" },
      home: EMPTY,
      exists: NOTHING_EXISTS,
      platform: "linux",
    });
    expect(built.env.HTTPS_PROXY).toBe("http://proxy.corp.example:8080/path@x");
    expect(built.omittedProxyNames).toEqual([]);
    expect(carriesLogin("HTTPS_PROXY", "http://proxy:3128")).toBe(false);
  });

  it("--pass-env passes a proxy with a login, as before", () => {
    const value = "http://user:hunter2@proxy:3128";
    const built = buildServerEnv({
      parent: { PATH: "/usr/bin", HTTPS_PROXY: value },
      pass: ["HTTPS_PROXY"],
      home: EMPTY,
      exists: NOTHING_EXISTS,
      platform: "linux",
    });
    expect(built.env.HTTPS_PROXY).toBe(value);
    expect(built.omittedProxyNames).toEqual([]);
  });
});

describe("a server started by npx or uvx that does not answer", () => {
  it("recognises the launchers", () => {
    expect(isDownloadingLauncher("npx")).toBe(true);
    expect(isDownloadingLauncher("/usr/local/bin/uvx")).toBe(true);
    expect(isDownloadingLauncher("C:\\tools\\npx.cmd")).toBe(true);
    expect(isDownloadingLauncher("node")).toBe(false);
  });

  it("names --pass-env in the hint, and only for the right command and error", () => {
    expect(downloaderHint("no reply to initialize within 10000 ms", "npx")).toContain("--pass-env");
    expect(downloaderHint("no reply to initialize within 10000 ms", "uvx")).toContain(
      "still be downloading",
    );
    expect(downloaderHint("no reply to initialize within 10000 ms", "node")).toBe("");
    expect(downloaderHint("the connection has ended", "npx")).toBe("");
  });

  it("reports the hint in the harness problem", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rs-npx-"));
    try {
      const fake = join(dir, "npx");
      writeFileSync(fake, "#!/bin/sh\nsleep 5\n");
      chmodSync(fake, 0o755);
      const result = await runHarness({
        server: { command: fake, args: [] },
        provider: undefined,
        workdir: dir,
        replyTimeoutMs: 200,
        initializeTimeoutMs: 300,
      });
      expect(result.problems[0]).toContain("no reply to initialize within 300 ms");
      expect(result.problems[0]).toContain("--pass-env");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
