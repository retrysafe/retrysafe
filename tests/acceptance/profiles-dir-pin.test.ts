/**
 * PACK-RACE-1. On 28 October an acceptance test failed with ENOENT on
 * packages/profiles/profiles/stripe/refunds.create.yaml: the pack test was copying the profiles
 * into that folder (scripts/prepack.mjs) while a hardened server started by another test read it.
 * Since 1 November every test, and every server a test starts with the test's environment, reads
 * the repository's own profiles folder (RETRYSAFE_PROFILES_DIR in vitest.config.ts), and the copy
 * moves in and out with one rename (PREPACK-1). This pins the first half: if the variable is ever
 * dropped from the acceptance project, this fails before the race can come back.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findProfilesDir } from "../../packages/sdk/src/server/hardened.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("PACK-RACE", () => {
  it("PACK-RACE-1 a hardened server started by a test reads the repository's profiles, never the folder the pack test makes", () => {
    const dir = findProfilesDir();
    expect(dir).toBe(join(repoRoot, "profiles"));
    expect(dir).not.toBe(join(repoRoot, "packages", "profiles", "profiles"));
    expect(existsSync(join(dir, "stripe", "refunds.create.yaml"))).toBe(true);
  });
});
