import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fakeServerCommand,
  type HarnessOptions,
  type HarnessResult,
  type ProviderBinding,
  runHarness,
  type ServerCommand,
  type StdioServerConfig,
  stateFileProviderAdapter,
} from "../src/index.ts";

/** A fake server that passes keys (as arguments and in _meta) to a provider that honours them. */
export const HONOURING: StdioServerConfig = {
  requireMeta: true,
  honorArgumentKey: true,
  honorMetaKey: true,
  defaultOperation: { idempotency: "keyed" },
};

/** A fake server that never passes a key on, so every retry is a new effect. */
export const IGNORING: StdioServerConfig = {
  requireMeta: true,
  honorArgumentKey: false,
  honorMetaKey: false,
  defaultOperation: { idempotency: "keyed" },
};

/** Honours the tool's own key argument but not the protocol-level _meta key. */
export const ARGUMENT_ONLY: StdioServerConfig = { ...HONOURING, honorMetaKey: false };

const IDEMPOTENT_HINT = { create_charge: { annotations: { idempotentHint: true } } } as const;

/** Honours keys, and claims create_charge is idempotent. */
export const HONOURING_CLAIMING_IDEMPOTENT: StdioServerConfig = {
  ...HONOURING,
  tools: IDEMPOTENT_HINT,
};

/** Ignores keys, and claims create_charge is idempotent: the claim is false. */
export const IGNORING_CLAIMING_IDEMPOTENT: StdioServerConfig = {
  ...IGNORING,
  tools: IDEMPOTENT_HINT,
};

export interface TestTarget {
  readonly dir: string;
  readonly server: ServerCommand;
  readonly provider: ProviderBinding;
  cleanup(): void;
}

/** A fake server with this configuration and a fresh fake provider. */
export async function makeTarget(config: StdioServerConfig): Promise<TestTarget> {
  const dir = mkdtempSync(join(tmpdir(), "retrysafe-tester-"));
  const configPath = join(dir, "fake.json");
  writeFileSync(configPath, JSON.stringify(config));
  const { command, args } = fakeServerCommand(configPath);
  const provider = await stateFileProviderAdapter.bind(join(dir, "provider"));
  return {
    dir,
    server: { command, args, env: provider.env },
    provider,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Run the harness against a fake server with this configuration. */
export async function harnessFor(
  config: StdioServerConfig,
  options: Partial<HarnessOptions> & { readonly allTools?: boolean } = {},
): Promise<HarnessResult> {
  const { allTools, ...harnessOptions } = options;
  const target = await makeTarget(config);
  try {
    return await runHarness({
      server: { command: target.server.command, args: target.server.args },
      provider: target.provider,
      workdir: join(target.dir, "work"),
      ...(allTools === true ? {} : { tool: "create_charge" }),
      ...harnessOptions,
    });
  } finally {
    target.cleanup();
  }
}

/** The result of scenario `id` for the first tool of a run. */
export function resultOf(result: HarnessResult, id: string): string | undefined {
  return result.tools[0]?.scenarios.find((s) => s.id === id)?.result;
}

export function resultsOf(result: HarnessResult): Record<string, string> {
  return Object.fromEntries((result.tools[0]?.scenarios ?? []).map((s) => [s.id, s.result]));
}
