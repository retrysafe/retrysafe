import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The folder of Effect Profiles shipped inside this package (`<package>/profiles`), or undefined
 * when there is none. The published package has it. A repository checkout does not: there the
 * profiles live in the repository's own `profiles` folder, one level above `packages`.
 */
export function bundledProfilesDir(): string | undefined {
  const candidate = join(dirname(fileURLToPath(import.meta.url)), "..", "profiles");
  return existsSync(join(candidate, "stripe")) ? candidate : undefined;
}
