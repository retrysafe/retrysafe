/**
 * Settling a blocked action stays allowed from
 * scripts and agents, so RetrySafe can run unattended. Instead of forbidding it, the record says
 * how each settle was run, and the blocked-action message says plainly that settling without
 * checking with the provider is a guess. Every test goes through a real runtime, a real ledger
 * on disk and the real command line (`main`).
 *
 *   LD-1  a settle run with no terminal records "script"; ops list says "settled by a script or
 *         agent" and shows the note
 *   LD-2  a settle run with interactive detection records "interactive"; ops list says "settled
 *         by a person at a terminal" and shows the note
 *   LD-3  both settles send nothing: the server's effect count and the attempts in the ledger are
 *         unchanged
 *   LD-4  the default detection is both stdin and stdout being terminals, and nothing else
 *   LD-5  an old record, written without the field, shows "how it was settled was not recorded"
 *   LD-6  the blocked-action message tells the caller that settling without checking the provider
 *         is a guess, and no longer tells the agent to leave the command alone
 */
import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { main } from "@retrysafe/cli";
import { openLedger } from "@retrysafe/core";
import { FakeProvider } from "@retrysafe/tester";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fakeServer, startReady } from "../../packages/proxy/test/harness.ts";

interface RawDatabase {
  prepare(sql: string): { run(...params: unknown[]): unknown };
  close(): void;
}

// The SQLite driver core uses, loaded from core's own dependencies. Only for writing an
// old-format record (one without the field).
const Database = createRequire(
  fileURLToPath(new URL("../../packages/core/package.json", import.meta.url)),
)("better-sqlite3") as new (
  path: string,
) => RawDatabase;

const NOTE_ONE = "checked the provider dashboard for charge one";
const NOTE_TWO = "checked the provider dashboard for charge two";

afterEach(async () => {
  await cleanup();
});

interface Rig {
  readonly ledgerPath: string;
  readonly refusal: string;
  readonly operationId: string;
  readonly serverCalls: () => number;
}

/** A runtime whose first charge reply is lost: that charge is blocked as unknown. */
async function lostCharge(amount: number): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), "retrysafe-ld-"));
  const stateFile = join(dir, "effects.jsonl");
  const server = fakeServer(dir, {
    stateFile,
    requireMeta: true,
    faults: [{ tool: "create_charge", call: 1, fault: { kind: "commit-then-drop" } }],
  });
  const { client, ledgerPath } = await startReady(server, { dir, callTimeoutMs: 500 });
  const reply = await client.call("create_charge", { amount, currency: "usd", customer: "cus_1" });
  const result = reply.result as {
    isError?: boolean;
    _meta?: Record<string, unknown>;
    content?: Array<{ text?: string }>;
  };
  const answer = (result._meta?.["com.retrysafe/answer"] ?? {}) as Record<string, unknown>;
  expect(result.isError).toBe(true);
  expect(answer.code).toBe("retrysafe.uncertain");
  return {
    ledgerPath,
    refusal: result.content?.[0]?.text ?? "",
    operationId: answer.operation_id as string,
    serverCalls: () => FakeProvider.readEffects(stateFile).length,
  };
}

interface CliRun {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** Runs the command line with no terminal, or with detection overridden. */
async function runCli(
  argv: string[],
  options: { interactive?: boolean; stdinIsTty?: boolean; stdoutIsTty?: boolean } = {},
): Promise<CliRun> {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(stdin, { isTTY: options.stdinIsTty });
  Object.assign(stdout, { isTTY: options.stdoutIsTty });
  const out: string[] = [];
  const err: string[] = [];
  stdout.on("data", (d: Buffer) => out.push(String(d)));
  stderr.on("data", (d: Buffer) => err.push(String(d)));
  const code = await main(argv, {
    stdin,
    stdout,
    stderr,
    cwd: tmpdir(),
    ...(options.interactive === undefined ? {} : { interactive: options.interactive }),
  });
  return { code, out: out.join(""), err: err.join("") };
}

const resolveArgv = (rig: Rig, flag: "--confirmed" | "--not-executed", note: string): string[] => [
  "ops",
  "resolve",
  rig.operationId,
  flag,
  "--note",
  note,
  "--ledger",
  rig.ledgerPath,
];

const listArgv = (rig: Rig): string[] => ["ops", "list", "--ledger", rig.ledgerPath];

function attempts(rig: Rig): number {
  const ledger = openLedger(rig.ledgerPath, { readOnly: true });
  try {
    return ledger.attempts(rig.operationId).length;
  } finally {
    ledger.close();
  }
}

function storedRanBy(rig: Rig): unknown {
  const ledger = openLedger(rig.ledgerPath, { readOnly: true });
  try {
    return ledger.get(rig.operationId)?.manualResolution?.ranBy;
  } finally {
    ledger.close();
  }
}

describe("how each settle was run is recorded", () => {
  it("LD-1 a settle run with no terminal records a script, and ops list says so with the note", async () => {
    const rig = await lostCharge(500);
    const resolved = await runCli(resolveArgv(rig, "--confirmed", NOTE_ONE));
    expect(resolved.code).toBe(0);
    expect(resolved.out).toContain("settled by a script or agent");
    expect(storedRanBy(rig)).toBe("script");

    const listed = await runCli(listArgv(rig));
    expect(listed.code).toBe(0);
    expect(listed.out).toContain("Settled by a script or agent.");
    expect(listed.out).toContain(`Note: ${NOTE_ONE}`);
    expect(listed.out).not.toContain("person at a terminal");
  });

  it("LD-2 a settle run with interactive detection records a person at a terminal, and ops list says so with the note", async () => {
    const rig = await lostCharge(600);
    const resolved = await runCli(resolveArgv(rig, "--not-executed", NOTE_TWO), {
      interactive: true,
    });
    expect(resolved.code).toBe(0);
    expect(resolved.out).toContain("settled by a person at a terminal");
    expect(storedRanBy(rig)).toBe("interactive");

    const listed = await runCli(listArgv(rig));
    expect(listed.out).toContain("Settled by a person at a terminal.");
    expect(listed.out).toContain(`Note: ${NOTE_TWO}`);
    expect(listed.out).not.toContain("script or agent");
  });

  it("LD-3 neither kind of settle sends anything: no new effect at the server, no new attempt in the ledger", async () => {
    for (const interactive of [false, true]) {
      const rig = await lostCharge(700);
      const callsBefore = rig.serverCalls();
      const attemptsBefore = attempts(rig);
      expect(callsBefore).toBe(1);
      const resolved = await runCli(resolveArgv(rig, "--confirmed", NOTE_ONE), { interactive });
      expect(resolved.code).toBe(0);
      expect(resolved.out).toContain("Nothing was sent to the provider");
      expect(rig.serverCalls()).toBe(callsBefore);
      expect(attempts(rig)).toBe(attemptsBefore);
    }
  });

  it("LD-4 detection is both stdin and stdout being terminals, and nothing else", async () => {
    const cases: ReadonlyArray<readonly [boolean, boolean, "interactive" | "script"]> = [
      [true, true, "interactive"],
      [true, false, "script"],
      [false, true, "script"],
      [false, false, "script"],
    ];
    for (const [stdinIsTty, stdoutIsTty, expected] of cases) {
      const rig = await lostCharge(800);
      const resolved = await runCli(resolveArgv(rig, "--confirmed", NOTE_ONE), {
        stdinIsTty,
        stdoutIsTty,
      });
      expect(resolved.code).toBe(0);
      expect(storedRanBy(rig)).toBe(expected);
    }
  });

  it("LD-5 an old record, written without the field, shows that it was not recorded", async () => {
    const rig = await lostCharge(900);
    const resolved = await runCli(resolveArgv(rig, "--confirmed", NOTE_ONE));
    expect(resolved.code).toBe(0);

    // Make it look like a record from before the field existed: same JSON, field removed.
    const ledger = openLedger(rig.ledgerPath, { readOnly: true });
    const stored = ledger.get(rig.operationId)?.manualResolution;
    ledger.close();
    expect(stored).toBeTruthy();
    const { ranBy: _dropped, ...old } = stored as unknown as Record<string, unknown>;
    const db = new Database(rig.ledgerPath);
    db.prepare("UPDATE operations SET manual_resolution = ? WHERE operation_id = ?").run(
      JSON.stringify(old),
      rig.operationId,
    );
    db.close();
    expect(storedRanBy(rig)).toBeUndefined();

    const listed = await runCli(listArgv(rig));
    expect(listed.code).toBe(0);
    expect(listed.out).toContain("How it was settled was not recorded.");
    expect(listed.out).toContain(`Note: ${NOTE_ONE}`);
  });

  it("LD-6 the blocked-action message says settling without checking the provider is a guess", async () => {
    const rig = await lostCharge(1000);
    expect(rig.refusal).toContain(
      "Settling without checking with the provider is a guess, and a wrong guess can make the action run twice or not at all.",
    );
    expect(rig.refusal).not.toContain("should not run them on its own");
    expect(rig.refusal).toContain("This only updates RetrySafe's record and sends nothing.");
    expect(rig.refusal).toContain("send it again with a new operation ID");
  });
});
