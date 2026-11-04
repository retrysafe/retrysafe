#!/usr/bin/env node
// Stand-in for `retrysafe profile validate` until the CLI package exists.
import { formatReport, validateCommand } from "./command.js";

const args = process.argv.slice(2);
const { ok, report } = validateCommand(args.length > 0 ? args : ["profiles"]);
console.log(formatReport(report));
process.exit(ok ? 0 : 1);
