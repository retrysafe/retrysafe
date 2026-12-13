/**
 * The pack step never shows a half-made or half-removed profiles folder (scripts/prepack.mjs).
 *
 * `pnpm pack` copies the Effect Profiles into packages/profiles/profiles and the pack script takes
 * them out again. The hardened servers use that folder whenever it exists, so while the folder was
 * being copied in, or deleted file by file, a test that started a server in the same checkout could
 * read a part of it. This test runs the real prepack script in a stand-in package folder while a
 * second process looks at the folder as fast as it can; every look must find either no folder or
 * all the files.
 *
 * A look is a recursive listing, which takes many steps. A listing that starts just before the
 * folder is moved aside keeps reading that old folder while it is being deleted, and so counts
 * fewer files. On Linux this happened about once in a hundred cycles under load (8 November): the
 * folder at its path was never partial, but the look spanned the swap. So the watcher notes which
 * folder is at the path (its inode and birth time) before and after each look, and judges
 * only the looks where the same folder stayed in place. PREPACK-1b checks that this fair watcher
 * still catches a folder that really is filled or emptied in place.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const prepack = join(repoRoot, "scripts", "prepack.mjs");

let pkg = "";

beforeAll(() => {
  pkg = mkdtempSync(join(tmpdir(), "retrysafe-prepack-atomic-"));
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@retrysafe/profiles" }));
  mkdirSync(join(pkg, "dist"));
  writeFileSync(join(pkg, "dist", "index.js"), "export {};\n");
});

afterAll(() => {
  rmSync(pkg, { recursive: true, force: true });
});

/** Every file under a folder, as relative paths. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1));
}

/**
 * Looks at <pkg>/profiles in a tight loop until <pkg>/stop appears; prints what it saw. A look whose
 * folder changed under it (moved aside, replaced, or gone) is counted apart and not judged.
 */
const WATCHER = `
const { readdirSync, existsSync, statSync } = require("node:fs");
const { join } = require("node:path");
const [pkg, expected] = [process.argv[1], Number(process.argv[2])];
const dir = join(pkg, "profiles");
function which() {
  try {
    const s = statSync(dir, { bigint: true });
    return s.ino + ":" + s.birthtimeNs;
  } catch {
    return null;
  }
}
const seen = { looks: 0, present: 0, partial: [], swapped: 0 };
while (!existsSync(join(pkg, "stop"))) {
  seen.looks++;
  const before = which();
  let count = -1;
  try {
    count = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile()).length;
  } catch {
    continue; // no folder (or it went while being listed): nothing half-made was seen
  }
  if (count === expected) {
    seen.present++;
    continue;
  }
  if (before === null || before !== which()) seen.swapped++;
  else if (seen.partial.length < 5) seen.partial.push(count);
}
console.log(JSON.stringify(seen));
`;

type Seen = { looks: number; present: number; partial: number[]; swapped: number };

/** Starts the watcher on `pkg`; the returned function stops it and gives what it saw. */
function watch(pkg: string, expected: number): () => Promise<Seen> {
  const watcher = spawn(process.execPath, ["-e", WATCHER, pkg, String(expected)], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  let out = "";
  watcher.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString();
  });
  const finished = new Promise<void>((resolve) => watcher.on("close", () => resolve()));
  return async () => {
    writeFileSync(join(pkg, "stop"), "");
    await finished;
    rmSync(join(pkg, "stop"), { force: true });
    return JSON.parse(out) as Seen;
  };
}

describe("the pack step keeps the profiles folder whole", () => {
  it("PREPACK-1: while prepack and prepack --clean run over and over, a watcher sees no folder or every file, never part of it", async () => {
    const expected = filesUnder(join(repoRoot, "profiles")).length;
    expect(expected).toBeGreaterThan(5);

    const stop = watch(pkg, expected);

    for (let i = 0; i < 40; i++) {
      const made = spawnSync(process.execPath, [prepack], { cwd: pkg, encoding: "utf8" });
      expect(made.status, made.stderr).toBe(0);
      expect(filesUnder(join(pkg, "profiles"))).toHaveLength(expected);
      const cleaned = spawnSync(process.execPath, [prepack, "--clean"], {
        cwd: pkg,
        encoding: "utf8",
      });
      expect(cleaned.status, cleaned.stderr).toBe(0);
    }
    const seen = await stop();
    expect(seen.looks).toBeGreaterThan(100);
    expect(seen.partial, `file counts seen in a half-made or half-removed folder`).toEqual([]);
    // Nothing is left behind: no folder, and none of the staging or moved-aside folders.
    expect(readdirSync(pkg).filter((n) => n.includes("profiles"))).toEqual([]);
  }, 120_000);

  it("PREPACK-1b: the same watcher catches a folder that is filled and emptied in place", async () => {
    const expected = filesUnder(join(repoRoot, "profiles")).length;
    const stop = watch(pkg, expected);
    // A writer with no staging folder: it copies into the final place and deletes from it.
    const inPlace = `
const { cpSync, rmSync } = require("node:fs");
const [from, to] = [process.argv[1], process.argv[2]];
for (let i = 0; i < 400; i++) {
  cpSync(from, to, { recursive: true });
  rmSync(to, { recursive: true, force: true });
}
`;
    const ran = spawnSync(
      process.execPath,
      ["-e", inPlace, join(repoRoot, "profiles"), join(pkg, "profiles")],
      { encoding: "utf8" },
    );
    expect(ran.status, ran.stderr).toBe(0);
    const seen = await stop();
    expect(seen.partial.length, "a half-made folder seen in place").toBeGreaterThan(0);
  }, 120_000);
});
