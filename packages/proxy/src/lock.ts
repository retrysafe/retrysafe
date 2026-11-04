/**
 * The exclusive ledger lock now lives in core, so the hardened servers use the same code. This
 * module keeps the proxy's public names unchanged.
 */
export {
  acquireLedgerLock,
  type LedgerLock,
  LedgerLockedError,
  type LedgerLockOptions,
  lockPathFor,
  pidAlive,
} from "@retrysafe/core";
