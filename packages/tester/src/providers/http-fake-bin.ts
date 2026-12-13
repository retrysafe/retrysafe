#!/usr/bin/env node
/**
 * Runs the recording fake provider as a process, for a container on a network with no way out.
 *
 *   http-fake-bin --profile stripe --port 8080 --state /state/effects.jsonl
 *     [--mutation-path <regex>]... [--read-path <regex>]...
 *     [--tls-cert <file> --tls-key <file> [--tls-port 443]]
 *     [--static-get <path>=<file>]...   answer GET <path> with the file (JSON)
 */
import { readFileSync } from "node:fs";
import { HttpFakeProvider, withPathRules } from "./http-fake.ts";
import { ALL_HTTP_FAKE_PROFILES } from "./more-profiles.ts";

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

function flags(name: string): string[] {
  const out: string[] = [];
  process.argv.forEach((arg, i) => {
    const value = process.argv[i + 1];
    if (arg === `--${name}` && value !== undefined) out.push(value);
  });
  return out;
}

const profileName = flag("profile") ?? "generic";
const baseProfile = ALL_HTTP_FAKE_PROFILES[profileName];
if (baseProfile === undefined) {
  process.stderr.write(`Unknown profile "${profileName}".\n`);
  process.exit(2);
}
const profile = withPathRules(baseProfile, {
  mutationPaths: flags("mutation-path").map((p) => new RegExp(p)),
  readPaths: flags("read-path").map((p) => new RegExp(p)),
});
const state = flag("state");
const verbose = process.argv.includes("--verbose");
const staticGets = new Map(
  flags("static-get").map((pair) => {
    const at = pair.indexOf("=");
    return [pair.slice(0, at), readFileSync(pair.slice(at + 1), "utf8")] as const;
  }),
);
const fake = new HttpFakeProvider({
  profile,
  ...(staticGets.size === 0
    ? {}
    : {
        readFallback: (request) => {
          const body = request.method === "GET" ? staticGets.get(request.path) : undefined;
          return body === undefined ? undefined : { status: 200, body };
        },
      }),
  ...(state === undefined ? {} : { stateFile: state }),
  ...(verbose ? { onRequest: (line: string) => process.stderr.write(`${line}\n`) } : {}),
});
const url = await fake.listen(Number(flag("port") ?? "8080"), flag("host") ?? "0.0.0.0");
process.stderr.write(`fake provider "${profile.name}" listening on ${url}\n`);
const certFile = flag("tls-cert");
const keyFile = flag("tls-key");
if (certFile !== undefined && keyFile !== undefined) {
  const tlsUrl = await fake.listenTls(
    Number(flag("tls-port") ?? "443"),
    flag("host") ?? "0.0.0.0",
    {
      cert: readFileSync(certFile, "utf8"),
      key: readFileSync(keyFile, "utf8"),
    },
  );
  process.stderr.write(`fake provider "${profile.name}" listening for https on ${tlsUrl}\n`);
}
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    void fake.close().then(() => process.exit(0));
  });
}
