import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { argumentHash } from "@retrysafe/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type CliIo,
  HistoryUploadError,
  hashOperationId,
  main,
  parseHistoryUploadArgs,
  RECEIPT_FIELDS,
  runHistoryUpload,
  UsageError,
} from "../src/index.js";
import {
  LEDGER_ARGUMENTS,
  LEDGER_SECRETS,
  type MadeLedger,
  makeHistoryLedger,
} from "./history-ledger.ts";

const NOW = Date.UTC(2026, 9, 20, 12, 0, 0);
const KEY = `rst_${"a".repeat(64)}`;
const SITE = "https://history.example.test";

let dir: string;
let ledgerPath: string;
let made: MadeLedger;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "retrysafe-history-"));
  ledgerPath = join(dir, "stripe.db");
  made = makeHistoryLedger(ledgerPath, NOW);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Sent {
  url: string;
  body: string;
  auth: string;
  redirect: string | undefined;
}

/** A fetch that records what was sent and answers like the hosted history does on success. */
function recorder(
  status = 200,
  reply: unknown = { ok: true, added: 4, updated: 0, expired: 0, hidden: 0 },
) {
  const sent: Sent[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({
      url: String(input),
      body: String(init?.body ?? ""),
      auth: new Headers(init?.headers).get("authorization") ?? "",
      redirect: init?.redirect,
    });
    return new Response(JSON.stringify(reply), { status });
  }) as typeof fetch;
  return { sent, fetchImpl };
}

function options(extra: Partial<Parameters<typeof runHistoryUpload>[0]> = {}) {
  return {
    ledgers: [ledgerPath],
    site: SITE,
    env: { RETRYSAFE_TEAM_KEY: KEY },
    now: NOW,
    ...extra,
  };
}

describe("retrysafe history upload", () => {
  it("HIST-CLI-1 every record has only the allowed fields, and the exact key set is pinned", async () => {
    const { sent, fetchImpl } = recorder();
    const report = await runHistoryUpload(options({ fetch: fetchImpl }));
    expect(report).toMatchObject({ ledgers: 1, read: 4, notEnded: 2, added: 4 });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(`${SITE}/v1/history`);
    const body = JSON.parse(sent[0]?.body ?? "") as { receipts: Record<string, unknown>[] };
    expect(Object.keys(body)).toEqual(["receipts"]);
    // The list of allowed names, written out: a new field cannot be added without changing this.
    expect([...RECEIPT_FIELDS]).toEqual([
      "opHash",
      "tool",
      "outcome",
      "createdAt",
      "updatedAt",
      "settledBy",
      "settledAt",
      "ci",
    ]);
    // Without a hand settlement or a CI run, a record is exactly these five items.
    const plain = body.receipts.filter((r) => r.settledBy === undefined);
    expect(plain).toHaveLength(3);
    for (const r of plain) {
      expect(Object.keys(r).sort()).toEqual([
        "createdAt",
        "opHash",
        "outcome",
        "tool",
        "updatedAt",
      ]);
    }
    // The one settled by hand adds who and when, and nothing else.
    const byHand = body.receipts.filter((r) => r.settledBy !== undefined);
    expect(byHand).toHaveLength(1);
    expect(Object.keys(byHand[0] ?? {}).sort()).toEqual([
      "createdAt",
      "opHash",
      "outcome",
      "settledAt",
      "settledBy",
      "tool",
      "updatedAt",
    ]);
    for (const r of body.receipts) {
      for (const field of Object.keys(r))
        expect(RECEIPT_FIELDS as readonly string[]).toContain(field);
    }
  });

  it("HIST-CLI-2 none of the private things are sent: not arguments, answers, notes, server name or raw IDs", async () => {
    const { sent, fetchImpl } = recorder();
    await runHistoryUpload(options({ fetch: fetchImpl }));
    const text = sent[0]?.body ?? "";
    for (const secret of [
      ...Object.values(LEDGER_SECRETS),
      argumentHash(LEDGER_ARGUMENTS),
      made.confirmed,
      made.uncertain,
      made.failedSafe,
      made.byHand,
      "5000",
    ]) {
      expect(text, secret).not.toContain(secret);
    }
    const hashes = (JSON.parse(text) as { receipts: { opHash: string }[] }).receipts
      .map((r) => r.opHash)
      .sort();
    expect(hashes).toEqual(
      [made.confirmed, made.uncertain, made.failedSafe, made.byHand].map(hashOperationId).sort(),
    );
    // Operations that have not ended are left out.
    expect(hashes).not.toContain(hashOperationId(made.planned));
    expect(hashes).not.toContain(hashOperationId(made.dispatched));
  });

  it("HIST-CLI-3 --no-settled-by leaves out who settled it; --no-ci leaves out the run marker", async () => {
    const { sent, fetchImpl } = recorder();
    const env = {
      RETRYSAFE_TEAM_KEY: KEY,
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: "acme/payments",
      GITHUB_RUN_ID: "424242",
      GITHUB_SHA: "d".repeat(40),
    };
    await runHistoryUpload(options({ env, fetch: fetchImpl }));
    expect(sent[0]?.body).toContain('"ci":{"provider":"github","repository":"acme/payments"');
    expect(sent[0]?.body).toContain("settledBy");
    await runHistoryUpload(
      options({ env, includeSettledBy: false, includeCi: false, fetch: fetchImpl }),
    );
    expect(sent[1]?.body).not.toContain("settledBy");
    expect(sent[1]?.body).not.toContain("sam");
    expect(sent[1]?.body).not.toContain("settledAt");
    expect(sent[1]?.body).not.toContain('"ci"');
  });

  it("HIST-CLI-4 without a key it sends nothing and says so; the key is read from the environment only", async () => {
    const { sent, fetchImpl } = recorder();
    await expect(runHistoryUpload(options({ env: {}, fetch: fetchImpl }))).rejects.toThrow(
      HistoryUploadError,
    );
    await expect(
      runHistoryUpload(options({ env: { RETRYSAFE_TEAM_KEY: "  " }, fetch: fetchImpl })),
    ).rejects.toThrow("RETRYSAFE_TEAM_KEY");
    expect(sent).toHaveLength(0);
    // There is no option that carries a key.
    for (const flag of ["--key", "--team-key", "--token"]) {
      expect(() => parseHistoryUploadArgs([flag, KEY])).toThrow(UsageError);
    }
  });

  it("HIST-CLI-5 the key goes only in the Authorization header, and is never printed", async () => {
    const { sent, fetchImpl } = recorder();
    const io = capture({ RETRYSAFE_TEAM_KEY: KEY });
    const exit = await main(["history", "upload", "--ledger", ledgerPath, "--site", SITE], {
      ...io.io,
      fetch: fetchImpl,
    });
    expect(exit).toBe(0);
    expect(sent[0]?.auth).toBe(`Bearer ${KEY}`);
    expect(sent[0]?.body).not.toContain(KEY);
    // A redirect could carry the key elsewhere: it is refused.
    expect(sent[0]?.redirect).toBe("error");
    expect(io.out()).not.toContain(KEY);
    expect(io.err()).not.toContain(KEY);
    expect(io.out()).toContain("sent 4 records");

    // Failures name the problem in plain words and also never repeat the key.
    for (const [status, words] of [
      [401, "did not accept the team key"],
      [403, "needs a plan"],
      [500, "status 500"],
    ] as const) {
      const failing = recorder(status, { error: "x" });
      const run = capture({ RETRYSAFE_TEAM_KEY: KEY });
      const code = await main(["history", "upload", "--ledger", ledgerPath, "--site", SITE], {
        ...run.io,
        fetch: failing.fetchImpl,
      });
      expect(code, String(status)).toBe(1);
      expect(run.err()).toContain(words);
      expect(run.err()).not.toContain(KEY);
      expect(run.out()).not.toContain(KEY);
    }
    // An unreachable site, too.
    const down = (async () => {
      throw new Error(`connect failed for ${KEY}`);
    }) as typeof fetch;
    const run = capture({ RETRYSAFE_TEAM_KEY: KEY });
    expect(
      await main(["history", "upload", "--ledger", ledgerPath, "--site", SITE], {
        ...run.io,
        fetch: down,
      }),
    ).toBe(1);
    expect(run.err()).toContain("Could not reach the site");
    expect(run.err()).not.toContain(KEY);
  });

  it("HIST-CLI-6 the command without a key exits non-zero with a plain message and sends nothing", async () => {
    const { sent, fetchImpl } = recorder();
    const run = capture({});
    const code = await main(["history", "upload", "--ledger", ledgerPath, "--site", SITE], {
      ...run.io,
      fetch: fetchImpl,
    });
    expect(code).toBe(1);
    expect(run.err()).toContain("Set RETRYSAFE_TEAM_KEY to your team key. Nothing was uploaded.");
    expect(sent).toHaveLength(0);
  });

  it("HIST-CLI-7 --dry-run prints the count and every record, needs no key, and sends nothing", async () => {
    const { sent, fetchImpl } = recorder();
    const run = capture({});
    const code = await main(
      ["history", "upload", "--dry-run", "--ledger", ledgerPath, "--site", SITE],
      { ...run.io, fetch: fetchImpl },
    );
    expect(code).toBe(0);
    expect(sent).toHaveLength(0);
    const lines = run.out().trim().split("\n");
    expect(lines[0]).toContain("Dry run. Nothing was sent");
    expect(lines[1]).toContain(`Would send 4 records to ${SITE}/v1/history`);
    const records = lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
    expect(records).toHaveLength(4);
    for (const r of records) {
      for (const field of Object.keys(r))
        expect(RECEIPT_FIELDS as readonly string[]).toContain(field);
    }
    // What it prints is what a real run sends.
    const real = recorder();
    await runHistoryUpload(options({ fetch: real.fetchImpl }));
    expect(JSON.parse(real.sent[0]?.body ?? "")).toEqual({ receipts: records });
    for (const secret of Object.values(LEDGER_SECRETS)) expect(run.out()).not.toContain(secret);
    // With a key present, a dry run still sends nothing and still never prints the key.
    const keyed = capture({ RETRYSAFE_TEAM_KEY: KEY });
    await main(["history", "upload", "--dry-run", "--ledger", ledgerPath, "--site", SITE], {
      ...keyed.io,
      fetch: fetchImpl,
    });
    expect(sent).toHaveLength(0);
    expect(keyed.out()).not.toContain(KEY);
  });

  it("HIST-CLI-8 it only talks to an https site, and reads the ledger without changing it", async () => {
    const { fetchImpl } = recorder();
    await expect(
      runHistoryUpload(options({ site: "http://example.com", fetch: fetchImpl })),
    ).rejects.toThrow("https");
    const before = statSync(ledgerPath).mtimeMs;
    await runHistoryUpload(options({ fetch: fetchImpl }));
    expect(statSync(ledgerPath).mtimeMs).toBe(before);
  });

  it("HIST-CLI-9 a missing ledger is explained, and the options are checked", async () => {
    const { sent, fetchImpl } = recorder();
    await expect(
      runHistoryUpload(options({ ledgers: [join(dir, "nothing-here.db")], fetch: fetchImpl })),
    ).rejects.toThrow("Could not read the ledger");
    // No ledger given and none in the state folder.
    await expect(
      runHistoryUpload(
        options({
          ledgers: [],
          env: { RETRYSAFE_TEAM_KEY: KEY, XDG_STATE_HOME: join(dir, "empty-state") },
          fetch: fetchImpl,
        }),
      ),
    ).rejects.toThrow("No ledger found");
    expect(sent).toHaveLength(0);
    expect(() => parseHistoryUploadArgs(["--since-days", "0"])).toThrow(UsageError);
    expect(() => parseHistoryUploadArgs(["--since-days", "x"])).toThrow(UsageError);
    expect(() => parseHistoryUploadArgs(["extra"])).toThrow(UsageError);
    expect(
      parseHistoryUploadArgs(["--ledger", "a.db", "--ledger", "b.db", "--no-ci", "--dry-run"]),
    ).toMatchObject({ ledgers: ["a.db", "b.db"], includeCi: false, dryRun: true });
  });
});

function capture(env: Record<string, string>) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const outText: string[] = [];
  const errText: string[] = [];
  stdout.on("data", (c) => outText.push(String(c)));
  stderr.on("data", (c) => errText.push(String(c)));
  const io: CliIo = {
    stdin: new PassThrough(),
    stdout,
    stderr,
    cwd: dir,
    env,
    now: () => new Date(NOW),
  };
  return { io, out: () => outText.join(""), err: () => errText.join("") };
}
