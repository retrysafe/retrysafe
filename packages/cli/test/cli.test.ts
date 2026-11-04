import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { defaultLedgerPath } from "@retrysafe/core";
import { FakeProvider, fakeServerCommand } from "@retrysafe/tester";
import { describe, expect, it } from "vitest";
import { startFakeHttpUpstream } from "../../proxy/test/http-upstream.ts";
import { rpcBody } from "../../proxy/test/rpc-body.ts";
import {
  type CliIo,
  defaultHttpServerId,
  defaultServerId,
  formatAge,
  isHttpRun,
  main,
  parseRunArgs,
  parseRunHttpArgs,
  UsageError,
} from "../src/index.js";

interface Reply {
  id: number | null;
  result?: Record<string, unknown>;
  error?: { code: number };
}

/** One in-process run of the command line, with its input and output as streams. */
class Session {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly #errText: string[] = [];
  readonly #waiting = new Map<number, (r: Reply) => void>();
  #next = 1;
  exit: Promise<number> | undefined;

  constructor(
    readonly cwd: string,
    readonly stateHome: string = join(cwd, "state"),
  ) {
    this.stderr.on("data", (d: Buffer) => this.#errText.push(String(d)));
    createInterface({ input: this.stdout }).on("line", (text) => {
      const reply = JSON.parse(text) as Reply;
      if (reply.id !== null) this.#waiting.get(reply.id)?.(reply);
    });
  }

  get io(): CliIo {
    return {
      stdin: this.stdin,
      stdout: this.stdout,
      stderr: this.stderr,
      cwd: this.cwd,
      env: { ...process.env, XDG_STATE_HOME: this.stateHome },
    };
  }

  get errText(): string {
    return this.#errText.join("");
  }

  start(argv: string[]): void {
    this.exit = main(argv, this.io);
  }

  request(method: string, params: Record<string, unknown> = { _meta: {} }): Promise<Reply> {
    const id = this.#next++;
    const reply = new Promise<Reply>((resolve) => this.#waiting.set(id, resolve));
    this.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return reply;
  }

  async finish(): Promise<number> {
    this.stdin.end();
    return (await this.exit) as number;
  }
}

async function capture(argv: string[], cwd: string, now?: Date) {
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
    env: stateEnv(cwd),
    ...(now === undefined ? {} : { now: () => now }),
  });
  return { code, out: outText.join(""), err: errText.join("") };
}

/** Default ledgers go to a state folder inside the test's folder, never the real home folder. */
function stateEnv(cwd: string): NodeJS.ProcessEnv {
  return { ...process.env, XDG_STATE_HOME: join(cwd, "state") };
}

function dir(): string {
  return mkdtempSync(join(tmpdir(), "retrysafe-cli-"));
}

function serverArgs(folder: string, config: object): string[] {
  const path = join(folder, "fake.json");
  writeFileSync(path, JSON.stringify(config));
  const { command, args } = fakeServerCommand(path);
  return [command, ...args];
}

const CHARGE = { amount: 500, currency: "usd" };

/** RetrySafe's own machine-readable answer: always in `_meta["com.retrysafe/answer"]`. */
function answerOf(reply: { result?: Record<string, unknown> }): Record<string, unknown> {
  const meta = reply.result?._meta as Record<string, unknown> | undefined;
  return (meta?.["com.retrysafe/answer"] ?? {}) as Record<string, unknown>;
}

describe("retrysafe command line", () => {
  it("prints help", async () => {
    const result = await capture(["--help"], dir());
    expect(result.code).toBe(0);
    expect(result.out).toContain("retrysafe run [options] -- <server command>");
    expect(result.out).toContain("retrysafe ops list");
  });

  it("rejects missing and unknown commands with a usage message", async () => {
    const none = await capture([], dir());
    expect(none.code).toBe(2);
    const unknown = await capture(["frobnicate"], dir());
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain('Unknown command "frobnicate"');
  });

  it("ops resolve needs an operation ID and one of --confirmed or --not-executed", async () => {
    const bare = await capture(["ops", "resolve"], dir());
    expect(bare.code).toBe(2);
    expect(bare.err).toContain("needs the operation ID");
    const neither = await capture(["ops", "resolve", "01ABC", "--note", "x"], dir());
    expect(neither.code).toBe(2);
    expect(neither.err).toContain("--confirmed (it happened) or --not-executed (it did not)");
    const both = await capture(
      ["ops", "resolve", "01ABC", "--confirmed", "--not-executed", "--note", "x"],
      dir(),
    );
    expect(both.code).toBe(2);
  });

  it("run needs a server command after --, and well-formed options", async () => {
    expect((await capture(["run"], dir())).code).toBe(2);
    expect((await capture(["run", "--ledger", "x"], dir())).code).toBe(2);
    const bad = await capture(["run", "--profile", "nope", "--", "node"], dir());
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("tool=path.yaml");
    const missing = await capture(["run", "--profile", "t=/no/such.yaml", "--", "node"], dir());
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("/no/such.yaml");
    const notFound = await capture(["run", "--", "/no/such/command"], dir());
    expect(notFound.code).toBe(1);
    expect(notFound.err).toContain("Could not start the server command");
  });

  it("ops list reports a missing ledger", async () => {
    const folder = dir();
    const missing = await capture(["ops", "list"], folder);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("No ledger found");
    const missingServer = await capture(["ops", "list", "--server-id", "nobody"], folder);
    expect(missingServer.code).toBe(1);
    expect(missingServer.err).toContain(join(folder, "state", "retrysafe", "nobody.db"));
  });
});

describe("retrysafe run and ops list", () => {
  it("runs a server behind the proxy, and ops list shows the uncertain action", async () => {
    const folder = dir();
    const ledger = join(folder, "ledger.db");
    const session = new Session(folder);
    session.start([
      "run",
      "--ledger",
      ledger,
      "--server-id",
      "demo",
      "--call-timeout-ms",
      "500",
      "--",
      ...serverArgs(folder, {
        requireMeta: true,
        faults: [{ tool: "create_charge", call: 1, fault: { kind: "commit-then-drop" } }],
      }),
    ]);
    await session.request("initialize", { _meta: {} });
    const reply = await session.request("tools/call", {
      name: "create_charge",
      arguments: CHARGE,
      _meta: {},
    });
    const detail = answerOf(reply);
    expect(reply.result?.isError).toBe(true);
    expect(detail.code).toBe("retrysafe.uncertain");
    expect(await session.finish()).toBe(0);
    expect(existsSync(`${ledger}.lock`)).toBe(false);

    const twoHoursLater = new Date(Date.now() + 2 * 3_600_000 + 5_000);
    const listed = await capture(
      ["ops", "list", "--ledger", ledger, "--state", "UNCERTAIN"],
      folder,
      twoHoursLater,
    );
    expect(listed.code).toBe(0);
    expect(listed.out).toBe(
      `${detail.operation_id}  create_charge  2h  may have happened, check before retrying [UNCERTAIN]\n`,
    );

    const all = await capture(["ops", "list", "--ledger", ledger], folder);
    expect(all.out).toContain(detail.operation_id);
    const confirmed = await capture(
      ["ops", "list", "--ledger", ledger, "--state", "confirmed"],
      folder,
    );
    expect(confirmed.out).toBe("No CONFIRMED operations.\n");
    const wrong = await capture(["ops", "list", "--ledger", ledger, "--state", "nonsense"], folder);
    expect(wrong.code).toBe(2);
  });

  it("--profile with :carrier= recovers a lost reply by replaying the same key; without it the reply stays uncertain", async () => {
    const resend = fileURLToPath(
      new URL("../../../profiles/resend/emails.send.yaml", import.meta.url),
    );
    const email = { to: "a@example.com", subject: "hi", body: "hello" };
    const run = async (profileFlag: string) => {
      const folder = dir();
      const stateFile = join(folder, "provider.jsonl");
      const callLogFile = join(folder, "calls.jsonl");
      const session = new Session(folder);
      session.start([
        "run",
        "--ledger",
        join(folder, "ledger.db"),
        "--server-id",
        "demo",
        "--call-timeout-ms",
        "300",
        "--profile",
        profileFlag,
        "--",
        ...serverArgs(folder, {
          requireMeta: true,
          honorMetaKey: true,
          stateFile,
          callLogFile,
          defaultOperation: { idempotency: "keyed", errorStyle: "resend", keyTtlMs: 86_400_000 },
          faults: [{ tool: "send_email", call: 1, fault: { kind: "commit-then-drop" } }],
        }),
      ]);
      await session.request("initialize", { _meta: {} });
      const reply = await session.request("tools/call", {
        name: "send_email",
        arguments: email,
        _meta: {},
      });
      expect(await session.finish()).toBe(0);
      const calls = readFileSync(callLogFile, "utf8").split("\n").filter(Boolean);
      return { reply, effects: FakeProvider.readEffects(stateFile), calls: calls.length };
    };

    const withCarrier = await run(`send_email=${resend}:carrier=meta`);
    expect(withCarrier.reply.result?.isError).toBe(false);
    expect(withCarrier.effects).toHaveLength(1);
    expect(withCarrier.calls).toBe(2);

    const without = await run(`send_email=${resend}`);
    expect(without.reply.result?.isError).toBe(true);
    expect(answerOf(without.reply)).toMatchObject({ code: "retrysafe.uncertain" });
    expect(without.effects).toHaveLength(1);
    expect(without.calls).toBe(1);
  });

  it("CR-1 reviewer reproduction: a typo in carrier=arg:<name> is refused against the tool's input, and one lost reply sends one email, not two", async () => {
    const resend = fileURLToPath(
      new URL("../../../profiles/resend/emails.send.yaml", import.meta.url),
    );
    const trial = async (carrier: string, askAgain = false) => {
      const folder = dir();
      const stateFile = join(folder, "provider.jsonl");
      const session = new Session(folder);
      session.start([
        "run",
        "--ledger",
        join(folder, "ledger.db"),
        "--call-timeout-ms",
        "300",
        "--profile",
        `send_email=${resend}:carrier=${carrier}`,
        "--",
        ...serverArgs(folder, {
          requireMeta: true,
          // The server takes the key only as the idempotency_key argument; it ignores _meta.
          honorArgumentKey: true,
          honorMetaKey: false,
          stateFile,
          defaultOperation: { idempotency: "keyed", errorStyle: "resend", keyTtlMs: 86_400_000 },
          faults: [{ tool: "send_email", call: 1, fault: { kind: "commit-then-drop" } }],
        }),
      ]);
      await session.request("initialize", { _meta: {} });
      await session.request("tools/list", { _meta: {} });
      const reply = await session.request("tools/call", {
        name: "send_email",
        arguments: { to: "a@example.com", subject: "hi", body: "hello" },
        _meta: {},
      });
      // The agent asks again with no operation ID: still blocked while the first is unknown.
      const again = askAgain
        ? await session.request("tools/call", {
            name: "send_email",
            arguments: { to: "a@example.com", subject: "hi", body: "hello" },
            _meta: {},
          })
        : undefined;
      expect(await session.finish()).toBe(0);
      return {
        reply,
        again,
        emails: FakeProvider.readEffects(stateFile).length,
        err: session.errText,
      };
    };

    const right = await trial("arg:idempotency_key");
    expect(right.reply.result?.isError).toBe(false);
    expect(right.emails).toBe(1);
    expect(right.err).not.toContain("refused");

    const typo = await trial("arg:idempotency_kye", true);
    expect(typo.reply.result?.isError).toBe(true);
    expect(answerOf(typo.reply)).toMatchObject({ code: "retrysafe.uncertain" });
    expect(answerOf(typo.again ?? {})).toMatchObject({ code: "retrysafe.uncertain" });
    expect(typo.emails).toBe(1);
    expect(typo.err).toContain("carrier=arg:idempotency_kye refused");
    expect(typo.err).toContain('does not list an argument called "idempotency_kye"');
    expect(typo.err).toContain("idempotency_key");
    expect(typo.err).toContain("a lost reply stays uncertain");

    const meta = await trial("meta");
    expect(meta.err).toContain("uses carrier=meta");
    expect(meta.err).toContain("reads _meta.idempotencyKey");
  }, 30_000); // starts several real runtime processes; takes about 2 s alone but passes 5 s under full parallel load

  it("--profile :carrier= on a profile with no key the runtime can set is refused at start", async () => {
    const x402 = fileURLToPath(new URL("../../../profiles/x402/exact-evm.yaml", import.meta.url));
    const result = await capture(
      ["run", "--profile", `pay=${x402}:carrier=meta`, "--", "/no/such/command"],
      dir(),
    );
    expect(result.code).toBe(1);
    expect(result.err).toContain("no idempotency key the runtime can set");
  });

  it("keeps one ledger per server id in the per-user state folder by default", async () => {
    const folder = dir();
    const session = new Session(folder);
    session.start([
      "run",
      "--server-id",
      "demo:server",
      "--",
      ...serverArgs(folder, { requireMeta: true }),
    ]);
    await session.request("initialize", { _meta: {} });
    await session.request("tools/call", {
      name: "create_charge",
      arguments: CHARGE,
      _meta: {},
    });
    expect(await session.finish()).toBe(0);
    expect(existsSync(join(folder, ".retrysafe"))).toBe(false);
    expect(existsSync(join(folder, "state", "retrysafe", "demo%3Aserver.db"))).toBe(true);
    // Read from any folder: by server id, or the only ledger there is.
    const elsewhere = dir();
    const env = stateEnv(folder);
    for (const argv of [
      ["ops", "list"],
      ["ops", "list", "--server-id", "demo:server"],
    ]) {
      const out = new PassThrough();
      const text: string[] = [];
      out.on("data", (d: Buffer) => text.push(String(d)));
      const code = await main(argv, {
        stdin: new PassThrough(),
        stdout: out,
        stderr: new PassThrough(),
        cwd: elsewhere,
        env,
      });
      expect(code).toBe(0);
      expect(text.join("")).toMatch(
        /^[0-9A-Z]{26} {2}create_charge {2}\d+s {2}happened \[CONFIRMED\]\n$/,
      );
    }
  });

  it("ops list asks which ledger when the state folder holds several", async () => {
    const folder = dir();
    for (const id of ["one", "two"]) {
      const session = new Session(folder);
      session.start(["run", "--server-id", id, "--", ...serverArgs(folder, {})]);
      await session.request("initialize", { _meta: {} });
      expect(await session.finish()).toBe(0);
    }
    const listed = await capture(["ops", "list"], folder);
    expect(listed.code).toBe(1);
    expect(listed.err).toContain("There are 2 ledgers");
    expect(listed.err).toContain("one.db");
    expect(listed.err).toContain("--server-id");
    expect((await capture(["ops", "list", "--server-id", "two"], folder)).out).toBe(
      "No operations.\n",
    );
  });

  it("S5 two different servers started as `node index.js` from two folders run side by side with default ledgers", async () => {
    const { args } = fakeServerCommand();
    const bin = args.find((a) => /fake-server-bin\.(ts|js)$/.test(a)) as string;
    const flags = args.slice(0, args.indexOf(bin));
    const state = join(dir(), "state");
    const sessions: Session[] = [];
    for (const label of ["first", "second"]) {
      const folder = dir();
      writeFileSync(join(folder, "fake.json"), JSON.stringify({}));
      writeFileSync(
        join(folder, "index.mjs"),
        `await import(${JSON.stringify(pathToFileURL(bin).href)});\n`,
      );
      const session = new Session(folder, state);
      session.start(["run", "--", "node", ...flags, "index.mjs", "--config", "fake.json"]);
      const init = await session.request("initialize", { _meta: {} });
      expect(init.error, `${label}: ${session.errText}`).toBeUndefined();
      sessions.push(session);
    }
    // Both are running at once, each with its own default ledger in the shared state folder.
    const files = readdirSync(join(state, "retrysafe")).filter((f) => f.endsWith(".db"));
    expect(files).toHaveLength(2);
    for (const session of sessions) expect(await session.finish()).toBe(0);
  });

  it("a second run on the same ledger refuses to start", async () => {
    const folder = dir();
    const ledger = join(folder, "ledger.db");
    const first = new Session(folder);
    first.start(["run", "--ledger", ledger, "--", ...serverArgs(folder, { requireMeta: true })]);
    await first.request("initialize", { _meta: {} });

    const second = await capture(
      ["run", "--ledger", ledger, "--", ...serverArgs(folder, {})],
      folder,
    );
    expect(second.code).toBe(1);
    expect(second.err).toContain("in use by process");
    expect(await first.finish()).toBe(0);
  });
});

describe("retrysafe run --http", () => {
  async function startHttpRun(folder: string, upstreamUrl: string, extra: string[] = []) {
    const stderr = new PassThrough();
    const errText: string[] = [];
    const listening = new Promise<string>((ok) => {
      stderr.on("data", (d: Buffer) => {
        errText.push(String(d));
        const found = /listening on (http:\/\/\S+)/.exec(errText.join(""));
        if (found?.[1] !== undefined) ok(found[1]);
      });
    });
    const abort = new AbortController();
    const exit = main(
      ["run", "--http", upstreamUrl, "--ledger", join(folder, "ledger.db"), ...extra],
      {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr,
        cwd: folder,
        signal: abort.signal,
      },
    );
    return {
      url: await listening,
      err: () => errText.join(""),
      stop: () => {
        abort.abort();
        return exit;
      },
    };
  }

  async function callCharge(url: string, id: number) {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "create_charge", arguments: CHARGE, _meta: {} },
      }),
    });
    return (await rpcBody(response)) as { result?: Record<string, unknown> };
  }

  it("protects an HTTP server, and ops list shows the uncertain action after a stream breaks", async () => {
    const folder = dir();
    const upstream = await startFakeHttpUpstream({
      reply: "sse",
      requireMeta: true,
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "commit-then-drop" } }],
    });
    try {
      const run = await startHttpRun(folder, `${upstream.url}?token=secret`, ["--port", "0"]);
      expect(run.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      // The secret in the query string is never printed.
      expect(run.err()).not.toContain("secret");
      expect(run.err()).toContain(`forwarding to ${new URL(upstream.url).origin}/mcp`);

      const first = await callCharge(run.url, 1);
      const detail = answerOf(first);
      expect(detail.code).toBe("retrysafe.uncertain");
      const reissue = await callCharge(run.url, 2);
      expect(answerOf(reissue).operation_id).toBe(detail.operation_id);
      expect(upstream.fake.provider.count("create_charge")).toBe(1);

      expect(await run.stop()).toBe(0);
      expect(existsSync(join(folder, "ledger.db.lock"))).toBe(false);
      const listed = await capture(["ops", "list", "--ledger", join(folder, "ledger.db")], folder);
      expect(listed.out).toContain(`${detail.operation_id}  create_charge  `);
      expect(listed.out).toContain("may have happened, check before retrying [UNCERTAIN]");
    } finally {
      await upstream.close();
    }
  });

  it("reports a bad option or an unusable port as a usage or start error", async () => {
    const folder = dir();
    expect((await capture(["run", "--http"], folder)).code).toBe(2);
    expect((await capture(["run", "--http", "ftp://x/y"], folder)).code).toBe(2);
    expect((await capture(["run", "--http", "http://x/y", "--port", "99999"], folder)).code).toBe(
      2,
    );
    expect((await capture(["run", "--http", "http://x/y", "--", "node"], folder)).code).toBe(2);
    const missing = await capture(
      ["run", "--http", "http://x/y", "--profile", "t=/no/such.yaml"],
      folder,
    );
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("/no/such.yaml");
  });

  it("documents --http in the help", async () => {
    const result = await capture(["--help"], dir());
    expect(result.out).toContain("retrysafe run --http <url>");
  });

  it("parses the options", () => {
    expect(isHttpRun(["--http", "http://x"])).toBe(true);
    expect(isHttpRun(["--http=http://x"])).toBe(true);
    expect(isHttpRun(["--ledger", "l", "--", "node", "--http"])).toBe(false);
    expect(isHttpRun(["--", "node"])).toBe(false);
    const parsed = parseRunHttpArgs([
      "--http",
      "https://api.example.com/mcp/",
      "--port",
      "8123",
      "--profile",
      "send=p.yaml",
      "--trust-annotations",
      "--call-timeout-ms",
      "900",
    ]);
    expect(parsed).toMatchObject({
      upstreamUrl: "https://api.example.com/mcp/",
      port: 8123,
      serverId: "api.example.com/mcp",
      profiles: [{ tool: "send", path: "p.yaml" }],
      trustAnnotations: true,
      callTimeoutMs: 900,
    });
    expect(parsed.callMaxMs).toBeUndefined();
    expect(parseRunHttpArgs(["--http", "http://x/y", "--call-max-ms", "60000"]).callMaxMs).toBe(
      60000,
    );
    expect(() => parseRunHttpArgs(["--http", "http://x/y", "--call-max-ms", "0"])).toThrow(
      UsageError,
    );
    expect(parseRunHttpArgs(["--http", "http://x/y"]).port).toBe(0);
    expect(defaultHttpServerId("https://user:pw@h.example/a/b?token=1")).toBe("h.example/a/b");
    expect(() => parseRunHttpArgs(["--http", "http://x/y", "--port", "1.5"])).toThrow(UsageError);
    expect(() => parseRunHttpArgs(["--http", "http://x/y", "--port", ""])).toThrow(UsageError);
  });
});

describe("argument parsing", () => {
  it("reads --call-max-ms for the stdio runtime too, and refuses anything but a whole number above zero", () => {
    expect(parseRunArgs(["--", "node"]).callMaxMs).toBeUndefined();
    expect(parseRunArgs(["--call-max-ms", "60000", "--", "node"]).callMaxMs).toBe(60000);
    for (const bad of ["0", "-1", "1.5", "abc", ""]) {
      expect(() => parseRunArgs(["--call-max-ms", bad, "--", "node"])).toThrow(UsageError);
    }
  });

  it("splits options from the server command at the first --", () => {
    const parsed = parseRunArgs([
      "--ledger",
      "l.db",
      "--profile",
      "a=b.yaml",
      "--profile=c=d.yaml",
      "--trust-annotations",
      "--",
      "node",
      "server.js",
      "--ledger",
      "--",
    ]);
    expect(parsed).toMatchObject({
      ledger: "l.db",
      profiles: [
        { tool: "a", path: "b.yaml" },
        { tool: "c", path: "d.yaml" },
      ],
      trustAnnotations: true,
      command: "node",
      commandArgs: ["server.js", "--ledger", "--"],
    });
    expect(parsed.serverId).toMatch(/^node-[0-9a-f]{12}$/);
  });

  it("reads :carrier= on --profile: meta, or arg:<name>; nothing else, and never from the profile", () => {
    const parsed = parseRunArgs([
      "--profile",
      "a=b.yaml",
      "--profile",
      "c=d.yaml:carrier=meta",
      "--profile",
      "e=/p/f.yaml:carrier=arg:idempotency_key",
      "--profile",
      "g=C:\\profiles\\h.yaml",
      "--",
      "node",
    ]);
    expect(parsed.profiles).toEqual([
      { tool: "a", path: "b.yaml", carrier: undefined },
      { tool: "c", path: "d.yaml", carrier: { kind: "meta" } },
      { tool: "e", path: "/p/f.yaml", carrier: { kind: "arg", name: "idempotency_key" } },
      { tool: "g", path: "C:\\profiles\\h.yaml", carrier: undefined },
    ]);
    for (const bad of [
      "t=p.yaml:carrier=",
      "t=p.yaml:carrier=header",
      "t=p.yaml:carrier=arg",
      "t=p.yaml:carrier=arg:",
      "t=p.yaml:carrier=meta:x",
      "t=:carrier=meta",
    ]) {
      expect(() => parseRunArgs(["--profile", bad, "--", "node"])).toThrow(UsageError);
    }
    expect(
      parseRunHttpArgs(["--http", "http://x/y", "--profile", "t=p.yaml:carrier=arg:key"]).profiles,
    ).toEqual([{ tool: "t", path: "p.yaml", carrier: { kind: "arg", name: "key" } }]);
  });

  it("names a server from its command: the command's name and a short hash of the whole line", () => {
    expect(defaultServerId("/usr/bin/python3", ["-u", "srv.py"])).toMatch(/^python3-[0-9a-f]{12}$/);
    expect(defaultServerId("my-server", [])).toMatch(/^my-server-[0-9a-f]{12}$/);
    // Stable: the same command line gives the same name every time.
    expect(defaultServerId("my-server", ["--x"])).toBe(defaultServerId("my-server", ["--x"]));
    expect(() => parseRunArgs(["--bogus", "--", "x"])).toThrow(UsageError);
  });

  it("S5 default server ids do not collide: two different servers started the same way get different ids and ledger files", () => {
    // The fifth review: `node index.js` in two folders, and two npx packages whose names end in
    // mcp, each shared one id, so they shared one default ledger and blocked each other.
    const a = dir();
    const b = dir();
    writeFileSync(join(a, "index.js"), "");
    writeFileSync(join(b, "index.js"), "");
    const inA = defaultServerId("node", ["index.js"], a);
    const inB = defaultServerId("node", ["index.js"], b);
    expect(inA).not.toBe(inB);
    expect(defaultLedgerPath(inA)).not.toBe(defaultLedgerPath(inB));
    const one = defaultServerId("npx", ["-y", "@acme/payments-mcp"]);
    const two = defaultServerId("npx", ["-y", "@other/billing-mcp"]);
    expect(one).not.toBe(two);
    // The same server started by its absolute path is one server, from any folder.
    const absolute = join(a, "index.js");
    expect(defaultServerId("node", [absolute], a)).toBe(defaultServerId("node", [absolute], b));
    // And the relative form in a folder is that same server.
    expect(inA).toBe(defaultServerId("node", [absolute], b));
  });

  it("formats ages", () => {
    const now = new Date("2026-10-11T12:00:00Z");
    expect(formatAge("2026-10-11T11:59:30Z", now)).toBe("30s");
    expect(formatAge("2026-10-11T11:15:00Z", now)).toBe("45m");
    expect(formatAge("2026-10-11T07:00:00Z", now)).toBe("5h");
    expect(formatAge("2026-10-08T12:00:00Z", now)).toBe("3d");
  });
});
