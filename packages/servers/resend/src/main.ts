import { defaultLedgerPath } from "@retrysafe/core";
import { serveStdio } from "@retrysafe/sdk";
import { createResendServer, DEFAULT_BASE_URL, SERVER_NAME } from "./server.js";

export interface MainStreams {
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
  readonly errors: NodeJS.WritableStream;
}

/** Reads the environment, starts the server on the given streams, and returns an exit code. */
export async function main(env: NodeJS.ProcessEnv, streams: MainStreams): Promise<number> {
  const apiKey = env.RESEND_API_KEY?.trim() ?? "";
  if (apiKey === "") {
    streams.errors.write(
      "retrysafe-resend: RESEND_API_KEY is not set. Set it to your Resend API key (use a test key while trying this out).\n",
    );
    return 1;
  }
  const baseUrl = env.RESEND_BASE_URL?.trim() || DEFAULT_BASE_URL;
  if (!/^https?:\/\//i.test(baseUrl)) {
    streams.errors.write("retrysafe-resend: RESEND_BASE_URL must start with http:// or https://\n");
    return 1;
  }
  const timeout = env.RETRYSAFE_HTTP_TIMEOUT_MS?.trim();
  const timeoutMs = timeout === undefined || timeout === "" ? undefined : Number(timeout);
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0)) {
    streams.errors.write(
      "retrysafe-resend: RETRYSAFE_HTTP_TIMEOUT_MS must be a whole number of milliseconds.\n",
    );
    return 1;
  }
  let running: ReturnType<typeof createResendServer>;
  try {
    running = createResendServer({
      apiKey,
      baseUrl,
      ledgerPath: env.RETRYSAFE_LEDGER?.trim() || defaultLedgerPath(SERVER_NAME, { env }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  } catch (error) {
    streams.errors.write(
      `retrysafe-resend: could not start: ${error instanceof Error ? error.message : "unknown error"}\n`,
    );
    return 1;
  }
  if (running.recovered.length > 0) {
    streams.errors.write(
      `retrysafe-resend: ${running.recovered.length} send(s) were in flight when the last run stopped. They are now marked uncertain and will be checked with Resend before anything is sent again.\n`,
    );
  }
  try {
    await serveStdio(running.server, { input: streams.input, output: streams.output });
  } finally {
    running.close();
  }
  return 0;
}
