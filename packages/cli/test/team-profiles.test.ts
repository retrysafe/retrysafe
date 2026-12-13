/**
 * `retrysafe run --team-profiles`: a local fake of the site's GET /v1/team-profiles. A team
 * profile can only make a provider stricter, a wrong key fails closed, and a dry run starts
 * no server.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { parseProfile } from "@retrysafe/profiles";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyTeamProfiles, fetchTeamProfiles, main, TeamProfilesError } from "../src/index.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const REFUNDS = join(REPO, "profiles", "stripe", "refunds.create.yaml");
const REFUNDS_TEXT = readFileSync(REFUNDS, "utf8");
const KEY = `rst_${"c".repeat(64)}`;

interface Seen {
  method: string;
  url: string;
  auth: string;
  body: string;
}

let server: Server;
let site: string;
let seen: Seen[];
let answer: { status: number; body: unknown };
let dir: string;

beforeEach(async () => {
  seen = [];
  answer = { status: 200, body: { profiles: [] } };
  dir = mkdtempSync(join(tmpdir(), "retrysafe-teamprof-"));
  server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const auth = req.headers.authorization ?? "";
      seen.push({
        method: req.method ?? "",
        url: req.url ?? "",
        auth,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      if (auth !== `Bearer ${KEY}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  site = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

const teamText = (edit: (text: string) => string = (t) => t) => ({
  provider: "stripe",
  operation: "refunds.create",
  text: edit(REFUNDS_TEXT),
});

async function cli(argv: string[], env: Record<string, string> = { RETRYSAFE_TEAM_KEY: KEY }) {
  const out = new PassThrough();
  const err = new PassThrough();
  const o: string[] = [];
  const e: string[] = [];
  out.on("data", (d: Buffer) => o.push(String(d)));
  err.on("data", (d: Buffer) => e.push(String(d)));
  const code = await main(argv, {
    stdin: new PassThrough(),
    stdout: out,
    stderr: err,
    cwd: REPO,
    env: { ...env, XDG_STATE_HOME: dir },
  });
  return { code, out: o.join(""), err: e.join("") };
}

describe("retrysafe run --team-profiles", () => {
  it("TP-1 fetches with only the key in a header, no body, and hashes each profile", async () => {
    answer = { status: 200, body: { profiles: [teamText()] } };
    const got = await fetchTeamProfiles({ site, env: { RETRYSAFE_TEAM_KEY: KEY } });
    expect(got.profiles).toHaveLength(1);
    expect(got.profiles[0]?.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(seen).toEqual([
      { method: "GET", url: "/v1/team-profiles", auth: `Bearer ${KEY}`, body: "" },
    ]);
  });

  it("TP-2 a team profile can only make a provider stricter", async () => {
    const loose = teamText((t) =>
      t
        .replace("class: irreversible", "class: read")
        .replace("ttl: 24h", "ttl: 48h")
        .replace("trust_level: VERIFIED", "trust_level: VERIFIED"),
    );
    const strict = teamText((t) => t.replace("ttl: 24h", "ttl: 1h"));
    const base = parseProfile(REFUNDS_TEXT);
    if (!base.ok) throw new Error("base profile invalid");
    for (const [item, expectedTtl] of [
      [loose, "24h"],
      [strict, "1h"],
    ] as const) {
      answer = { status: 200, body: { profiles: [item] } };
      const got = await fetchTeamProfiles({ site, env: { RETRYSAFE_TEAM_KEY: KEY } });
      const applied = applyTeamProfiles({ [REFUNDS]: base.profile }, got.profiles);
      const merged = applied.profiles[REFUNDS];
      expect(merged?.idempotency.ttl).toBe(expectedTtl);
      expect(merged?.effect.class).toBe("irreversible");
    }
    answer = { status: 200, body: { profiles: [loose] } };
    const got = await fetchTeamProfiles({ site, env: { RETRYSAFE_TEAM_KEY: KEY } });
    expect(applyTeamProfiles({ [REFUNDS]: base.profile }, got.profiles).notes.join("\n")).toContain(
      "kept your rules",
    );
  });

  it("TP-3 a wrong key fails closed with a plain message and starts nothing", async () => {
    const wrong = `rst_${"d".repeat(64)}`;
    const r = await cli(
      ["run", "--team-profiles", "--site", site, "--http", "http://127.0.0.1:9/mcp"],
      { RETRYSAFE_TEAM_KEY: wrong },
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("did not accept the team key");
    expect(r.err).not.toContain("listening");
    expect(r.err + r.out).not.toContain(wrong);
  });

  it("TP-4 a dry run starts no server, prints the address, names and hashes, and runs nothing", async () => {
    answer = { status: 200, body: { profiles: [teamText()] } };
    const r = await cli(["run", "--team-profiles", "--dry-run", "--site", site]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`GET ${site}/v1/team-profiles`);
    expect(r.out).toMatch(/stripe\/refunds\.create\s+[0-9a-f]{16}/);
    expect(r.err).toBe("");
    expect(r.out + r.err).not.toContain(KEY);
    expect(seen).toHaveLength(1);
  });

  it("TP-5 a dry run with no key prints the address and fetches nothing", async () => {
    const r = await cli(["run", "--team-profiles", "--dry-run", "--site", site], {});
    expect(r.code).toBe(0);
    expect(r.out).toContain("not fetched");
    expect(seen).toHaveLength(0);
  });

  it("TP-6 no key set: fails closed, and asks for the environment variable", async () => {
    const r = await cli(["run", "--team-profiles", "--site", site, "--", "node", "-e", "0"], {});
    expect(r.code).toBe(1);
    expect(r.err).toContain("RETRYSAFE_TEAM_KEY");
    expect(seen).toHaveLength(0);
  });

  it("TP-7 an invalid team profile fails closed, naming it", async () => {
    answer = {
      status: 200,
      body: {
        profiles: [{ provider: "stripe", operation: "refunds.create", text: "provider: x\n" }],
      },
    };
    const r = await cli(["run", "--team-profiles", "--site", site, "--", "node", "-e", "0"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("stripe/refunds.create is not valid");
    expect(r.err).toContain("Nothing was run");
  });

  it("TP-8 a site that cannot be reached, or is not on the plan, fails closed", async () => {
    await expect(
      fetchTeamProfiles({ site: "http://127.0.0.1:1", env: { RETRYSAFE_TEAM_KEY: KEY } }),
    ).rejects.toThrow(TeamProfilesError);
    answer = { status: 403, body: { error: "needs_a_plan" } };
    await expect(fetchTeamProfiles({ site, env: { RETRYSAFE_TEAM_KEY: KEY } })).rejects.toThrow(
      /Team plan/,
    );
    answer = { status: 500, body: {} };
    await expect(fetchTeamProfiles({ site, env: { RETRYSAFE_TEAM_KEY: KEY } })).rejects.toThrow(
      /500/,
    );
  });

  it("TP-9 a run with team profiles starts, lays them over --profile, and never prints the key", async () => {
    answer = {
      status: 200,
      body: { profiles: [teamText((t) => t.replace("ttl: 24h", "ttl: 1h"))] },
    };
    const stop = new AbortController();
    const out = new PassThrough();
    const err = new PassThrough();
    const e: string[] = [];
    err.on("data", (d: Buffer) => e.push(String(d)));
    const done = main(
      [
        "run",
        "--team-profiles",
        "--site",
        site,
        "--http",
        "http://127.0.0.1:9/mcp",
        "--ledger",
        join(dir, "l.db"),
        "--profile",
        `refund=${REFUNDS}`,
      ],
      {
        stdin: new PassThrough(),
        stdout: out,
        stderr: err,
        cwd: REPO,
        env: { RETRYSAFE_TEAM_KEY: KEY },
        signal: stop.signal,
      },
    );
    for (let i = 0; i < 100 && !e.join("").includes("listening"); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    stop.abort();
    expect(await done).toBe(0);
    const text = e.join("");
    expect(text).toContain("team profile stripe/refunds.create laid over");
    expect(text).toContain("listening");
    expect(text).not.toContain(KEY);
  });

  it("SP: the wrapped server never sees the team key", async () => {
    answer = { status: 200, body: { profiles: [] } };
    const probe = join(dir, "probe.txt");
    const script = `require("fs").writeFileSync(${JSON.stringify(probe)}, "key=" + (process.env.RETRYSAFE_TEAM_KEY ?? "absent") + ";other=" + (process.env.SP_OTHER ?? "absent"))`;
    const out = new PassThrough();
    const err = new PassThrough();
    const stdin = new PassThrough();
    const e: string[] = [];
    err.on("data", (d: Buffer) => e.push(String(d)));
    const done = main(
      [
        "run",
        "--team-profiles",
        "--site",
        site,
        "--ledger",
        join(dir, "k.db"),
        "--",
        "node",
        "-e",
        script,
      ],
      {
        stdin,
        stdout: out,
        stderr: err,
        cwd: REPO,
        env: { RETRYSAFE_TEAM_KEY: KEY, SP_OTHER: "kept", PATH: process.env.PATH ?? "" },
      },
    );
    for (let i = 0; i < 100 && !existsSync(probe); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    stdin.end();
    await Promise.race([done, new Promise((r) => setTimeout(r, 3000))]);
    expect(readFileSync(probe, "utf8")).toBe("key=absent;other=kept");
    expect(seen).toHaveLength(1);
    expect(e.join("")).not.toContain(KEY);
  });

  it("SP: a team-only profile named with --profile tool=team:provider/operation is used", async () => {
    answer = { status: 200, body: { profiles: [teamText()] } };
    const stop = new AbortController();
    const err = new PassThrough();
    const e: string[] = [];
    err.on("data", (d: Buffer) => e.push(String(d)));
    const done = main(
      [
        "run",
        "--team-profiles",
        "--site",
        site,
        "--http",
        "http://127.0.0.1:9/mcp",
        "--ledger",
        join(dir, "t.db"),
        "--profile",
        "refund=team:stripe/refunds.create",
      ],
      {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: err,
        cwd: REPO,
        env: { RETRYSAFE_TEAM_KEY: KEY },
        signal: stop.signal,
      },
    );
    for (let i = 0; i < 100 && !e.join("").includes("listening"); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    stop.abort();
    expect(await done).toBe(0);
    expect(e.join("")).toContain("listening");
    expect(e.join("")).not.toContain("not used");
    // A name the team does not have fails closed.
    const missing = await cli([
      "run",
      "--team-profiles",
      "--site",
      site,
      "--profile",
      "x=team:stripe/nope",
      "--",
      "node",
      "-e",
      "0",
    ]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("Your team has no shared profile stripe/nope");
  });

  it("SP: the dry run names the team, and a name with control characters is cleaned", async () => {
    answer = {
      status: 200,
      body: { team: { name: "Acme\nPayments\u009b" }, profiles: [teamText()] },
    };
    const r = await cli(["run", "--team-profiles", "--dry-run", "--site", site]);
    expect(r.out).toContain("team: Acme Payments");
    answer = { status: 200, body: { profiles: [] } };
    const none = await cli(["run", "--team-profiles", "--dry-run", "--site", site]);
    expect(none.out).toContain("team: the team your key belongs to");
  });

  it("SP: a site that never answers stops the run with a plain message after the time limit", async () => {
    const hang = createServer(() => {});
    await new Promise<void>((r) => hang.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(hang.address() as { port: number }).port}`;
    hang.closeAllConnections?.();
    try {
      await expect(
        fetchTeamProfiles({ site: url, env: { RETRYSAFE_TEAM_KEY: KEY }, timeoutMs: 200 }),
      ).rejects.toThrow(/did not answer in time.*Nothing was run/);
    } finally {
      hang.closeAllConnections();
      await new Promise<void>((r) => hang.close(() => r()));
    }
  });

  it("TP-10 --dry-run alone is refused", async () => {
    const r = await cli(["run", "--dry-run", "--", "node", "-e", "0"]);
    expect(r.code).toBe(2);
  });
});
