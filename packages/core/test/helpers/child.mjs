// Child process used by the ledger tests. Runs real ledger code in a separate process.
//   hold <db> <id>            plan + DISPATCHED, print READY, then wait to be killed
//   race <db> <id> <startMs>  spin until startMs, try PLANNED -> DISPATCHED, print WON or LOST

import { openLedger } from "../../src/ledger.ts";
import { argumentHash } from "../../src/operation-id.ts";
import { transition } from "../../src/state-machine.ts";

const [mode, dbPath, operationId, startAt] = process.argv.slice(2);
const ledger = openLedger(dbPath);

const classification = {
  mutating: true,
  effectClass: "irreversible",
  policy: "fail_closed",
  carrier: "none",
  source: "default",
  trustLevel: "UNKNOWN",
};

if (mode === "hold") {
  ledger.plan({
    operationId,
    serverId: "child",
    toolName: "charge",
    argumentHash: argumentHash({ amount: 100 }),
    classification,
    checkDeadline: null,
  });
  const record = ledger.get(operationId);
  ledger.apply(
    transition({
      operationId,
      from: "PLANNED",
      fromOutcome: null,
      to: "DISPATCHED",
      attempt: record.attempt,
      reason: "child dispatch",
    }),
  );
  process.stdout.write("READY\n");
  setInterval(() => {}, 1000);
} else if (mode === "race") {
  const record = ledger.get(operationId);
  const event = transition({
    operationId,
    from: "PLANNED",
    fromOutcome: null,
    to: "DISPATCHED",
    attempt: record.attempt,
    reason: "race",
  });
  while (Date.now() < Number(startAt)) {
    // spin so all children hit the ledger together
  }
  try {
    ledger.apply(event);
    process.stdout.write("WON\n");
  } catch (error) {
    process.stdout.write(`LOST ${error.code}\n`);
  }
  ledger.close();
} else {
  process.stderr.write(`unknown mode ${mode}\n`);
  process.exit(2);
}
