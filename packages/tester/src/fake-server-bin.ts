#!/usr/bin/env node
import { loadStdioConfig, runStdioServer, serverFromStdioConfig } from "./fake-server-stdio.ts";

const server = serverFromStdioConfig(loadStdioConfig(process.argv.slice(2), process.env));
await runStdioServer(server, process.stdin, process.stdout);
// Withheld responses can leave handles open; stdin has ended, so we are done.
process.exit(0);
