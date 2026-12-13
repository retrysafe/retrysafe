#!/usr/bin/env node
// Pack, install, run: proves the npm packages work the way a stranger would get them.
//
//   1. builds the repo (skip with --no-build),
//   2. `pnpm pack`s every package in PUBLISH_SET into <work>/tarballs,
//   3. unpacks each tarball and scans it for private material
//      (release-export.sh --scan-only, when that script is in the tree),
//   4. installs the tarballs, and nothing else from this repo, into an empty folder with plain
//      `npm install`,
//   5. runs `npx @retrysafe/cli test -- <the fake MCP server from @retrysafe/tester>` there and checks
//      that a well-formed report came out.
//
// Nothing is published and nothing is written to the npm registry. The work folder is outside the
// repository. npm runs with its own empty config, cache and home folder, so the owner's ~/.npmrc is
// neither read nor changed. Third-party dependencies (better-sqlite3, ajv, yaml) are fetched from
// the public registry, so this needs network. Our own packages come only from the tarballs.
//
// Usage: node scripts/pack-install.mjs [--work <dir>] [--no-build] [--keep]
//   --work <dir>  Use this folder (must be outside the repo, missing or empty). Default: a new
//                 folder under the OS temp folder. The folder is kept when --work or --keep is given.
// Exit codes: 0 report produced and well-formed, 1 something failed, 2 usage error.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** What goes to npm, in dependency order. Everything else in the repo stays private. */
const PUBLISH_SET = [
  "packages/core",
  "packages/profiles",
  "packages/proxy",
  "packages/sdk",
  "packages/tester",
  "packages/cli",
  "packages/servers/stripe",
  "packages/servers/resend",
];

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function say(text) {
  console.log(`pack-install: ${text}`);
}

function fail(text, code = 1) {
  console.error(`pack-install: ${text}`);
  process.exit(code);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  if (result.error) fail(`could not run ${command}: ${result.error.message}`);
  return result;
}

function runOrFail(label, command, args, options) {
  const result = run(command, args, options);
  if (result.status !== 0) {
    process.stderr.write(result.stdout ?? "");
    process.stderr.write(result.stderr ?? "");
    fail(`${label} failed (exit ${result.status})`);
  }
  return result;
}

function parseArgs(argv) {
  const options = { work: undefined, build: true, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--work") {
      options.work = argv[++i];
      if (options.work === undefined) fail("--work needs a folder", 2);
    } else if (arg === "--no-build") options.build = false;
    else if (arg === "--keep") options.keep = true;
    else fail(`unknown option ${arg}`, 2);
  }
  return options;
}

function insideRepo(path) {
  const rel = relative(repoRoot, resolve(path));
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep));
}

function validateReport(path) {
  const report = JSON.parse(readFileSync(path, "utf8"));
  const problems = [];
  if (report.schemaVersion !== 1) problems.push("schemaVersion is not 1");
  if (!["SAFE", "DUPLICATES"].includes(report.verdict))
    problems.push(`verdict is ${report.verdict}`);
  if (!Array.isArray(report.tools) || report.tools.length === 0) problems.push("no tools tested");
  if (report.server?.name === undefined) problems.push("no server name");
  if (report.summary?.toolCalls === undefined) problems.push("no summary");
  if (!Array.isArray(report.problems) || report.problems.length > 0)
    problems.push("report lists problems");
  return { report, problems };
}

const options = parseArgs(process.argv.slice(2));
const explicitWork = options.work !== undefined;
const work = resolve(options.work ?? mkdtempSync(join(tmpdir(), "retrysafe-pack-install-")));
if (insideRepo(work)) fail(`the work folder must be outside the repository: ${work}`, 2);
if (existsSync(work) && readdirSync(work).length > 0)
  fail(`the work folder is not empty: ${work}`, 2);

const tarballs = join(work, "tarballs");
const unpacked = join(work, "unpacked");
const project = join(work, "project");
const npmHome = join(work, "npm-home");
for (const dir of [tarballs, unpacked, project, npmHome]) mkdirSync(dir, { recursive: true });

// npm gets its own empty user config, global config, cache and home folder.
const emptyConfig = join(npmHome, "npmrc");
writeFileSync(emptyConfig, "");
writeFileSync(join(npmHome, "npmrc-global"), "");
const npmEnv = {
  ...process.env,
  HOME: npmHome,
  USERPROFILE: npmHome,
  NPM_CONFIG_USERCONFIG: emptyConfig,
  NPM_CONFIG_GLOBALCONFIG: join(npmHome, "npmrc-global"),
  NPM_CONFIG_CACHE: join(npmHome, "cache"),
  NPM_CONFIG_UPDATE_NOTIFIER: "false",
  NPM_CONFIG_AUDIT: "false",
  NPM_CONFIG_FUND: "false",
};
for (const name of Object.keys(npmEnv)) {
  // A token or registry from the caller's environment must not reach this run.
  if (/^npm_config_(_auth|registry|.*token)/i.test(name) || name === "NODE_AUTH_TOKEN")
    delete npmEnv[name];
}

try {
  say(`work folder ${work}`);

  if (options.build) {
    say("building");
    runOrFail("pnpm build", "pnpm", ["build"], { cwd: repoRoot });
  }

  // Pack. pnpm turns workspace:^ into real version ranges in the packed package.json.
  for (const dir of PUBLISH_SET) {
    const cwd = join(repoRoot, dir);
    say(`packing ${dir}`);
    const packed = run("pnpm", ["pack", "--pack-destination", tarballs], { cwd });
    // prepack copies LICENSE, NOTICE and the profiles in; take them out of the working tree again.
    run("node", [join(repoRoot, "scripts", "prepack.mjs"), "--clean"], { cwd });
    if (packed.status !== 0) {
      process.stderr.write(packed.stdout ?? "");
      process.stderr.write(packed.stderr ?? "");
      fail(`pnpm pack failed in ${dir}`);
    }
  }
  const files = readdirSync(tarballs)
    .filter((f) => f.endsWith(".tgz"))
    .sort();
  if (files.length !== PUBLISH_SET.length) {
    fail(`expected ${PUBLISH_SET.length} tarballs, found ${files.length}: ${files.join(", ")}`);
  }

  // Unpack each tarball and scan it.
  for (const file of files) {
    const target = join(unpacked, file.replace(/\.tgz$/, ""));
    mkdirSync(target, { recursive: true });
    runOrFail(`unpacking ${file}`, "tar", ["-xzf", join(tarballs, file), "-C", target]);
  }
  // The scan script belongs to the private planning repo; the public export leaves it out. Where it
  // is missing this step is skipped, and everything else here still runs.
  const scanScript = join(repoRoot, "scripts", "release-export.sh");
  const scan = existsSync(scanScript)
    ? run("sh", [scanScript, "--scan-only", unpacked], { cwd: repoRoot })
    : null;
  // Packed files are mapped back to the repo files they came from, so the reviewed allow-list
  // entries cover the compiled copies. Anything that is not a clean pass stops the run: unmarked
  // hits (exit 1), a refused or missing script (exit 2, or the script could not start).
  if (scan === null) {
    say("scan skipped: release-export.sh is not in this tree");
  } else if (scan.status === 0) {
    const summary = (scan.stdout ?? "").match(/^scan hits: .*$/m);
    say(`scan-only: PASS (${summary ? summary[0] : "no summary line"})`);
  } else {
    process.stdout.write(scan.stdout ?? "");
    process.stderr.write(scan.stderr ?? "");
    fail(
      scan.status === 1
        ? "scan-only found private material in the packed files"
        : `scan-only did not run cleanly (exit ${scan.status})`,
    );
  }

  // Install into an empty folder: our tarballs only; third-party dependencies from the registry.
  writeFileSync(
    join(project, "package.json"),
    `${JSON.stringify({ name: "retrysafe-pack-install-smoke", version: "0.0.0", private: true, type: "module" }, null, 2)}\n`,
  );
  say("npm install of the tarballs");
  runOrFail(
    "npm install",
    "npm",
    [
      "install",
      "--no-audit",
      "--no-fund",
      "--loglevel=error",
      ...files.map((f) => join(tarballs, f)),
    ],
    { cwd: project, env: npmEnv },
  );

  // 1. The command starts and the fake server is where the package says it is.
  runOrFail("npx @retrysafe/cli --help", "npx", ["--no-install", "@retrysafe/cli", "--help"], {
    cwd: project,
    env: npmEnv,
  });
  const fakeServer = join("node_modules", "@retrysafe", "tester", "dist", "fake-server-bin.js");
  if (!existsSync(join(project, fakeServer)))
    fail(`the installed tester package has no ${fakeServer}`);

  // 2. The hardened servers can read their profiles from the installed packages.
  const profileCheck = `
    import { loadHardenedProfile } from "@retrysafe/sdk";
    const stripe = loadHardenedProfile("stripe", "refunds.create", { toolName: "create-refund" });
    const resend = loadHardenedProfile("resend", "emails.send", { toolName: "send-email" });
    console.log("profiles ok", stripe.profile.provider, resend.profile.provider);
  `;
  const profiles = run("node", ["--input-type=module", "-e", profileCheck], {
    cwd: project,
    env: npmEnv,
  });
  if (profiles.status !== 0) {
    process.stderr.write(profiles.stderr ?? "");
    fail("the installed packages could not load the shipped profiles");
  }
  say(profiles.stdout.trim());
  runOrFail(
    "retrysafe profile validate",
    "npx",
    [
      "--no-install",
      "@retrysafe/cli",
      "profile",
      "validate",
      join("node_modules", "@retrysafe", "profiles", "profiles"),
    ],
    { cwd: project, env: npmEnv },
  );

  // 3. The test the README promises. Exit 0 (SAFE) and 1 (DUPLICATES) both mean a report was made.
  const out = join(project, "retrysafe-report");
  say("npx @retrysafe/cli test -- <fake server>");
  const test = run(
    "npx",
    ["--no-install", "@retrysafe/cli", "test", "--out", out, "--", "node", fakeServer],
    { cwd: project, env: npmEnv },
  );
  if (test.status !== 0 && test.status !== 1) {
    process.stderr.write(test.stdout ?? "");
    process.stderr.write(test.stderr ?? "");
    fail(`retrysafe test exited ${test.status}, so there is no verdict`);
  }
  for (const name of ["report.json", "report.md", "badge.svg"]) {
    if (!existsSync(join(out, name))) fail(`retrysafe test did not write ${name}`);
  }
  const { report, problems } = validateReport(join(out, "report.json"));
  if (problems.length > 0) fail(`report.json is not well-formed: ${problems.join("; ")}`);
  say(`report ok: ${report.verdict}, ${report.tools.length} tools tested, exit ${test.status}`);
  say(`report ${join(out, "report.json")}`);
  say(`tarballs ${tarballs}`);
} finally {
  if (!explicitWork && !options.keep) rmSync(work, { recursive: true, force: true });
}
