import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = (path: string): string => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const json = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(root(path), "utf8")) as Record<string, unknown>;
const text = (path: string): string => readFileSync(root(path), "utf8");

const APPROVED_DESCRIPTION =
  "Records each MCP tool action before it goes out and never simply repeats one after a lost reply.";

describe("the MCP Registry entry (server.json)", () => {
  const server = json("server.json") as {
    name: string;
    description: string;
    version: string;
    repository: { url: string; source: string };
    packages: Array<{
      registryType: string;
      identifier: string;
      version: string;
      transport: { type: string };
      packageArguments: Array<{ type: string; value?: string; valueHint?: string }>;
    }>;
  };
  const cli = json("packages/cli/package.json") as {
    name: string;
    version: string;
    mcpName: string;
  };

  it("names the same server as the CLI's mcpName", () => {
    expect(server.name).toBe("io.github.retrysafe/retrysafe");
    expect(server.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    expect(cli.mcpName).toBe(server.name);
  });

  it("is the CLI's version, and the one npm package is the CLI at that version", () => {
    expect(server.version).toBe(cli.version);
    expect(server.packages).toHaveLength(1);
    const [pkg] = server.packages;
    expect(pkg?.registryType).toBe("npm");
    expect(pkg?.identifier).toBe("@retrysafe/cli");
    expect(pkg?.identifier).toBe(cli.name);
    expect(pkg?.version).toBe(cli.version);
    expect(pkg?.transport.type).toBe("stdio");
  });

  it("carries the approved description, within the registry's 100-character limit", () => {
    expect(server.description).toBe(APPROVED_DESCRIPTION);
    expect(server.description.length).toBeLessThanOrEqual(100);
  });

  it("wraps a server the way the CLI does: run -- <command>", () => {
    const words = server.packages[0]?.packageArguments.map((a) => a.value ?? `<${a.valueHint}>`);
    expect(words).toEqual(["run", "--", "<server_command>"]);
  });

  it("points at the public repository", () => {
    expect(server.repository).toEqual({
      url: "https://github.com/retrysafe/retrysafe",
      source: "github",
    });
  });
});

describe("the registry workflow", () => {
  const workflow = text(".github/workflows/mcp-registry.yml");
  it("publishes to the registry and never to npm", () => {
    expect(workflow).toContain("mcp-publisher login github-oidc");
    expect(workflow).toContain("mcp-publisher publish");
    expect(workflow).toContain("MCP_PUBLISHER_VERSION: v1.8.1");
    expect(workflow).not.toMatch(/npm publish|npm stage|NPM_TOKEN/);
  });
});

describe("Glama's files", () => {
  it("glama.json names the maintainer", () => {
    expect(json("glama.json")).toEqual({
      $schema: "https://glama.ai/mcp/schemas/server.json",
      maintainers: ["retrysafe"],
    });
  });
});
