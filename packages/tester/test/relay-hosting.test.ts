import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CallBudget,
  launchDirect,
  McpTestClient,
  parseRelayArgs,
  type RelayHosting,
  relayCommand,
} from "../src/index.ts";
import { makeTarget } from "./targets.ts";

const made: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "retrysafe-relay-hosting-"));
  made.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("a hosted relay has its own environment and folder (RELAY-HOST)", () => {
  it("RELAY-HOST-1 the relay gets the host's fixed environment and folder, and the server's settings travel in a file", () => {
    const dir = join(scratch(), "relay");
    const serverDir = scratch();
    const hosting: RelayHosting = { env: { PATH: "/usr/bin", HOME: dir }, dir };
    const command = relayCommand(
      [],
      {
        command: "sh",
        args: ["-c", "true"],
        env: { OPENSSL_CONF: "retrysafe-test", NODE_OPTIONS: "--require ./evil.js" },
        exactEnv: true,
        cwd: serverDir,
      },
      hosting,
    );
    // The relay's own process: exactly the host's environment and folder, nothing of the server's.
    expect(command.env).toEqual({ PATH: "/usr/bin", HOME: dir });
    expect(command.exactEnv).toBe(true);
    expect(command.cwd).toBe(dir);
    expect(command.args.join(" ")).not.toContain("retrysafe-test");
    expect(command.args.join(" ")).not.toContain("evil.js");
    // The server's settings and folder are in a file in the host's folder, and named on the line.
    const parsed = parseRelayArgs(command.args.slice(command.args.indexOf("--plan")));
    expect(parsed.serverCwd).toBe(serverDir);
    expect(parsed.serverEnvFile?.startsWith(dir)).toBe(true);
    expect(JSON.parse(readFileSync(parsed.serverEnvFile ?? "", "utf8"))).toEqual({
      OPENSSL_CONF: "retrysafe-test",
      NODE_OPTIONS: "--require ./evil.js",
    });
    expect(parsed.command).toBe("sh");
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it("RELAY-HOST-2 the host can wrap the relay's command (to drop its rights); the server's own command is not wrapped", () => {
    const dir = join(scratch(), "relay");
    const hosting: RelayHosting = {
      env: { PATH: "/usr/bin" },
      dir,
      wrap: (command, args) => ({
        command: "/usr/bin/setpriv",
        args: ["--no-new-privs", command, ...args],
      }),
    };
    const command = relayCommand([], { command: "server-bin", args: ["--x"] }, hosting);
    expect(command.command).toBe("/usr/bin/setpriv");
    expect(command.args[0]).toBe("--no-new-privs");
    expect(command.args[1]).toBe(process.execPath);
    expect(command.args.slice(command.args.indexOf("--"))).toEqual(["--", "server-bin", "--x"]);
  });

  it("RELAY-HOST-3 a relay whose server asks for a runtime setting its own Node reads still starts, and only the server gets the setting", async () => {
    const dir = join(scratch(), "relay");
    const serverDir = scratch();
    mkdirSync(serverDir, { recursive: true });
    // NODE_OPTIONS names a file that does not exist: a Node process that read it would stop at
    // start-up. The server is a shell, which does not read it, and reports what it was given.
    const script = [
      'printf \'{"jsonrpc":"2.0","id":1,"result":{"cwd":"%s","options":"%s","conf":"%s"}}\\n\' "$PWD" "$NODE_OPTIONS" "$OPENSSL_CONF"',
      "read ignored",
    ].join("; ");
    const command = relayCommand(
      [],
      {
        command: "sh",
        args: ["-c", script],
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          NODE_OPTIONS: "--require /definitely/not/a/file.js",
          OPENSSL_CONF: "retrysafe-test",
        },
        exactEnv: true,
        cwd: serverDir,
      },
      { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir }, dir },
    );
    const session = await launchDirect({ server: command, ledgerPath: "", serverId: "t" });
    const heard = new Promise<Record<string, unknown>>((ok) =>
      session.onMessage((message) => ok(message as Record<string, unknown>)),
    );
    const message = await Promise.race([
      heard,
      new Promise<never>((_, fail) => setTimeout(() => fail(new Error("no answer")), 8000)),
    ]);
    session.kill();
    await session.closed;
    const result = message.result as { cwd: string; options: string; conf: string };
    expect(result.options).toBe("--require /definitely/not/a/file.js");
    expect(result.conf).toBe("retrysafe-test");
    // The server's folder is the one it was given (macOS may show a /private prefix).
    expect(result.cwd.endsWith(serverDir.replace(/^\/private/, ""))).toBe(true);
  });

  it("RELAY-HOST-4 the harness still cuts replies through a hosted relay", async () => {
    const target = await makeTarget({ requireMeta: true });
    const dir = join(scratch(), "relay");
    const command = relayCommand(
      [{ tool: "create_charge", call: 1, fault: "drop-response" }],
      target.server,
      { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir }, dir },
    );
    const session = await launchDirect({ server: command, ledgerPath: "", serverId: "t" });
    const client = new McpTestClient(session, { budget: new CallBudget(10), timeoutMs: 8000 });
    try {
      await client.initialize();
      const lost = await client.callTool("create_charge", { amount: 500, currency: "usd" });
      expect(lost.kind).toBe("lost");
      expect(
        (await target.provider.observer.effects("create_charge")).length,
        "the server did the work; only the answer was lost",
      ).toBe(1);
    } finally {
      await client.close();
      target.cleanup();
    }
  });
});
