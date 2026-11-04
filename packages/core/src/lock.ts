/**
 * Exclusive ledger lock. Two processes sharing one ledger is unsafe: startup recovery turns
 * every in-flight call into UNCERTAIN, which would break a live call in the other process, and
 * the re-issue match and reply-delivery flag assume one process answers each client. The
 * runtimes and the hardened servers all take this lock before they open the ledger.
 *
 * The lock is a file next to the ledger that holds the owner's pid, a random nonce made once per
 * process, and the process start time. It is created whole and in one step (written to a
 * private temp file, then hard-linked into place), so another process can never read it half
 * written, and creation fails if the lock already exists. A lock is stale when its pid is no
 * longer alive, or when the pid is our own but the nonce is not: a previous incarnation of this
 * process number left it, which is common in a container, where a restarted process often gets
 * the same low pid. A lock with our pid and our nonce is held by this very process. A reused pid
 * that belongs to another live process looks alive, so the lock is then kept: refusing to start
 * is the safe direction. The start time is kept for people reading the file.
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";

export class LedgerLockedError extends Error {
  readonly lockPath: string;
  readonly holderPid: number | null;

  constructor(lockPath: string, holderPid: number | null, detail: string) {
    super(detail);
    this.name = "LedgerLockedError";
    this.lockPath = lockPath;
    this.holderPid = holderPid;
  }
}

export interface LedgerLock {
  readonly path: string;
  /** Removes the lock if it is still ours. Safe to call more than once. */
  release(): void;
}

export function lockPathFor(ledgerPath: string): string {
  return `${ledgerPath}.lock`;
}

/** Made once per process: tells this process's locks apart from a previous one with our pid. */
const PROCESS_NONCE = randomBytes(16).toString("hex");
/** When this process started (ISO 8601), recorded in the lock for people reading it. */
const PROCESS_STARTED_AT = new Date(Date.now() - process.uptime() * 1000).toISOString();

/** What a lock file says about its owner. A lock from an older RetrySafe has no nonce. */
export interface LockOwner {
  readonly pid: number;
  readonly nonce: string | null;
  readonly startedAt: string | null;
}

/** This process's nonce, for tests and diagnostics. */
export function processLockNonce(): string {
  return PROCESS_NONCE;
}

/** The text of a lock file for this process. */
export function lockFileText(
  owner: LockOwner = { pid: process.pid, nonce: PROCESS_NONCE, startedAt: PROCESS_STARTED_AT },
): string {
  return `${owner.pid}\n${owner.nonce ?? ""}\n${owner.startedAt ?? ""}\n`;
}

/** True if a process with this pid exists (even one we may not signal). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readOwner(lockPath: string): LockOwner | null | "missing" {
  let text: string;
  try {
    text = readFileSync(lockPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
  const [pidLine = "", nonceLine = "", startedLine = ""] = text.split("\n");
  const pid = Number(pidLine.trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const nonce = nonceLine.trim();
  const startedAt = startedLine.trim();
  return {
    pid,
    nonce: nonce === "" ? null : nonce,
    startedAt: startedAt === "" ? null : startedAt,
  };
}

function sameOwner(a: LockOwner, b: LockOwner): boolean {
  return a.pid === b.pid && a.nonce === b.nonce;
}

/**
 * Is a lock with this owner stale? Its process is gone, or it carries our pid but not our
 * nonce, so an earlier process with our number left it.
 */
function isStale(owner: LockOwner): boolean {
  if (owner.pid === process.pid) return owner.nonce !== PROCESS_NONCE;
  return !pidAlive(owner.pid);
}

/** Create the lock file with our pid in it, or return false if one already exists. */
function tryCreate(lockPath: string): boolean {
  const temp = `${lockPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  const fd = openSync(temp, "wx");
  try {
    writeSync(fd, lockFileText());
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(temp, lockPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // The temp file is private to us; nothing else depends on it.
    }
  }
}

export interface LedgerLockOptions {
  /** What is refused, for the message. Default "RetrySafe runtime". */
  readonly what?: string;
  /** How to pick another ledger, for the message. Default "use a different ledger with --ledger". */
  readonly otherLedger?: string;
}

function held(
  lockPath: string,
  ledgerPath: string,
  pid: number | null,
  options: LedgerLockOptions,
): LedgerLockedError {
  const who = pid === null ? "an unreadable lock file" : `process ${pid}`;
  const what = options.what ?? "RetrySafe runtime";
  const other = options.otherLedger ?? "use a different ledger with --ledger";
  return new LedgerLockedError(
    lockPath,
    pid,
    `The ledger ${ledgerPath} is in use by ${who}. Only one ${what} may use a ledger at a time. ` +
      `Stop the other one, or ${other}. ` +
      `If you are sure nothing is running, delete ${lockPath}.`,
  );
}

/** Take the exclusive lock for a ledger. Throws LedgerLockedError if another live process holds it. */
export function acquireLedgerLock(ledgerPath: string, options: LedgerLockOptions = {}): LedgerLock {
  const lockPath = lockPathFor(ledgerPath);
  for (let attempt = 0; attempt < 5; attempt++) {
    if (tryCreate(lockPath)) return makeLock(lockPath);

    const owner = readOwner(lockPath);
    if (owner === "missing") continue; // released between our attempt and our read: try again
    if (owner === null || !isStale(owner)) {
      throw held(lockPath, ledgerPath, owner?.pid ?? null, options);
    }

    // Stale: its owner is gone. Move it aside in one atomic step rather than deleting it, then
    // check what we moved. If it was not the stale lock we saw (someone reclaimed it first),
    // put it back and give up instead of running beside them.
    const aside = `${lockPath}.stale.${process.pid}.${Math.random().toString(36).slice(2)}`;
    try {
      renameSync(lockPath, aside);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const moved = readOwner(aside);
    if (typeof moved === "object" && moved !== null && sameOwner(moved, owner)) {
      try {
        unlinkSync(aside);
      } catch {
        // Leftover stale file is harmless.
      }
      continue;
    }
    try {
      linkSync(aside, lockPath);
    } catch {
      // Someone else already holds the lock again; either way we do not proceed.
    }
    try {
      unlinkSync(aside);
    } catch {
      // Leftover file is harmless.
    }
    throw held(
      lockPath,
      ledgerPath,
      typeof moved === "object" && moved !== null ? moved.pid : null,
      options,
    );
  }
  throw held(lockPath, ledgerPath, null, options);
}

function makeLock(lockPath: string): LedgerLock {
  let released = false;
  return {
    path: lockPath,
    release() {
      if (released) return;
      released = true;
      // Only remove a lock that is still ours: our pid and our nonce.
      const owner = readOwner(lockPath);
      if (
        typeof owner === "object" &&
        owner !== null &&
        owner.pid === process.pid &&
        owner.nonce === PROCESS_NONCE
      ) {
        try {
          unlinkSync(lockPath);
        } catch {
          // Already gone.
        }
      }
    },
  };
}
