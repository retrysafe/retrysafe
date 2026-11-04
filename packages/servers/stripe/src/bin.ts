#!/usr/bin/env node
import { main } from "./main.js";

const code = await main(process.env, {
  input: process.stdin,
  output: process.stdout,
  errors: process.stderr,
});
// Keep-alive connections can hold the process open after stdin ends; flush, then leave.
process.stdout.write("", () => process.exit(code));
