#!/usr/bin/env node
import { runDemo } from "./demo.ts";

const HELP = `RetrySafe demo: the duplicate charge

Usage: pnpm demo [options]

Plays one lost reply against three setups, using a fake Stripe on this machine.
No network, nothing real is charged.

Options:
  --fast            Skip the pauses. The output is the same.
  --record <file>   Also write a terminal recording (asciicast v2) to <file>.
  --no-color        Plain text, no colour.
  --help            Show this help.
`;

interface Parsed {
  fast: boolean;
  color: boolean;
  record: string | undefined;
  help: boolean;
  error: string | undefined;
}

function parse(argv: readonly string[]): Parsed {
  const parsed: Parsed = {
    fast: false,
    color: process.stdout.isTTY === true && process.env.NO_COLOR === undefined,
    record: undefined,
    help: false,
    error: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg === "--fast") parsed.fast = true;
    else if (arg === "--no-color") parsed.color = false;
    else if (arg === "--help" || arg === "-h") parsed.help = true;
    else if (arg === "--record") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        parsed.error = "--record needs a file name, for example: --record demo.cast";
      } else {
        parsed.record = value;
        i += 1;
      }
    } else {
      parsed.error = `Unknown option: ${arg}`;
    }
  }
  return parsed;
}

const args = parse(process.argv.slice(2));
if (args.help) {
  process.stdout.write(HELP);
  process.exit(0);
}
if (args.error !== undefined) {
  process.stderr.write(`retrysafe-demo: ${args.error}\n\n${HELP}`);
  process.exit(2);
}

try {
  const result = await runDemo({
    fast: args.fast,
    color: args.color,
    write: (text) => {
      process.stdout.write(text);
    },
    ...(args.record === undefined ? {} : { recordPath: args.record }),
  });
  if (args.record !== undefined) process.stdout.write(`Recording written to ${args.record}\n`);
  process.stdout.write("", () => process.exit(result.ok ? 0 : 1));
} catch (error) {
  process.stderr.write(
    `retrysafe-demo: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
}
