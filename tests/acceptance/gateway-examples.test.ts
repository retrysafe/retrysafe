/**
 * The gateway examples (examples/gateways), run for real against the local Docker (OrbStack).
 * Each one puts an agent, a gateway and the RetrySafe runtime in front of a fake email server that
 * loses the reply to its first send on purpose, and asks the fake provider how many emails it
 * really sent. They start containers (Docker MCP Gateway: 2, Obot: 2, Microsoft MCP gateway: a
 * whole throwaway Kubernetes cluster) and pull large images the first time, so this is skipped
 * unless RETRYSAFE_GATEWAYS is set. It needs `pnpm install && pnpm build` first, and the network.
 *
 *   RETRYSAFE_GATEWAYS=1 npx vitest run --project acceptance tests/acceptance/gateway-examples.test.ts
 *   RETRYSAFE_GATEWAYS=docker,obot ...     only some of them (docker, obot, microsoft)
 *
 *   GW-DOCKER     Docker MCP Gateway, both modes
 *   GW-OBOT       Obot, both modes
 *   GW-MICROSOFT  Microsoft MCP gateway, both modes
 *
 * "recover": RetrySafe is told how the server takes its key, sends the lost request again with
 * the same key, and the agent gets the first result. "block": RetrySafe is given no profile, so it
 * stops the action and says it may or may not have happened. In both, exactly one email is sent,
 * and the agent's second ask sends nothing.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const setting = process.env.RETRYSAFE_GATEWAYS ?? "";
const chosen = (name: string): boolean =>
  setting === "1" || setting.split(",").some((part) => part.trim() === name);

const root = (path: string): string => fileURLToPath(new URL(`../../${path}`, import.meta.url));

interface Answer {
  readonly isError: boolean;
  readonly text: string;
}

interface Run {
  readonly status: number | null;
  readonly output: string;
  readonly effects: number | null;
  readonly serverCalls: number | null;
  readonly first: Answer | null;
  readonly second: Answer | null;
}

function run(example: string, mode: "recover" | "block"): Run {
  const result = spawnSync("sh", [root(`examples/gateways/${example}/run.sh`)], {
    cwd: root("."),
    encoding: "utf8",
    env: { ...process.env, RS_MODE: mode },
    maxBuffer: 16 * 1024 * 1024,
    timeout: 14 * 60_000,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  const number = (label: string): number | null => {
    const match = output.match(new RegExp(`^${label} (\\d+)$`, "m"));
    return match === null ? null : Number(match[1]);
  };
  const line = output.split("\n").find((l) => l.startsWith("RESULT "));
  const parsed =
    line === undefined
      ? null
      : (JSON.parse(line.slice("RESULT ".length)) as { first: Answer; second: Answer });
  return {
    status: result.status,
    output,
    effects: number("EFFECTS"),
    serverCalls: number("SERVER_CALLS"),
    first: parsed?.first ?? null,
    second: parsed?.second ?? null,
  };
}

function leftovers(): string[] {
  const names = [
    "ps -a --format {{.Names}}",
    "network ls --format {{.Name}}",
    "volume ls -q",
  ].flatMap((args) =>
    spawnSync("docker", args.split(" "), { encoding: "utf8" }).stdout.split("\n"),
  );
  return names.filter((name) => name.startsWith("rs-gw-"));
}

const EXAMPLES = [
  ["GW-DOCKER", "docker"],
  ["GW-OBOT", "obot"],
  ["GW-MICROSOFT", "microsoft"],
] as const;

for (const [id, example] of EXAMPLES) {
  describe.skipIf(!chosen(example))(`${id}: ${example} gateway example`, () => {
    it(
      `${id}-A a lost reply is recovered: one email, and the agent gets the first result`,
      () => {
        const r = run(example, "recover");
        expect(r.status, r.output).toBe(0);
        expect(r.effects).toBe(1);
        // The original request and RetrySafe's own re-send with the same key reached the server;
        // the agent's second ask was answered from RetrySafe's record and sent nothing.
        expect(r.serverCalls).toBe(2);
        expect(r.first?.isError).toBe(false);
        expect(r.first?.text).toContain("send_email_000001");
        expect(r.second?.text).toContain("RetrySafe did not run it again");
        expect(leftovers()).toEqual([]);
      },
      14 * 60_000,
    );

    it(
      `${id}-B without a profile the lost reply is stopped, not repeated: one email`,
      () => {
        const r = run(example, "block");
        expect(r.status, r.output).toBe(0);
        expect(r.effects).toBe(1);
        // Only the original request reached the server. Nothing was sent again.
        expect(r.serverCalls).toBe(1);
        expect(r.first?.isError).toBe(true);
        expect(r.first?.text).toContain("may or may not have happened");
        expect(r.second?.isError).toBe(true);
        expect(r.second?.text).toContain("Nothing was sent");
        expect(leftovers()).toEqual([]);
      },
      14 * 60_000,
    );
  });
}
