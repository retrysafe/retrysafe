#!/usr/bin/env node
// Runs as a package's `prepack`, from the package folder.
//
// Before packing it copies in what the npm tarball needs but the package folder does not keep:
// the repository's LICENSE and NOTICE and, for @retrysafe/profiles, the Effect Profile YAML from
// the repository's profiles/ folder (the hardened servers read them at run time). The copies are
// gitignored. `--clean` removes them again; scripts/pack-install.mjs does that after each pack
// (there is no `postpack` hook because pnpm 11 reads the file list after it runs).
//
// It also refuses to pack a package that has not been built, so an empty dist/ never ships.
//
// The profiles folder is never seen half-made or half-removed. Anything else that runs in the same
// checkout meanwhile (the hardened servers look for packages/profiles/profiles and use it when it is
// there) sees either no folder or the whole one: it is built next to its final place and moved in
// with one rename, and it is moved out of the way with one rename before it is deleted.
import { cpSync, existsSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageDir = process.cwd();
const clean = process.argv.includes("--clean");
const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
const copiesProfiles = manifest.name === "@retrysafe/profiles";
const profilesDir = join(packageDir, "profiles");
// A name no other process uses, so two runs in one folder never share a staging folder.
const unique = `${process.pid}-${Date.now().toString(36)}`;

/** Moves the profiles folder aside in one step (it is then gone for everyone) and deletes it. */
function removeProfilesFolder() {
  const aside = join(packageDir, `.profiles-old-${unique}`);
  try {
    renameSync(profilesDir, aside);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  rmSync(aside, { recursive: true, force: true });
}

if (clean) {
  rmSync(join(packageDir, "LICENSE"), { force: true });
  rmSync(join(packageDir, "NOTICE"), { force: true });
  if (copiesProfiles) removeProfilesFolder();
  process.exit(0);
}

const dist = join(packageDir, "dist");
if (!existsSync(dist) || readdirSync(dist).length === 0) {
  console.error(`prepack: ${manifest.name} has no dist/. Run \`pnpm build\` first.`);
  process.exit(1);
}
cpSync(join(repoRoot, "LICENSE"), join(packageDir, "LICENSE"));
cpSync(join(repoRoot, "NOTICE"), join(packageDir, "NOTICE"));
if (copiesProfiles) {
  // Copy into a folder of its own first, then move the finished copy into place.
  const staging = join(packageDir, `.profiles-new-${unique}`);
  try {
    cpSync(join(repoRoot, "profiles"), staging, { recursive: true });
    removeProfilesFolder();
    renameSync(staging, profilesDir);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
