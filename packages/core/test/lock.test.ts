import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  acquireLedgerLock,
  LedgerLockedError,
  lockFileText,
  lockPathFor,
  processLockNonce,
} from "../src/lock.js";

let dir: string;
let ledgerPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "retrysafe-lock-"));
  ledgerPath = join(dir, "ledger.db");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("ledger lock (core)", () => {
  it("one holder at a time; the message names the holder and how to pick another ledger", () => {
    const lock = acquireLedgerLock(ledgerPath);
    expect(readFileSync(lockPathFor(ledgerPath), "utf8").split("\n")[0]).toBe(String(process.pid));
    let error: unknown;
    try {
      acquireLedgerLock(ledgerPath, {
        what: "hardened server",
        otherLedger: "set RETRYSAFE_LEDGER to a different file",
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(LedgerLockedError);
    const message = (error as Error).message;
    expect(message).toContain(`in use by process ${process.pid}`);
    expect(message).toContain("Only one hardened server may use a ledger at a time");
    expect(message).toContain("set RETRYSAFE_LEDGER to a different file");
    lock.release();
    lock.release();
    expect(existsSync(lockPathFor(ledgerPath))).toBe(false);
    acquireLedgerLock(ledgerPath).release();
  });

  it("the default message is the runtime's, unchanged", () => {
    const lock = acquireLedgerLock(ledgerPath);
    expect(() => acquireLedgerLock(ledgerPath)).toThrow(
      /Only one RetrySafe runtime may use a ledger at a time\. Stop the other one, or use a different ledger with --ledger\./,
    );
    lock.release();
  });

  it("reclaims a lock whose process is gone, and never one it cannot read", () => {
    writeFileSync(lockPathFor(ledgerPath), "999999999\n");
    const lock = acquireLedgerLock(ledgerPath);
    expect(readFileSync(lockPathFor(ledgerPath), "utf8").split("\n")[0]).toBe(String(process.pid));
    lock.release();
    writeFileSync(lockPathFor(ledgerPath), "garbage");
    expect(() => acquireLedgerLock(ledgerPath)).toThrow(/unreadable lock file/);
  });

  it("L5 pid reuse in a container: a lock with our own pid but another nonce is from an earlier process, and is reclaimed", () => {
    // A container restarts the server; the new process gets the same pid (often 1) as the one
    // that was killed hard and left its lock behind. That lock must not block the restart.
    // First the fifth review's case: a lock written by the earlier RetrySafe, holding only a pid.
    writeFileSync(lockPathFor(ledgerPath), `${process.pid}\n`);
    acquireLedgerLock(ledgerPath).release();
    expect(existsSync(lockPathFor(ledgerPath))).toBe(false);

    // Then a lock in today's format from an earlier process with our pid.
    const earlier = `${process.pid}\nan-earlier-process\n2026-10-12T00:00:00.000Z\n`;
    writeFileSync(lockPathFor(ledgerPath), earlier);
    const lock = acquireLedgerLock(ledgerPath);
    const lines = readFileSync(lockPathFor(ledgerPath), "utf8").split("\n");
    expect(lines[0]).toBe(String(process.pid));
    expect(lines[1]).toBe(processLockNonce());
    expect(Number.isNaN(Date.parse(lines[2] ?? ""))).toBe(false);
    // Our own live lock, same pid and same nonce, is held: a second open in this process fails.
    expect(() => acquireLedgerLock(ledgerPath)).toThrow(LedgerLockedError);
    lock.release();
    expect(existsSync(lockPathFor(ledgerPath))).toBe(false);

    // Release never removes a lock that another process now holds under our pid.
    const mine = acquireLedgerLock(ledgerPath);
    writeFileSync(lockPathFor(ledgerPath), earlier);
    mine.release();
    expect(readFileSync(lockPathFor(ledgerPath), "utf8")).toBe(earlier);
  });

  it("L6 a lock held by another live process is never reclaimed, whatever its nonce", () => {
    // The parent of this test runner is alive and is not us.
    const other = lockFileText({ pid: process.ppid, nonce: "someone-else", startedAt: null });
    writeFileSync(lockPathFor(ledgerPath), other);
    expect(() => acquireLedgerLock(ledgerPath)).toThrow(`in use by process ${process.ppid}`);
    expect(readFileSync(lockPathFor(ledgerPath), "utf8")).toBe(other);
  });

  it("L7 two containers on one ledger: a lock held by a process number that is not alive here is taken over", () => {
    // The lock names a process number, and each container numbers its processes on its own. A
    // lock written by a live process in another container, sharing this ledger file, names a
    // number that does not exist in this process space (or a different process here), so the lock
    // looks stale and is taken over: the second container does not notice the first. This pins
    // today's behaviour; the limits page says two containers must not use one ledger at once.
    const otherContainer = lockFileText({
      pid: 999999999,
      nonce: "a-process-in-another-container",
      startedAt: "2026-10-20T00:00:00.000Z",
    });
    writeFileSync(lockPathFor(ledgerPath), otherContainer);
    const lock = acquireLedgerLock(ledgerPath);
    const lines = readFileSync(lockPathFor(ledgerPath), "utf8").split("\n");
    expect(lines[0]).toBe(String(process.pid));
    expect(lines[1]).toBe(processLockNonce());
    lock.release();
    expect(existsSync(lockPathFor(ledgerPath))).toBe(false);
  });
});
