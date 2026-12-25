import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { main } from "../src/index.js";

async function runChild(script: string): Promise<{ code: number; err: string }> {
  const cwd = mkdtempSync(join(tmpdir(), "retrysafe-exit-"));
  const err = new PassThrough();
  const text: string[] = [];
  err.on("data", (d: Buffer) => text.push(String(d)));
  const code = await main(["run", "--", process.execPath, "-e", script], {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: err,
    cwd,
    env: { ...process.env, XDG_STATE_HOME: join(cwd, "state") },
  });
  return { code, err: text.join("") };
}

describe("run says why it ends (a silent exit is a bug)", () => {
  it("names the exit code when the server exits with an error", async () => {
    const r = await runChild("process.exit(3)");
    expect(r.code).toBe(3);
    expect(r.err).toContain("retrysafe: the server exited with code 3.");
  });

  it("names the signal when the server is killed", async () => {
    const r = await runChild("process.kill(process.pid, 'SIGKILL')");
    expect(r.code).toBe(1);
    expect(r.err).toContain("retrysafe: the server was ended by signal SIGKILL.");
  });

  it("says nothing extra when the server ends cleanly", async () => {
    const r = await runChild("process.exit(0)");
    expect(r.code).toBe(0);
    expect(r.err).not.toContain("the server");
  });
});

describe("the demo server answers an older client in the client's revision", () => {
  const server = fileURLToPath(new URL("../../demo/dist/plain-server.js", import.meta.url));
  const init = (v: string): string =>
    `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: v, capabilities: {}, clientInfo: { name: "t", version: "0" } } })}\n`;
  const answer = (v: string): string => {
    const r = spawnSync(process.execPath, [server], { input: init(v), encoding: "utf8" });
    return (JSON.parse(r.stdout.split("\n")[0] ?? "{}") as { result: { protocolVersion: string } })
      .result.protocolVersion;
  };
  it("echoes 2025-11-25 (what mcp-proxy 6.9.0 offers)", () => {
    expect(answer("2025-11-25")).toBe("2025-11-25");
  });
  it("answers 2026-07-28 to a current or unknown client", () => {
    expect(answer("2026-07-28")).toBe("2026-07-28");
    expect(answer("9999-01-01")).toBe("2026-07-28");
  });
});

describe("run says what to do when the ledger folder is not writable", () => {
  // Root may write to a read-only folder, so there is nothing to see under root.
  // Do not use a path under /proc: on Linux, Node's recursive mkdir there never returns.
  it.skipIf(process.getuid?.() === 0)("names --ledger", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "retrysafe-ro-"));
    chmodSync(cwd, 0o500);
    const err = new PassThrough();
    const text: string[] = [];
    err.on("data", (d: Buffer) => text.push(String(d)));
    const code = await main(
      ["run", "--ledger", join(cwd, "nope", "ledger.db"), "--", process.execPath, "-e", ""],
      { stdin: new PassThrough(), stdout: new PassThrough(), stderr: err, cwd, env: process.env },
    );
    expect(code).toBe(1);
    expect(text.join("")).toContain("--ledger");
  });
});
