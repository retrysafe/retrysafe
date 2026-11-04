import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  argumentHash,
  type Classification,
  createOperationIdGenerator,
  openLedger,
  transition,
} from "@retrysafe/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashOperationId, readLedger } from "../src/index.js";

// Two limits of hosted history, written in plain words in docs/limits.md under "Hosted history".
// These tests pin today's behaviour of the command line. A change to it is a deliberate change.

const NOW = Date.UTC(2026, 9, 20, 12, 0, 0);

const classification: Classification = {
  mutating: true,
  effectClass: "irreversible",
  policy: "fail_closed",
  carrier: "none",
  source: "default",
  trustLevel: "UNKNOWN",
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "retrysafe-history-limits-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A ledger with one confirmed operation, under an operation ID the caller chose. */
function ledgerWith(file: string, operationId: string, tool: string): string {
  const path = join(dir, file);
  const ledger = openLedger(path);
  const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
  ledger.plan({
    operationId,
    serverId: file,
    toolName: tool,
    argumentHash: argumentHash({ n: 1 }),
    classification,
    at: at(10),
  });
  for (const [to, minutes] of [
    ["DISPATCHED", 9],
    ["CONFIRMED", 8],
  ] as const) {
    const record = ledger.get(operationId);
    if (record === null) throw new Error("missing");
    ledger.apply(
      transition({
        operationId,
        from: record.state,
        fromOutcome: record.outcome,
        to,
        attempt: record.attempt,
        reason: `to ${to}`,
        at: at(minutes),
      }),
    );
  }
  ledger.close();
  return path;
}

describe("hosted history limits", () => {
  it("LIMIT-HIST-1 the operation-ID hash is plain SHA-256 with no salt, so a chosen readable ID can be confirmed by guessing", () => {
    const chosen = "refund-order-1042";
    const uploaded = hashOperationId(chosen);
    // Plain SHA-256 of the ID's UTF-8 bytes, nothing mixed in. Anyone can compute it.
    expect(uploaded).toBe(createHash("sha256").update(chosen, "utf8").digest("hex"));
    // The same ID gives the same hash every time and on every machine: there is no salt.
    expect(hashOperationId(chosen)).toBe(uploaded);

    // Someone who sees the hash and guesses the pattern confirms the ID.
    const guesses = Array.from({ length: 2000 }, (_, n) => `refund-order-${n}`);
    expect(guesses.find((g) => hashOperationId(g) === uploaded)).toBe(chosen);

    // An ID the runtime makes is random (80 random bits), so there is no pattern to guess.
    const next = createOperationIdGenerator();
    const made = next();
    expect(made).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(next()).not.toBe(made);
  });

  it("LIMIT-HIST-2a two ledgers that reuse an operation ID send receipts with the same hash, whatever the tool", () => {
    const one = readLedger(ledgerWith("server-one.db", "same-id", "create_refund"), { now: NOW });
    const two = readLedger(ledgerWith("server-two.db", "same-id", "send_email"), { now: NOW });
    expect(one.receipts).toHaveLength(1);
    expect(two.receipts).toHaveLength(1);
    expect(one.receipts[0]?.tool).toBe("create_refund");
    expect(two.receipts[0]?.tool).toBe("send_email");
    // The receipt carries no server name, so the hosted history cannot tell the two apart.
    expect(one.receipts[0]?.opHash).toBe(two.receipts[0]?.opHash);
  });
});
