#!/usr/bin/env node
// Fails (exit 1) if any installed third-party package carries a copyleft or unknown licence.
// Checks prod and dev dependencies. Run after `pnpm install`.
import { spawnSync } from "node:child_process";

const COPYLEFT =
  /(^|[^A-Z])(A?GPL|LGPL|SSPL|EUPL|MPL|CDDL|EPL|OSL|CC-BY-SA|CC-BY-NC|GFDL|CPAL|RPL|Sleepycat)/i;
const UNKNOWN = /^(UNLICENSED|UNKNOWN|SEE LICENSE.*|NONE|)$/i;
const OWN_PREFIXES = ["@retrysafe/", "retrysafe"];

function listLicenses(flag) {
  const args = ["licenses", "list", "--json"];
  if (flag) args.push(flag);
  const run = spawnSync("pnpm", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const out = (run.stdout ?? "").trim();
  if (!out.startsWith("{")) {
    // pnpm prints a plain-text notice (not JSON) when a scope has no packages.
    if (run.status === 0 || /No licenses/i.test(out)) return {};
    console.error(run.stderr || out);
    process.exit(2);
  }
  return JSON.parse(out);
}

// An SPDX-style expression is acceptable if any OR alternative is fully acceptable,
// where an AND group needs every member acceptable.
function acceptable(expression) {
  const text = expression.trim();
  if (UNKNOWN.test(text)) return false;
  const alternatives = text.replace(/[()]/g, " ").split(/\s+OR\s+/i);
  return alternatives.some((alt) =>
    alt
      .split(/\s+AND\s+/i)
      .map((part) => part.trim())
      .every((part) => part !== "" && !UNKNOWN.test(part) && !COPYLEFT.test(part)),
  );
}

const seen = new Map();
for (const flag of ["--prod", "--dev", ""]) {
  for (const [license, pkgs] of Object.entries(listLicenses(flag))) {
    for (const pkg of pkgs) {
      if (OWN_PREFIXES.some((prefix) => pkg.name.startsWith(prefix))) continue;
      seen.set(`${pkg.name}@${(pkg.versions ?? []).join(",")}`, license);
    }
  }
}

const bad = [...seen].filter(([, license]) => !acceptable(license));
if (bad.length > 0) {
  console.error("Disallowed licences found:");
  for (const [pkg, license] of bad) console.error(`  ${pkg}: ${license || "(none)"}`);
  process.exit(1);
}
console.log(
  `Licence check passed: ${seen.size} third-party packages, no copyleft or unknown licences.`,
);
