// Node module hooks for running the TypeScript sources in a child process, with no build step.
// - "./x.js" falls back to "./x.ts" (the sources import siblings with a .js ending).
// - "@retrysafe/<name>" resolves to that workspace package's source, not its built output.
const PACKAGES = new URL("../../../", import.meta.url);
const SOURCES = {
  "@retrysafe/core": "core/src/index.ts",
  "@retrysafe/profiles": "profiles/src/index.ts",
  "@retrysafe/sdk": "sdk/src/index.ts",
  "@retrysafe/proxy": "proxy/src/index.ts",
  "@retrysafe/tester": "tester/src/index.ts",
  retrysafe: "cli/src/index.ts",
};

export async function resolve(specifier, context, nextResolve) {
  const source = SOURCES[specifier];
  if (source !== undefined) {
    return { url: new URL(source, PACKAGES).href, shortCircuit: true };
  }
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (specifier.startsWith(".") && specifier.endsWith(".js")) {
      return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
    }
    throw error;
  }
}
