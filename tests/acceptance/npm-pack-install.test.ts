/**
 * The npm packages, packed and installed the way a stranger would get them (scripts/pack-install.mjs).
 * Nothing is published and nothing is written to the npm registry.
 *
 *   NPM-1  The script packs, installs into an empty folder outside the repo, and finishes.
 *   NPM-2  `npx @retrysafe/cli test -- <fake server>` in that folder wrote a well-formed report.
 *   NPM-3  Every packed manifest is publishable: a real version, no private flag, no workspace
 *          ranges, licence, repository, engines, and public access for the scoped ones.
 *   NPM-4  No tarball holds planning files, private notes or anything shaped like a key.
 *   NPM-5  The installed hardened servers can read the Effect Profiles that ship in the package.
 *   NPM-6  Exactly the intended packages are public; the store and the demo stay private.
 *   NPM-7  The private-term scan (release-export.sh --scan-only) passes over the unpacked tarballs
 *          (skipped where scripts/release-export.sh is not in the tree, as in the public export):
 *          the compiled files are matched to the reviewed allow-list through their source files.
 *   NPM-8  `retrysafe history upload --dry-run`, run from that empty folder against a real ledger,
 *          prints exactly the allowed fields, sends nothing, needs no key, and never prints one.
 *   NPM-9  On demand (RETRYSAFE_PREVIEW_E2E=1, with RETRYSAFE_PREVIEW_URL and
 *          RETRYSAFE_PREVIEW_TEAM_KEY for a test team on a preview site): the same command does a
 *          real upload, the site accepts it, and a raw upload with one extra field is refused.
 *
 * This is slow (about 30 seconds) and needs the network: the third-party dependencies
 * (better-sqlite3, ajv, yaml) are fetched from the public npm registry. Our own packages come only
 * from the tarballs. npm runs with its own empty config, cache and home folder, so ~/.npmrc is never
 * read. It uses the built packages when they all exist, and builds first when they do not.
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

/** The public set: what a user can run or import. Order does not matter. */
const PUBLIC: Readonly<Record<string, string>> = {
  "packages/cli": "@retrysafe/cli",
  "packages/core": "@retrysafe/core",
  "packages/profiles": "@retrysafe/profiles",
  "packages/proxy": "@retrysafe/proxy",
  "packages/sdk": "@retrysafe/sdk",
  "packages/tester": "@retrysafe/tester",
  "packages/servers/stripe": "@retrysafe/server-stripe",
  "packages/servers/resend": "@retrysafe/server-resend",
};
const PRIVATE = ["packages/demo", "apps/store"];

const FORBIDDEN_NAMES =
  /^(STATUS\.md|DECISIONS\.md|ROADMAP\.md|CLAUDE\.md|REVIEW[^/]*\.md|\.env(\..*)?|\.npmrc)$/;
// Key-shaped values: the prefix followed by enough characters to be a key. The bare prefixes appear
// in the code and help text on purpose (they are how a live key is recognised and refused).
const SECRET_SHAPES: readonly RegExp[] = [
  /sk_live_[A-Za-z0-9]{10,}/,
  /sk_test_[A-Za-z0-9]{10,}/,
  /rk_live_[A-Za-z0-9]{10,}/,
  /\bre_[A-Za-z0-9]{8,}/,
  /\bghp_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bnpm_[A-Za-z0-9]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

let scratch = "";
let work = "";
let scriptOutput = "";
let scriptStatus: number | null = null;
let unpacked = "";

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

/** The installed command, run directly, with a bare environment plus what a test adds. */
function installedRetrysafe(args: string[], env: Record<string, string>) {
  const project = join(work, "project");
  return spawnSync(join(project, "node_modules", ".bin", "retrysafe"), args, {
    cwd: project,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: join(scratch, "home"), ...env },
  });
}

/** A ledger made with the installed core package, in the empty project folder. */
function installedLedger(label: string): string {
  const project = join(work, "project");
  const script = join(project, "make-history-ledger.mjs");
  copyFileSync(join(repoRoot, "tests", "acceptance", "helpers", "make-history-ledger.mjs"), script);
  const ledger = join(project, `history-${label}.db`);
  const made = spawnSync(process.execPath, [script, ledger, label], {
    cwd: project,
    encoding: "utf8",
  });
  expect(made.status, `${made.stdout}${made.stderr}`).toBe(0);
  return ledger;
}

const ALLOWED_FIELDS = [
  "opHash",
  "tool",
  "outcome",
  "createdAt",
  "updatedAt",
  "settledBy",
  "settledAt",
  "ci",
];

function tarballs(): string[] {
  return readdirSync(join(work, "tarballs"))
    .filter((f) => f.endsWith(".tgz"))
    .sort();
}

function manifestOf(tarball: string): Record<string, unknown> {
  return readJson(join(unpacked, tarball.replace(/\.tgz$/, ""), "package", "package.json"));
}

/**
 * The environment of the pack-and-install run. The vitest config points the other tests at the
 * repository's profiles folder (RETRYSAFE_PROFILES_DIR) so that none of them reads the copy this
 * run makes inside packages/profiles. Here that variable must be gone: NPM-5 proves the installed
 * packages find the profiles that ship inside them.
 */
function packEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.RETRYSAFE_PROFILES_DIR;
  return env;
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "retrysafe-npm-pack-test-"));
  work = join(scratch, "run");
  const built = Object.keys(PUBLIC).every((dir) => existsSync(join(repoRoot, dir, "dist")));
  const run = spawnSync(
    process.execPath,
    [
      join(repoRoot, "scripts", "pack-install.mjs"),
      "--work",
      work,
      ...(built ? ["--no-build"] : []),
    ],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: packEnv() },
  );
  scriptStatus = run.status;
  scriptOutput = `${run.stdout ?? ""}${run.stderr ?? ""}`;

  unpacked = join(scratch, "unpacked");
  mkdirSync(unpacked, { recursive: true });
  if (existsSync(join(work, "tarballs"))) {
    for (const tarball of tarballs()) {
      const target = join(unpacked, tarball.replace(/\.tgz$/, ""));
      mkdirSync(target, { recursive: true });
      const untar = spawnSync("tar", ["-xzf", join(work, "tarballs", tarball), "-C", target]);
      if (untar.status !== 0) throw new Error(`could not unpack ${tarball}`);
    }
  }
}, 600_000);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("the npm packages, packed and installed", () => {
  it("NPM-1: pack-install packs every public package and installs them into an empty folder", () => {
    expect(scriptOutput).toContain("npm install of the tarballs");
    expect(scriptStatus, scriptOutput).toBe(0);
    expect(work.startsWith(repoRoot)).toBe(false);
    expect(tarballs()).toHaveLength(Object.keys(PUBLIC).length);
    expect(
      existsSync(join(work, "project", "node_modules", "@retrysafe", "cli", "package.json")),
    ).toBe(true);
  });

  it("NPM-2: npx @retrysafe/cli test against the fake server writes a well-formed report", () => {
    const out = join(work, "project", "retrysafe-report");
    for (const name of ["report.json", "report.md", "badge.svg"]) {
      expect(existsSync(join(out, name)), name).toBe(true);
    }
    const report = readJson(join(out, "report.json")) as {
      schemaVersion: number;
      verdict: string;
      server: { name: string };
      tools: unknown[];
      summary: { toolCalls: number };
      problems: unknown[];
    };
    expect(report.schemaVersion).toBe(1);
    expect(["SAFE", "DUPLICATES"]).toContain(report.verdict);
    expect(report.server.name).toBe("retrysafe-fake-server");
    expect(report.tools.length).toBeGreaterThan(0);
    expect(report.summary.toolCalls).toBeGreaterThan(0);
    expect(report.problems).toEqual([]);
    expect(readFileSync(join(out, "badge.svg"), "utf8")).toContain("<svg");
    expect(readFileSync(join(out, "report.md"), "utf8").length).toBeGreaterThan(100);
  });

  it("NPM-3: every packed manifest is publishable", () => {
    const names: string[] = [];
    for (const tarball of tarballs()) {
      const m = manifestOf(tarball) as Record<string, unknown> & {
        name: string;
        version: string;
        repository: { url: string; directory: string };
        bugs: { email: string };
        engines: { node: string };
        publishConfig?: { access?: string };
        files?: string[];
      };
      names.push(m.name);
      expect(m.version, m.name).toBe("0.1.0");
      expect(m.private, m.name).toBeUndefined();
      expect(m.license, m.name).toBe("Apache-2.0");
      expect(m.repository.url, m.name).toBe("git+https://github.com/retrysafe/retrysafe.git");
      expect(m.repository.directory, m.name).toMatch(/^packages\//);
      expect(m.bugs.email, m.name).toBe("hello@retrysafe.com");
      expect(m.engines.node, m.name).toBe(">=22");
      if (m.name.startsWith("@")) expect(m.publishConfig?.access, m.name).toBe("public");
      for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
        const deps = (m[field] ?? {}) as Record<string, string>;
        for (const [dep, range] of Object.entries(deps)) {
          expect(range, `${m.name} ${field} ${dep}`).not.toMatch(/workspace:/);
          if (dep.startsWith("@retrysafe/")) {
            expect(range, `${m.name} ${field} ${dep}`).toBe("^0.1.0");
          }
        }
      }
      // What the manifest points at is in the tarball.
      const root = join(unpacked, `${tarballName(m.name)}-0.1.0`, "package");
      const entries = [
        m.main,
        ...Object.values((m.bin ?? {}) as Record<string, string>),
      ] as string[];
      for (const entry of entries) {
        expect(existsSync(join(root, entry)), `${m.name} ${entry}`).toBe(true);
      }
      for (const file of ["README.md", "LICENSE", "NOTICE"]) {
        expect(existsSync(join(root, file)), `${m.name} ${file}`).toBe(true);
      }
      expect(readFileSync(join(root, "README.md"), "utf8")).not.toMatch(/vibes/i);
    }
    expect(names.sort()).toEqual(Object.values(PUBLIC).sort());
  });

  it("NPM-4: no tarball holds planning files, private notes or anything shaped like a key", () => {
    const files = listFiles(unpacked);
    expect(files.length).toBeGreaterThan(50);
    const bad: string[] = [];
    for (const file of files) {
      const rel = relative(unpacked, file);
      const parts = rel.split("/");
      const name = parts[parts.length - 1] ?? "";
      if (FORBIDDEN_NAMES.test(name)) bad.push(`${rel}: planning or secret file name`);
      if (rel.includes("docs/private")) bad.push(`${rel}: private folder`);
      if (parts.includes("src") || parts.includes("test") || parts.includes("tests")) {
        bad.push(`${rel}: source or test file`);
      }
      if (/\.(map|tsbuildinfo|sqlite3?|db)$/.test(name)) bad.push(`${rel}: build or data artefact`);
      if (/^tsconfig.*\.json$/.test(name)) bad.push(`${rel}: tsconfig`);
      if (statSync(file).size > 2_000_000) continue;
      const text = readFileSync(file, "utf8");
      for (const shape of SECRET_SHAPES) {
        if (shape.test(text)) bad.push(`${rel}: matches ${shape}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("NPM-5: the installed hardened servers read the Effect Profiles that ship in the package", () => {
    expect(scriptOutput).toContain("profiles ok stripe resend");
    const shipped = join(
      work,
      "project",
      "node_modules",
      "@retrysafe",
      "profiles",
      "profiles",
      "stripe",
      "refunds.create.yaml",
    );
    expect(existsSync(shipped)).toBe(true);
    // The profiles in the package are the repository's profiles.
    expect(readFileSync(shipped, "utf8")).toBe(
      readFileSync(join(repoRoot, "profiles", "stripe", "refunds.create.yaml"), "utf8"),
    );
    // And the repository checkout is left clean: pack-time copies are removed again.
    expect(existsSync(join(repoRoot, "packages", "profiles", "profiles"))).toBe(false);
  });

  it("NPM-6: exactly the intended packages are public; the store and the demo stay private", () => {
    for (const dir of Object.keys(PUBLIC)) {
      expect(readJson(join(repoRoot, dir, "package.json")).private, dir).toBeUndefined();
    }
    for (const dir of PRIVATE) {
      expect(readJson(join(repoRoot, dir, "package.json")).private, dir).toBe(true);
    }
    // The root of the monorepo is private too.
    expect(readJson(join(repoRoot, "package.json")).private).toBe(true);
  });

  it.skipIf(!existsSync(join(repoRoot, "scripts", "release-export.sh")))(
    "NPM-7: the private-term scan passes over the unpacked tarballs, with the allow-list applied through the source files",
    () => {
      // pack-install.mjs ran the scan and would have exited non-zero on any unmarked hit.
      expect(scriptOutput).toMatch(
        /scan-only: PASS \(scan hits: +\d+ \(unmarked 0, allowed \d+\)\)/,
      );
      // Run it again here over the same unpacked files.
      const scan = spawnSync(
        "sh",
        [join(repoRoot, "scripts", "release-export.sh"), "--scan-only", unpacked],
        {
          encoding: "utf8",
        },
      );
      expect(scan.status, scan.stdout).toBe(0);
      expect(scan.stdout).toContain("result: PASS");
      expect(scan.stdout).toMatch(/scan hits: +\d+ \(unmarked 0, allowed \d+\)/);
      // The compiled copies were matched through their sources, and both paths are printed.
      expect(scan.stdout).toContain("[source packages/tester/src/server-env.ts]");
      expect(scan.stdout).toContain("[source packages/cli/src/main.ts]");
      expect(scan.stdout).toContain("[source profiles/aws-ec2/run_instances.yaml]");
    },
  );
});

describe("hosted history upload, from the installed package", () => {
  it("NPM-8: history upload --dry-run runs from the empty folder, shows the allowed fields only, sends nothing", () => {
    const ledger = installedLedger("dry");
    const key = `rst_${"c".repeat(64)}`;
    // No key: a dry run still works.
    const bare = installedRetrysafe(["history", "upload", "--dry-run", "--ledger", ledger], {});
    expect(bare.status, bare.stderr).toBe(0);
    const lines = bare.stdout.trim().split("\n");
    expect(lines[0]).toContain("Dry run. Nothing was sent");
    expect(lines[1]).toContain("Would send 3 records to https://retrysafe.com/v1/history");
    const records = lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
    expect(records).toHaveLength(3);
    for (const record of records) {
      expect(Object.keys(record).sort()).toEqual([
        "createdAt",
        "opHash",
        "outcome",
        "tool",
        "updatedAt",
      ]);
      for (const field of Object.keys(record)) expect(ALLOWED_FIELDS).toContain(field);
      expect(record.opHash).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(bare.stdout).not.toContain("someone@example.com");
    expect(bare.stdout).not.toContain("01JFIXTURE");
    // With a key in the environment: still nothing is sent, and the key is never printed.
    const keyed = installedRetrysafe(["history", "upload", "--dry-run", "--ledger", ledger], {
      RETRYSAFE_TEAM_KEY: key,
      RETRYSAFE_SITE_URL: "https://127.0.0.1:9",
    });
    expect(keyed.status, keyed.stderr).toBe(0);
    expect(`${keyed.stdout}${keyed.stderr}`).not.toContain(key);
    // A real run without a key sends nothing and says why.
    const noKey = installedRetrysafe(["history", "upload", "--ledger", ledger], {});
    expect(noKey.status).toBe(1);
    expect(noKey.stderr).toContain("Set RETRYSAFE_TEAM_KEY");
  });

  const previewUrl = process.env.RETRYSAFE_PREVIEW_URL ?? "";
  const previewKey = process.env.RETRYSAFE_PREVIEW_TEAM_KEY ?? "";
  it.skipIf(process.env.RETRYSAFE_PREVIEW_E2E !== "1" || previewUrl === "" || previewKey === "")(
    "NPM-9: a real upload to the preview site is accepted, and one extra field is refused",
    async () => {
      const label = `e2e${Date.now()}`;
      const ledger = installedLedger(label);
      const env = { RETRYSAFE_TEAM_KEY: previewKey };
      const sent = installedRetrysafe(
        ["history", "upload", "--ledger", ledger, "--site", previewUrl],
        env,
      );
      expect(sent.status, sent.stderr).toBe(0);
      expect(sent.stdout).toContain("sent 3 records");
      expect(sent.stdout).toContain("New: 3.");
      expect(`${sent.stdout}${sent.stderr}`).not.toContain(previewKey);
      // The same operations again are not counted twice.
      const again = installedRetrysafe(
        ["history", "upload", "--ledger", ledger, "--site", previewUrl],
        env,
      );
      expect(again.status, again.stderr).toBe(0);
      expect(again.stdout).toContain("New: 0.");
      // One raw upload, with one extra field on one record, is refused as a whole.
      const dry = installedRetrysafe(["history", "upload", "--dry-run", "--ledger", ledger], {});
      const records = dry.stdout
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(records).toHaveLength(3);
      const fresh = records.map((r, i) => ({ ...r, opHash: `${i}`.repeat(64).slice(0, 64) }));
      const refused = await fetch(new URL("/v1/history", previewUrl), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${previewKey}` },
        body: JSON.stringify({
          receipts: [{ ...fresh[0], arguments: { amount: 1234 } }, ...fresh.slice(1)],
        }),
      });
      expect(refused.status).toBe(400);
      // And the same body without the extra field would have been accepted: the field is the reason.
      const accepted = await fetch(new URL("/v1/history", previewUrl), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${previewKey}` },
        body: JSON.stringify({ receipts: fresh }),
      });
      expect(accepted.status).toBe(200);
    },
    120_000,
  );
});

/** `@retrysafe/server-stripe` is packed as `retrysafe-server-stripe`; `@retrysafe/cli` as `retrysafe-cli`. */
function tarballName(name: string): string {
  return name.replace(/^@/, "").replace("/", "-");
}
