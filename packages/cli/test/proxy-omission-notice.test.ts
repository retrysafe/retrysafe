import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { PROXY_ENV_NAMES } from "@retrysafe/tester";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/index.js";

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

describe("retrysafe test: a proxy address with a login", () => {
  it("is left out, named on stderr, and its value is never printed", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "retrysafe-proxy-"));
    const err = new PassThrough();
    const out = new PassThrough();
    const text: string[] = [];
    err.on("data", (d: Buffer) => text.push(String(d)));
    out.on("data", (d: Buffer) => text.push(String(d)));
    await main(["test", "--tool", "x", "--", process.execPath, "-e", "process.exit(0)"], {
      stdin: new PassThrough(),
      stdout: out,
      stderr: err,
      cwd,
      env: { ...process.env, HTTPS_PROXY: "http://alice:s3cretpw@proxy.example:8080" },
    });
    const all = text.join("");
    expect(all).toContain(
      "retrysafe: HTTPS_PROXY was not passed because it contains a user name or password",
    );
    expect(all).toContain("--pass-env HTTPS_PROXY");
    expect(all).not.toContain("s3cretpw");
    expect(all).not.toContain("alice");
  });
});
