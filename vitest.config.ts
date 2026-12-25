import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Workspace packages resolve to source, so tests never need a prior build.
// Keep in step with `paths` in tsconfig.base.json.
const alias = {
  "@retrysafe/core": fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url)),
  "@retrysafe/profiles": fileURLToPath(
    new URL("./packages/profiles/src/index.ts", import.meta.url),
  ),
  "@retrysafe/proxy": fileURLToPath(new URL("./packages/proxy/src/index.ts", import.meta.url)),
  "@retrysafe/sdk": fileURLToPath(new URL("./packages/sdk/src/index.ts", import.meta.url)),
  "@retrysafe/cli": fileURLToPath(new URL("./packages/cli/src/index.ts", import.meta.url)),
  "@retrysafe/tester": fileURLToPath(new URL("./packages/tester/src/index.ts", import.meta.url)),
};

// Tests (and the servers they start) read the Effect Profiles from the repository's own folder, never
// from packages/profiles/profiles. That one exists only while a package is being packed (scripts/
// prepack.mjs), so a test that picked it up would depend on when the pack test runs. The pack test
// takes this variable out again, so what it installs is checked against the packed copy.
const env = { RETRYSAFE_PROFILES_DIR: fileURLToPath(new URL("./profiles", import.meta.url)) };

// A test or hook that waits for ever fails, and the report names its file. A loop that never yields
// cannot be stopped from here: the job's timeout-minutes in the workflow ends that one.
const limits = { testTimeout: 60_000, hookTimeout: 60_000 };

export default defineConfig({
  test: {
    teardownTimeout: 30_000,
    projects: [
      {
        resolve: { alias },
        test: {
          name: "unit",
          env,
          ...limits,
          include: ["packages/**/test/**/*.test.ts", "apps/**/test/**/*.test.ts"],
          exclude: ["**/node_modules/**", "**/dist/**"],
        },
      },
      {
        resolve: { alias },
        test: {
          // Spec section 11.1 acceptance tests live here, one named test each.
          name: "acceptance",
          env,
          ...limits,
          include: ["tests/acceptance/**/*.test.ts"],
          exclude: ["**/node_modules/**", "**/dist/**"],
        },
      },
      {
        resolve: { alias },
        test: {
          // Every form a person submits, in a real headless Chromium (Playwright), against the site
          // in memory. Run with `pnpm test:browser` (CI does). BROWSER_TARGET=preview runs the same
          // flow against the deployed preview instead, by hand, before a deploy.
          name: "browser",
          include: ["apps/site/test/browser/**/*.browser.ts"],
          exclude: ["**/node_modules/**", "**/dist/**"],
          testTimeout: 120_000,
          hookTimeout: 120_000,
          fileParallelism: false,
        },
      },
      {
        resolve: { alias },
        test: {
          // Real Stripe test-mode and Resend calls. Never part of `pnpm test` or CI:
          // run with `pnpm test:sandbox`, which sets RETRYSAFE_SANDBOX=1. Each file also skips itself
          // unless that variable is set.
          name: "sandbox",
          include: ["tests/sandbox/**/*.test.ts"],
          exclude: ["**/node_modules/**", "**/dist/**"],
          testTimeout: 240_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
