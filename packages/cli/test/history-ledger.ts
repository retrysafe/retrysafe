/**
 * A real ledger filled with operations in every state, made with the core's own ledger and state
 * machine. Used by the history upload tests here and by the hosted history's end-to-end tests.
 */
import {
  argumentHash,
  type Classification,
  type OperationState,
  openLedger,
  transition,
} from "@retrysafe/core";

const classification: Classification = {
  mutating: true,
  effectClass: "irreversible",
  policy: "fail_closed",
  carrier: "none",
  source: "default",
  trustLevel: "UNKNOWN",
};

/** Things that live in the ledger and must never leave the machine. */
export const LEDGER_SECRETS = {
  email: "jane.customer@example.com",
  providerId: "re_secret_provider_id_123",
  server: "stripe-production-server",
  note: "Checked the Stripe dashboard and the refund is there",
};

export const LEDGER_ARGUMENTS = { customer: LEDGER_SECRETS.email, amount: 5000 };

export interface MadeLedger {
  confirmed: string;
  uncertain: string;
  failedSafe: string;
  byHand: string;
  planned: string;
  dispatched: string;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Writes the ledger file at `path`. `now` is the clock the operations are dated against. */
export function makeHistoryLedger(path: string, now: number): MadeLedger {
  const ledger = openLedger(path);
  const at = (minutesAgo: number) => iso(now - minutesAgo * 60_000);
  let n = 0;
  const idFor = () => `01JTESTOP${String(++n).padStart(17, "0")}`;
  const plan = (id: string, tool: string, minutes: number) =>
    ledger.plan({
      operationId: id,
      serverId: LEDGER_SECRETS.server,
      toolName: tool,
      argumentHash: argumentHash(LEDGER_ARGUMENTS),
      classification,
      at: at(minutes),
    });
  const step = (
    id: string,
    to: OperationState,
    minutes: number,
    extra: {
      outcome?: "confirmed" | "not_executed" | "unresolved";
      manual?: boolean;
      reason?: string;
      patch?: Parameters<typeof ledger.apply>[1];
    } = {},
  ) => {
    const record = ledger.get(id);
    if (record === null) throw new Error("missing");
    ledger.apply(
      transition({
        operationId: id,
        from: record.state,
        fromOutcome: record.outcome,
        to,
        ...(extra.outcome === undefined ? {} : { outcome: extra.outcome }),
        ...(extra.manual === true ? { manual: true } : {}),
        attempt: record.attempt,
        reason: extra.reason ?? `to ${to}`,
        at: at(minutes),
      }),
      extra.patch,
    );
  };
  const made: MadeLedger = {
    confirmed: idFor(),
    uncertain: idFor(),
    failedSafe: idFor(),
    byHand: idFor(),
    planned: idFor(),
    dispatched: idFor(),
  };
  plan(made.confirmed, "create_refund", 50);
  step(made.confirmed, "DISPATCHED", 49);
  step(made.confirmed, "CONFIRMED", 48, {
    patch: { receipt: { field: "id", value: LEDGER_SECRETS.providerId, observedAt: at(48) } },
  });

  plan(made.uncertain, "send_email", 40);
  step(made.uncertain, "DISPATCHED", 39);
  step(made.uncertain, "UNCERTAIN", 38);

  plan(made.failedSafe, "create_refund", 30);
  step(made.failedSafe, "FAILED_SAFE", 29, { reason: "not_sent: nothing left this process" });

  plan(made.byHand, "create refund/with:odd chars", 20);
  step(made.byHand, "DISPATCHED", 19);
  step(made.byHand, "UNCERTAIN", 18);
  step(made.byHand, "RECONCILED", 10, {
    outcome: "confirmed",
    manual: true,
    patch: {
      manualResolution: {
        resolution: "confirmed",
        note: LEDGER_SECRETS.note,
        by: "sam",
        at: at(10),
        ranBy: "interactive",
      },
    },
  });

  plan(made.planned, "create_refund", 5);
  plan(made.dispatched, "create_refund", 4);
  step(made.dispatched, "DISPATCHED", 3);
  ledger.close();
  return made;
}
