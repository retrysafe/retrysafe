/**
 * `retrysafe history upload`: reads the local ledger(s) and sends one record per finished action to
 * your team's hosted history, with a team key.
 *
 * Opt-in. Importing this does nothing; a run happens only when `runHistoryUpload` is called, which
 * the command line does when someone types the command. The key comes from the environment
 * (`RETRYSAFE_TEAM_KEY`), never from an argument that would show in a process list or a CI log,
 * and is never printed. The hosted history answers a repeat of the same operation without counting
 * it again, so running this twice is safe.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { defaultLedgerDir } from "@retrysafe/core";
import { ciMarkerFromEnv, readLedger, type UploadReceipt } from "./history-receipts.js";

export const DEFAULT_HISTORY_SITE = "https://retrysafe.com";
const BATCH = 100;

export interface HistoryUploadOptions {
  /** Ledger files. Empty: every `.db` file in the default RetrySafe state folder. */
  ledgers: readonly string[];
  /** Site origin. Default https://retrysafe.com. */
  site?: string;
  sinceDays?: number;
  includeSettledBy?: boolean;
  includeCi?: boolean;
  /** True: read and build the records, send nothing, and need no key. */
  dryRun?: boolean;
  env: Readonly<Record<string, string | undefined>>;
  /** Injected in tests. Default: the global fetch. */
  fetch?: typeof fetch;
  now?: number;
}

export interface HistoryUploadReport {
  ledgers: number;
  read: number;
  notEnded: number;
  skipped: number;
  added: number;
  updated: number;
  expired: number;
  hidden: number;
  /** True when nothing was sent because of --dry-run. */
  dryRun: boolean;
  /** Where the records would go (dry run) or went. */
  endpoint: string;
  /** Every record that was (or, in a dry run, would be) sent, exactly as sent. */
  records: UploadReceipt[];
}

export class HistoryUploadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HistoryUploadError";
  }
}

function ledgerFiles(options: HistoryUploadOptions): string[] {
  if (options.ledgers.length > 0) return [...options.ledgers];
  const dir = defaultLedgerDir({ env: options.env });
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".db"))
      .sort()
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

function siteOrigin(options: HistoryUploadOptions): string {
  const raw = (options.site ?? options.env.RETRYSAFE_SITE_URL ?? DEFAULT_HISTORY_SITE).trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HistoryUploadError("The site address is not a web address.");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new HistoryUploadError("The site address must use https.");
  }
  return url.origin;
}

export async function runHistoryUpload(
  options: HistoryUploadOptions,
): Promise<HistoryUploadReport> {
  const dryRun = options.dryRun === true;
  const key = options.env.RETRYSAFE_TEAM_KEY?.trim() ?? "";
  if (!dryRun && key === "") {
    throw new HistoryUploadError("Set RETRYSAFE_TEAM_KEY to your team key. Nothing was uploaded.");
  }
  const origin = siteOrigin(options);
  const files = ledgerFiles(options);
  if (files.length === 0) {
    throw new HistoryUploadError(
      "No ledger found. Give one with --ledger <file>. Nothing was uploaded.",
    );
  }
  const ci = options.includeCi === false ? null : ciMarkerFromEnv(options.env);
  const send = options.fetch ?? fetch;
  const endpoint = `${origin}/v1/history`;
  const report: HistoryUploadReport = {
    ledgers: files.length,
    read: 0,
    notEnded: 0,
    skipped: 0,
    added: 0,
    updated: 0,
    expired: 0,
    hidden: 0,
    dryRun,
    endpoint,
    records: [],
  };
  const records: UploadReceipt[] = [];
  for (const file of files) {
    let read: ReturnType<typeof readLedger>;
    try {
      read = readLedger(file, {
        ...(options.sinceDays === undefined ? {} : { sinceDays: options.sinceDays }),
        ...(options.includeSettledBy === undefined
          ? {}
          : { includeSettledBy: options.includeSettledBy }),
        ...(options.now === undefined ? {} : { now: options.now }),
      });
    } catch {
      throw new HistoryUploadError(`Could not read the ledger ${file}. Nothing was uploaded.`);
    }
    report.notEnded += read.notEnded;
    report.skipped += read.skipped;
    for (const r of read.receipts) records.push(ci === null ? r : { ...r, ci });
  }
  report.read = records.length;
  report.records = records;
  if (dryRun) return report;
  for (let i = 0; i < records.length; i += BATCH) {
    const batch = records.slice(i, i + BATCH);
    let response: Response;
    try {
      response = await send(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({ receipts: batch }),
        // A redirect could carry the key to another address. Refuse it.
        redirect: "error",
      });
    } catch {
      throw new HistoryUploadError(
        "Could not reach the site. Nothing is lost: run it again later.",
      );
    }
    if (response.status === 401) {
      throw new HistoryUploadError(
        "The site did not accept the team key. Check it, or make a new one.",
      );
    }
    if (response.status === 403) {
      throw new HistoryUploadError(
        "Hosted history needs a plan. Your local RetrySafe is unaffected.",
      );
    }
    if (!response.ok) {
      throw new HistoryUploadError(`The site refused the upload (status ${response.status}).`);
    }
    let body: Partial<Record<"added" | "updated" | "expired" | "hidden", number>>;
    try {
      body = (await response.json()) as typeof body;
    } catch {
      body = {};
    }
    report.added += body.added ?? 0;
    report.updated += body.updated ?? 0;
    report.expired += body.expired ?? 0;
    report.hidden += body.hidden ?? 0;
  }
  return report;
}

/** The plain-words summary printed after a real upload. */
export function describeHistoryUpload(r: HistoryUploadReport): string {
  return [
    `Read ${r.ledgers} ${r.ledgers === 1 ? "ledger" : "ledgers"}, sent ${r.read} ${r.read === 1 ? "record" : "records"}.`,
    `New: ${r.added}. Updated: ${r.updated}. Too old for your plan: ${r.expired}.`,
    r.hidden > 0
      ? `${r.hidden} are over this month's limit and hidden until next month or an upgrade.`
      : "",
    r.notEnded > 0 ? `${r.notEnded} operations have not ended yet and were left for later.` : "",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/** What --dry-run prints: the count, then every record exactly as it would be sent. */
export function describeHistoryDryRun(r: HistoryUploadReport): string {
  return [
    `Dry run. Nothing was sent. No team key is needed for a dry run.`,
    `Read ${r.ledgers} ${r.ledgers === 1 ? "ledger" : "ledgers"}. Would send ${r.read} ${r.read === 1 ? "record" : "records"} to ${r.endpoint}.`,
    r.notEnded > 0
      ? `${r.notEnded} operations have not ended yet and would be left for later.`
      : "",
    r.skipped > 0 ? `${r.skipped} were left out because of their age or an unusable time.` : "",
    ...r.records.map((record) => JSON.stringify(record)),
  ]
    .filter((line) => line !== "")
    .join("\n");
}
