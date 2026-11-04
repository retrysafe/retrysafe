import { fileURLToPath } from "node:url";
import { nodeArgsFor, StdioClient, TestClock, tempDir } from "../../../sdk/test/support/child.js";
import { type FakeResend, startFakeResend } from "./fake-resend.js";

const BIN = fileURLToPath(new URL("../src/bin.ts", import.meta.url));

export interface ResendHarness {
  readonly dir: string;
  readonly clock: TestClock;
  readonly fake: FakeResend;
  /** Starts the real server binary as a child process, wired to the fake Resend. */
  start(options?: { ledger?: string; baseUrl?: string; timeoutMs?: number }): Promise<StdioClient>;
  stop(): Promise<void>;
}

export async function resendHarness(): Promise<ResendHarness> {
  const dir = tempDir("retrysafe-resend-");
  const clock = new TestClock(dir);
  const fake = await startFakeResend({ clock: () => clock.now() });
  const clients: StdioClient[] = [];
  return {
    dir,
    clock,
    fake,
    async start(options = {}) {
      const client = new StdioClient(process.execPath, nodeArgsFor(BIN, { fakeClock: true }), {
        RESEND_API_KEY: fake.apiKey,
        RESEND_BASE_URL: options.baseUrl ?? fake.url,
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

export const EMAIL = {
  from: "Shop <orders@example.com>",
  to: "buyer@example.com",
  subject: "Your order",
  text: "Thanks for your order.",
} as const;
