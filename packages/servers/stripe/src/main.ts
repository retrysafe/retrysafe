import { defaultLedgerPath } from "@retrysafe/core";
import { serveStdio } from "@retrysafe/sdk";
import {
  createStripeServer,
  DEFAULT_BASE_URL,
  isTestKey,
  LiveKeyError,
  SERVER_NAME,
} from "./server.js";

export interface MainStreams {
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
  readonly errors: NodeJS.WritableStream;
}

/** Reads the environment, starts the server on the given streams, and returns an exit code. */
export async function main(env: NodeJS.ProcessEnv, streams: MainStreams): Promise<number> {
  const apiKey = env.STRIPE_SECRET_KEY?.trim() ?? "";
  if (apiKey === "") {
    streams.errors.write(
      "retrysafe-stripe: STRIPE_SECRET_KEY is not set. Set it to a Stripe test-mode key (sk_test_...).\n",
    );
    return 1;
  }
  if (!isTestKey(apiKey)) {
    streams.errors.write(`retrysafe-stripe: ${new LiveKeyError().message}\n`);
    return 1;
  }
  const baseUrl = env.STRIPE_BASE_URL?.trim() || DEFAULT_BASE_URL;
  if (!/^https?:\/\//i.test(baseUrl)) {
    streams.errors.write("retrysafe-stripe: STRIPE_BASE_URL must start with http:// or https://\n");
    return 1;
  }
  const timeout = env.RETRYSAFE_HTTP_TIMEOUT_MS?.trim();
  const timeoutMs = timeout === undefined || timeout === "" ? undefined : Number(timeout);
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0)) {
    streams.errors.write(
      "retrysafe-stripe: RETRYSAFE_HTTP_TIMEOUT_MS must be a whole number of milliseconds.\n",
    );
    return 1;
  }
  let running: ReturnType<typeof createStripeServer>;
  try {
    running = createStripeServer({
      apiKey,
      baseUrl,
      ledgerPath: env.RETRYSAFE_LEDGER?.trim() || defaultLedgerPath(SERVER_NAME, { env }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  } catch (error) {
    streams.errors.write(
      `retrysafe-stripe: could not start: ${error instanceof Error ? error.message : "unknown error"}\n`,
    );
    return 1;
  }
  if (running.recovered.length > 0) {
    streams.errors.write(
      `retrysafe-stripe: ${running.recovered.length} action(s) were in flight when the last run stopped. They are now marked uncertain and will be checked with Stripe before anything is sent again.\n`,
    );
  }
  try {
    await serveStdio(running.server, { input: streams.input, output: streams.output });
  } finally {
    running.close();
  }
  return 0;
}
