// Makes a small real ledger with the installed @retrysafe/core, for the pack-and-install test.
// Usage: node make-history-ledger.mjs <ledger file> <label>
// The label is part of every operation ID, so two runs with different labels upload different
// operations. Three operations end (confirmed, still uncertain, failed safely); one has not ended.
import { argumentHash, openLedger, transition } from "@retrysafe/core";

const [path, label = "fixture"] = process.argv.slice(2);
if (path === undefined) throw new Error("usage: make-history-ledger.mjs <ledger file> <label>");

const classification = {
  mutating: true,
  effectClass: "irreversible",
  policy: "fail_closed",
  carrier: "none",
  source: "default",
  trustLevel: "UNKNOWN",
};
const now = Date.now();
const at = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
const ledger = openLedger(path);

function plan(id, tool, minutes) {
  ledger.plan({
    operationId: id,
    serverId: "fixture-server",
    toolName: tool,
    argumentHash: argumentHash({ customer: "someone@example.com", amount: 1234 }),
    classification,
    at: at(minutes),
  });
}

function step(id, to, minutes, reason) {
  const record = ledger.get(id);
  ledger.apply(
    transition({
      operationId: id,
      from: record.state,
      fromOutcome: record.outcome,
      to,
      attempt: record.attempt,
      reason: reason ?? `to ${to}`,
      at: at(minutes),
    }),
  );
}

const id = (name) => `01JFIXTURE-${label}-${name}`;
plan(id("a"), "create_refund", 30);
step(id("a"), "DISPATCHED", 29);
step(id("a"), "CONFIRMED", 28);
plan(id("b"), "send_email", 20);
step(id("b"), "DISPATCHED", 19);
step(id("b"), "UNCERTAIN", 18);
plan(id("c"), "create_refund", 10);
step(id("c"), "FAILED_SAFE", 9, "not_sent: nothing left this process");
plan(id("d"), "create_refund", 2);
ledger.close();
