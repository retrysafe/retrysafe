/**
 * Resolving by hand: an identical call with no operation ID stays
 * blocked while the first one is unknown, and `retrysafe ops resolve` is the way out. Every test
 * here goes through a real runtime (the stdio one and the HTTP one), a real ledger on disk, and
 * the real command line (`main`), running the very command the refusal prints.
 *
 *   LB-1  resolve never sends: the provider and the server see zero calls during it.
 *   LB-2  after "it happened", an identical call with no operation ID is a new operation and goes
 *         through. This checks that a deliberate repeat is never swallowed.
 *   LB-3  after "it did not happen", a retry with the same operation ID sends exactly once.
 *   LB-4  the refusal a blocked call gets names the exact commands and the new-ID option.
 *   LB-5  the printed command, run as printed, is refused: its note is a placeholder a person
 *         must replace with what they checked. The refusal says to check with the provider first and that settling without checking is a guess.
 *
 * Every resolve below runs the printed command with its placeholder note replaced by a real one.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { main } from "@retrysafe/cli";
import { NOTE_PLACEHOLDER, openLedger } from "@retrysafe/core";
import { type HttpProxy, startHttpProxy } from "@retrysafe/proxy";
import { FakeProvider } from "@retrysafe/tester";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanup as cleanupStdio,
  fakeServer,
  startReady,
} from "../../packages/proxy/test/harness.ts";
import {
  type FakeHttpUpstream,
  startFakeHttpUpstream,
} from "../../packages/proxy/test/http-upstream.ts";

/** RetrySafe's own machine-readable answer: always in `_meta["com.retrysafe/answer"]`. */
function answerIn(
  result: { _meta?: Record<string, unknown> } | undefined,
): Record<string, unknown> {
  return (result?._meta?.["com.retrysafe/answer"] ?? {}) as Record<string, unknown>;
}

const CHARGE = { amount: 500, currency: "usd", customer: "cus_1" } as const;
const LOST_FIRST_REPLY = [
  { tool: "create_charge", call: 1, fault: { kind: "commit-then-drop" } },
] as const;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await cleanupStdio();
});

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

interface Answer {
  readonly isError: boolean;
  readonly structured: Record<string, unknown>;
  readonly text: string;
}

/** A running runtime with a server behind it whose first reply is lost. */
interface Rig {
  readonly name: string;
  readonly ledgerPath: string;
  /** A charge, with the operation ID if the caller sends one. */
  charge(operationId?: string): Promise<Answer>;
  /** How many calls the server (and so the provider) really received. */
  serverCalls(): number;
}

async function stdioRig(): Promise<Rig> {
  const dir = tempDir("retrysafe-lb-stdio-");
  const stateFile = join(dir, "effects.jsonl");
  const server = fakeServer(dir, { stateFile, requireMeta: true, faults: [...LOST_FIRST_REPLY] });
  const { client, ledgerPath } = await startReady(server, { dir, callTimeoutMs: 500 });
  return {
    name: "stdio runtime",
    ledgerPath,
    async charge(operationId) {
      const reply = await client.call("create_charge", { ...CHARGE }, operationId);
      const result = reply.result as {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
        _meta?: Record<string, unknown>;
        content?: Array<{ text?: string }>;
      };
      return {
        isError: result.isError === true,
        structured: { ...(result.structuredContent ?? {}), ...answerIn(result) },
        text: result.content?.[0]?.text ?? "",
      };
    },
    serverCalls: () => FakeProvider.readEffects(stateFile).length,
  };
}

async function httpRig(): Promise<Rig> {
  const upstream: FakeHttpUpstream = await startFakeHttpUpstream({
    requireMeta: true,
    faults: [...LOST_FIRST_REPLY],
  });
  cleanups.push(() => upstream.close());
  const ledgerPath = join(tempDir("retrysafe-lb-http-"), "ledger.db");
  const proxy: HttpProxy = await startHttpProxy({
    upstreamUrl: upstream.url,
    listen: { port: 0 },
    ledgerPath,
    serverId: "fake-http-mcp",
    shutdownGraceMs: 2_000,
  });
  cleanups.push(() => proxy.stop());
  let id = 0;
  return {
    name: "HTTP runtime",
    ledgerPath,
    async charge(operationId) {
      const response = await fetch(proxy.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": "create_charge",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ++id,
          method: "tools/call",
          params: {
            name: "create_charge",
            arguments: { ...CHARGE },
            _meta:
              operationId === undefined ? {} : { "com.retrysafe/operation": { id: operationId } },
          },
        }),
      });
      const body = JSON.parse(await response.text()) as {
        result?: {
          isError?: boolean;
          structuredContent?: Record<string, unknown>;
          _meta?: Record<string, unknown>;
          content?: Array<{ text?: string }>;
        };
      };
      return {
        isError: body.result?.isError === true,
        structured: { ...(body.result?.structuredContent ?? {}), ...answerIn(body.result) },
        text: body.result?.content?.[0]?.text ?? "",
      };
    },
    serverCalls: () => upstream.toolCalls().length,
  };
}

const RIGS: ReadonlyArray<readonly [string, () => Promise<Rig>]> = [
  ["stdio runtime", stdioRig],
  ["HTTP runtime", httpRig],
];

/** Splits a command line the way a shell would, for plain and quoted words. */
function words(line: string): string[] {
  const out: string[] = [];
  const pattern = /'((?:[^']|'\\'')*)'|"([^"]*)"|(\S+)/g;
  for (let m = pattern.exec(line); m !== null; m = pattern.exec(line)) {
    out.push((m[1] ?? m[2] ?? m[3] ?? "").replaceAll("'\\''", "'"));
  }
  return out;
}

/** What a person writes after checking with the provider. */
const REAL_NOTE = "checked the provider dashboard for this charge";

/**
 * The command the refusal prints after `label`, as arguments for the command line. The printed
 * note is a placeholder; a person replaces it with what they found, which `note` stands for.
 * Pass `note: null` to run the command exactly as printed.
 */
function printedCommand(refusal: string, label: string, note: string | null = REAL_NOTE): string[] {
  const line = refusal.split("\n").find((l) => l.trim().startsWith(label));
  if (line === undefined) throw new Error(`The refusal has no "${label}" command:\n${refusal}`);
  const tokens = words(line.trim().slice(label.length).trim());
  expect(tokens[0]).toBe("retrysafe");
  const noteAt = tokens.indexOf("--note") + 1;
  expect(noteAt).toBeGreaterThan(0);
  expect(tokens[noteAt]).toBe(NOTE_PLACEHOLDER);
  if (note !== null) tokens[noteAt] = note;
  return tokens.slice(1);
}

async function runCli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out: string[] = [];
  const err: string[] = [];
  stdout.on("data", (d: Buffer) => out.push(String(d)));
  stderr.on("data", (d: Buffer) => err.push(String(d)));
  const code = await main(argv, { stdin: new PassThrough(), stdout, stderr, cwd: tmpdir() });
  return { code, out: out.join(""), err: err.join("") };
}

/** The first charge, whose reply is lost: blocked as unknown. */
async function lostCharge(rig: Rig): Promise<{ operationId: string; refusal: string }> {
  const first = await rig.charge();
  expect(first.isError).toBe(true);
  expect(first.structured.code).toBe("retrysafe.uncertain");
  expect(rig.serverCalls()).toBe(1);
  return { operationId: first.structured.operation_id as string, refusal: first.text };
}

function attemptsInLedger(path: string, operationId: string): number {
  const ledger = openLedger(path, { readOnly: true });
  try {
    return ledger.attempts(operationId).length;
  } finally {
    ledger.close();
  }
}

describe.each(RIGS)("resolving by hand through the %s", (_name, makeRig) => {
  it("LB-1 resolve never sends: the provider and the server see zero calls while an action is resolved", async () => {
    const rig = await makeRig();
    const { operationId, refusal } = await lostCharge(rig);
    const callsBefore = rig.serverCalls();
    const attemptsBefore = attemptsInLedger(rig.ledgerPath, operationId);

    // Resolve both ways (the second is refused as already resolved), by the printed commands.
    const resolved = await runCli(printedCommand(refusal, "It happened:"));
    expect(resolved.code).toBe(0);
    expect(resolved.out).toContain("Nothing was sent to the provider");
    const again = await runCli(printedCommand(refusal, "It did not happen:"));
    expect(again.code).toBe(1);
    expect(again.err).toContain("already resolved by hand");

    expect(rig.serverCalls()).toBe(callsBefore);
    expect(attemptsInLedger(rig.ledgerPath, operationId)).toBe(attemptsBefore);
    const ledger = openLedger(rig.ledgerPath, { readOnly: true });
    try {
      expect(ledger.get(operationId)).toMatchObject({
        state: "RECONCILED",
        outcome: "confirmed",
      });
      expect(ledger.get(operationId)?.manualResolution?.note).toBe(REAL_NOTE);
    } finally {
      ledger.close();
    }
  });

  it("LB-2 after resolving as confirmed, an identical call with no operation ID is a new operation and goes through (day-10 kill-rule check)", async () => {
    const rig = await makeRig();
    const { operationId, refusal } = await lostCharge(rig);

    // Still blocked before anyone resolves it: nothing reaches the server.
    const blocked = await rig.charge();
    expect(blocked.structured.code).toBe("retrysafe.uncertain");
    expect(blocked.structured.operation_id).toBe(operationId);
    expect(rig.serverCalls()).toBe(1);

    const resolved = await runCli(printedCommand(refusal, "It happened:"));
    expect(resolved.code).toBe(0);
    expect(resolved.out).toContain("new, separate action");

    const next = await rig.charge();
    expect(next.isError).toBe(false);
    expect(next.structured.operation_id ?? "").not.toBe(operationId);
    // The deliberate repeat really ran: a second call reached the server, and the answer is the
    // fresh result, not the first one handed back.
    expect(rig.serverCalls()).toBe(2);
    expect(next.text).not.toContain("did not run it again");
  });

  it("LB-3 after resolving as not executed, a retry with the same operation ID sends exactly once", async () => {
    const rig = await makeRig();
    const { operationId, refusal } = await lostCharge(rig);

    // Before resolving, a retry with the same ID is still held back.
    const held = await rig.charge(operationId);
    expect(held.structured.code).toBe("retrysafe.uncertain");
    expect(rig.serverCalls()).toBe(1);

    const resolved = await runCli(printedCommand(refusal, "It did not happen:"));
    expect(resolved.code).toBe(0);
    expect(resolved.out).toContain("sends it once");
    expect(rig.serverCalls()).toBe(1);

    const retry = await rig.charge(operationId);
    expect(retry.isError).toBe(false);
    expect(rig.serverCalls()).toBe(2);

    // And only once: the same ID again is a repeat answer, not a third call.
    const repeat = await rig.charge(operationId);
    // The tools were never listed, so RetrySafe does not know the tool declares no output schema
    // and marks a repeat with no kept result as an error. It is still not a third call.
    expect(repeat.structured.code).toBe("retrysafe.repeat_without_result");
    expect(rig.serverCalls()).toBe(2);
  });

  it("LB-4 a blocked call is told the exact commands, the operation ID and the new-ID option, in plain words", async () => {
    const rig = await makeRig();
    const { operationId } = await lostCharge(rig);
    const blocked = await rig.charge();
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain("RetrySafe did not run this action again.");
    expect(blocked.text).toContain(`retrysafe ops resolve ${operationId} --confirmed --note`);
    expect(blocked.text).toContain(`retrysafe ops resolve ${operationId} --not-executed --note`);
    expect(blocked.text).toContain("send it again with a new operation ID");
    expect(blocked.text).toContain("sends nothing");
    expect(rig.serverCalls()).toBe(1);
  });

  it("LB-5 the printed command run as printed is refused for its placeholder note, and nothing changes or is sent", async () => {
    const rig = await makeRig();
    const { operationId, refusal } = await lostCharge(rig);
    expect(refusal).toContain(`--note "${NOTE_PLACEHOLDER}"`);
    expect(refusal).toContain(
      "Check with the provider first, then run one of these, replacing the note with what you found. Settling without checking with the provider is a guess, and a wrong guess can make the action run twice or not at all.",
    );
    for (const label of ["It happened:", "It did not happen:"]) {
      const asPrinted = await runCli(printedCommand(refusal, label, null));
      expect(asPrinted.code).toBe(1);
      expect(asPrinted.err).toContain("still the placeholder");
      expect(asPrinted.err).toContain("Nothing was changed");
    }
    const old = await runCli(printedCommand(refusal, "It happened:", "what you checked"));
    expect(old.code).toBe(1);
    expect(rig.serverCalls()).toBe(1);
    const ledger = openLedger(rig.ledgerPath, { readOnly: true });
    try {
      expect(ledger.get(operationId)?.manualResolution ?? null).toBeNull();
    } finally {
      ledger.close();
    }
    // Still blocked: an identical call sends nothing.
    const blocked = await rig.charge();
    expect(blocked.structured.code).toBe("retrysafe.uncertain");
    expect(rig.serverCalls()).toBe(1);
  });
});
