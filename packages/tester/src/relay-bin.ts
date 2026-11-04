#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseRelayArgs, runRelay } from "./transport.ts";

const parsed = parseRelayArgs(process.argv.slice(2));
// When the host hands over the server's environment (a file), it goes to the server and to
// nothing else: this process keeps the environment it was started with.
const env =
  parsed.serverEnvFile === undefined
    ? undefined
    : (JSON.parse(readFileSync(parsed.serverEnvFile, "utf8")) as NodeJS.ProcessEnv);
const code = await runRelay({
  plan: parsed.plan,
  command: parsed.command,
  args: parsed.args,
  ...(env === undefined ? {} : { env }),
  ...(parsed.serverCwd === undefined ? {} : { cwd: parsed.serverCwd }),
  input: process.stdin,
  output: process.stdout,
});
// Stdin may still be open when the server is gone; flush our output, then leave.
process.stdout.write("", () => process.exit(code));
