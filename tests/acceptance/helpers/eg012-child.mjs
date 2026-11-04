// Child process for EG-012: runs the real guard against the fake server, then dies for real.
//   node eg012-child.mjs <ledger.db> <provider-state.jsonl> <operation-id>
// The fake server commits the charge, fsyncs it, prints COMMITTED and then parks forever without answering, so
// the parent can SIGKILL this process while the operation is DISPATCHED.

import { classify, createGuard, openLedger } from "../../../packages/core/src/index.ts";
import {
  createFakeClient,
  createFakeServer,
  FakeProvider,
} from "../../../packages/tester/src/index.ts";

// The held response is a promise that never settles; keep the process alive until it is killed.
setInterval(() => {}, 1000);

const [ledgerPath, stateFile, operationId] = process.argv.slice(2);

const provider = new FakeProvider({ stateFile });
const server = createFakeServer({
  provider,
  faults: [
    {
      tool: "create_charge",
      call: 1,
      fault: {
        kind: "process-kill",
        // Park here, before the client is told anything, so the ledger still says DISPATCHED.
        onCommitted: () => {
          process.stdout.write("COMMITTED\n");
          return new Promise(() => {});
        },
      },
    },
  ],
});
const client = createFakeClient(server);
const guard = createGuard({ ledger: openLedger(ledgerPath), serverId: "fake-mcp" });
const args = { amount: 500, currency: "usd", customer: "cus_1" };

await guard.execute({
  operationId,
  toolName: "create_charge",
  args,
  classification: classify({ toolName: "create_charge", serverTrusted: false }),
  dispatch: (ctx) =>
    client.callTool("create_charge", { ...args, idempotency_key: ctx.idempotencyKey }, ctx.meta),
});
process.stdout.write("UNEXPECTED: the call returned\n");
