/**
 * Reads a local RetrySafe ledger (through @retrysafe/core, opened read-only) and makes the records
 * that `retrysafe history upload` sends. A record holds five things and nothing else:
 *
 *   opHash     SHA-256 of the operation ID, made here, so the hosted history never sees the ID
 *   tool       the tool name
 *   outcome    one word, from the ledger's end states
 *   createdAt, updatedAt (and settledAt)   times
 *   settledBy  the user name of whoever settled it on this machine, when someone did
 *
 * It never reads or sends arguments, the argument hash, provider answers, receipt fields from
 * the provider, notes, or the server id. Those stay in the ledger on this machine.
 */
import { createHash } from "node:crypto";
import {
  type Ledger,
  type OperationRecord,
  type OperationState,
  openLedger,
  outcomeIsUnknown,
} from "@retrysafe/core";

export type Outcome =
  | "confirmed"
  | "failed_safe"
  | "not_executed"
  | "uncertain"
  | "unresolved"
  | "compensated";

export interface CiMarker {
  provider: "github";
  repository: string;
  runId: string;
  commit: string;
}

/**
 * The only field names a record may have. A test pins this list, and the hosted history refuses
 * any other field anywhere in an upload.
 */
export const RECEIPT_FIELDS = [
  "opHash",
  "tool",
  "outcome",
  "createdAt",
  "updatedAt",
  "settledBy",
  "settledAt",
  "ci",
] as const;

/** Exactly the fields of the upload API. */
export interface UploadReceipt {
  opHash: string;
  tool: string;
  outcome: Outcome;
  createdAt: string;
  updatedAt: string;
  settledBy?: string;
  settledAt?: string;
  ci?: CiMarker;
}

export function hashOperationId(operationId: string): string {
  return createHash("sha256").update(operationId, "utf8").digest("hex");
}

/** The states that are uploaded. PLANNED and DISPATCHED are left out: they have not ended yet. */
const STATES: readonly OperationState[] = [
  "CONFIRMED",
  "FAILED_SAFE",
  "UNCERTAIN",
  "RECONCILING",
  "RECONCILED",
  "COMPENSATED",
];

/** The hosted history's word for where an operation ended up, or null when it has not ended. */
export function outcomeOf(record: OperationRecord, ledger: Pick<Ledger, "events">): Outcome | null {
  switch (record.state) {
    case "CONFIRMED":
      return "confirmed";
    case "COMPENSATED":
      return "compensated";
    case "UNCERTAIN":
    case "RECONCILING":
      return "uncertain";
    case "FAILED_SAFE":
      // A failure after a send that may have reached the provider is not a safe failure.
      return outcomeIsUnknown(record, ledger) ? "uncertain" : "failed_safe";
    case "RECONCILED":
      if (record.outcome === "confirmed") return "confirmed";
      if (record.outcome === "not_executed") return "not_executed";
      return "unresolved";
    default:
      return null;
  }
}

const EARLIEST_MS = Date.UTC(2025, 0, 1);

function iso(text: string): string | null {
  const ms = Date.parse(text);
  return Number.isNaN(ms) || ms < EARLIEST_MS ? null : new Date(ms).toISOString();
}

/** A tool name in the characters the hosted history accepts. */
function cleanTool(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 128);
  return cleaned === "" ? "unknown" : cleaned;
}

function cleanPerson(name: string): string | null {
  const cleaned = name.replace(/[^A-Za-z0-9_.@ -]/g, "_").slice(0, 64);
  return cleaned === "" ? null : cleaned;
}

export interface ReadOptions {
  /** Leave out operations last changed more than this many days before `now`. Default 90. */
  sinceDays?: number;
  /** Default true. False leaves out who settled it. */
  includeSettledBy?: boolean;
  now?: number;
}

export interface ReadResult {
  receipts: UploadReceipt[];
  /** Operations not yet ended (planned or sent and waiting), left for a later run. */
  notEnded: number;
  /** Operations left out because of their age or a time the hosted history would refuse. */
  skipped: number;
}

/** Reads one ledger file. Never writes to it. */
export function readLedger(path: string, options: ReadOptions = {}): ReadResult {
  const now = options.now ?? Date.now();
  const since = now - (options.sinceDays ?? 90) * 24 * 60 * 60 * 1000;
  const ledger = openLedger(path, { readOnly: true });
  try {
    const receipts: UploadReceipt[] = [];
    let skipped = 0;
    for (const state of STATES) {
      for (const record of ledger.listByState(state)) {
        const outcome = outcomeOf(record, ledger);
        const createdAt = iso(record.createdAt);
        let updatedAt = iso(record.updatedAt);
        if (outcome === null || createdAt === null || updatedAt === null) {
          skipped++;
          continue;
        }
        if (Date.parse(updatedAt) < Date.parse(createdAt)) updatedAt = createdAt;
        if (Date.parse(updatedAt) < since || Date.parse(updatedAt) > now + 12 * 60 * 60 * 1000) {
          skipped++;
          continue;
        }
        const receipt: UploadReceipt = {
          opHash: hashOperationId(record.operationId),
          tool: cleanTool(record.toolName),
          outcome,
          createdAt,
          updatedAt,
        };
        const manual = record.manualResolution;
        if (manual !== null && options.includeSettledBy !== false) {
          const by = cleanPerson(manual.by);
          const at = iso(manual.at);
          if (by !== null) receipt.settledBy = by;
          if (at !== null) receipt.settledAt = at;
        }
        receipts.push(receipt);
      }
    }
    // Operations that have not ended: PLANNED and DISPATCHED. Counted, not uploaded.
    const notEnded = ledger.listByState("PLANNED").length + ledger.listByState("DISPATCHED").length;
    return { receipts, notEnded, skipped };
  } finally {
    ledger.close();
  }
}

/** The CI marker for a GitHub Actions run, from its standard variables, or null outside one. */
export function ciMarkerFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): CiMarker | null {
  if (env.GITHUB_ACTIONS !== "true") return null;
  const repository = env.GITHUB_REPOSITORY ?? "";
  const runId = env.GITHUB_RUN_ID ?? "";
  const commit = (env.GITHUB_SHA ?? "").toLowerCase();
  if (!/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(repository)) return null;
  if (!/^[0-9]{1,20}$/.test(runId)) return null;
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) return null;
  return { provider: "github", repository, runId, commit };
}
