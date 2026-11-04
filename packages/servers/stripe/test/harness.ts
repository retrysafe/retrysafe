import { fileURLToPath } from "node:url";
import { nodeArgsFor, StdioClient, TestClock, tempDir } from "../../../sdk/test/support/child.js";
import { type FakeStripe, startFakeStripe } from "./fake-stripe.js";

export const BIN = fileURLToPath(new URL("../src/bin.ts", import.meta.url));

export interface StripeHarness {
  readonly dir: string;
  readonly clock: TestClock;
  readonly fake: FakeStripe;
  /** Starts the real server binary as a child process, wired to the fake Stripe. */
  start(options?: { ledger?: string; baseUrl?: string; timeoutMs?: number }): Promise<StdioClient>;
  stop(): Promise<void>;
}

export async function stripeHarness(): Promise<StripeHarness> {
  const dir = tempDir("retrysafe-stripe-");
  const clock = new TestClock(dir);
  const fake = await startFakeStripe({ clock: () => clock.now() });
  const clients: StdioClient[] = [];
  return {
    dir,
    clock,
    fake,
    async start(options = {}) {
      const client = new StdioClient(process.execPath, nodeArgsFor(BIN, { fakeClock: true }), {
        STRIPE_SECRET_KEY: fake.apiKey,
        STRIPE_BASE_URL: options.baseUrl ?? fake.url,
        RETRYSAFE_LEDGER: options.ledger ?? `${dir}/ledger.db`,
        RETRYSAFE_HTTP_TIMEOUT_MS: String(options.timeoutMs ?? 1500),
        RETRYSAFE_TEST_CLOCK_FILE: clock.file,
      });
      clients.push(client);
      await client.initialize();
      return client;
    },
    async stop() {
      for (const client of clients) {
        if (client.child.exitCode === null) {
          try {
            await client.close();
          } catch {
            client.kill();
          }
        }
      }
      await fake.close();
    },
  };
}

export const REFUND = { charge: "ch_test_1", amount: 500 } as const;
