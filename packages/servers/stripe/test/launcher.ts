// Stdio command for `retrysafe test`. It starts the fake Stripe API (recording every action to
// the state file the test harness provides), points the real server binary at it, and runs the
// binary. What `retrysafe test` talks to is the real server code over stdio.
//   node launcher.ts <ledger path>
import { FAKE_PROVIDER_STATE_ENV } from "@retrysafe/tester";
import { startFakeStripe } from "./fake-stripe.js";

const ledger = process.argv[2];
const stateFile = process.env[FAKE_PROVIDER_STATE_ENV];
if (ledger === undefined || stateFile === undefined) {
  process.stderr.write("launcher needs a ledger path and the harness's provider state file\n");
  process.exit(2);
}
const fake = await startFakeStripe({ stateFile });
process.env.STRIPE_SECRET_KEY = fake.apiKey;
process.env.STRIPE_BASE_URL = fake.url;
process.env.RETRYSAFE_LEDGER = ledger;
process.env.RETRYSAFE_HTTP_TIMEOUT_MS = "3000";
await import("../src/bin.ts");
