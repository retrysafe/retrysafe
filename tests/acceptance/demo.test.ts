/**
 * The 60-second duplicate-charge demo, run in fast mode against the real runtime,
 * the real hardened Stripe server (as a child process) and a fake Stripe.
 *
 *   DEMO-1  Unprotected, a lost reply and a retry charge the customer more than once.
 *   DEMO-2  With the RetrySafe runtime in front of the same server, exactly one charge.
 *   DEMO-3  With the hardened Stripe server, exactly one charge, and the agent gets the first
 *           result back.
 *   DEMO-4  The printed tally says so in plain words, and the demo reports success.
 *   DEMO-5  `--record` output is a valid asciicast v2 file, and fast mode does not change it.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DemoCommands, type DemoResult, runDemo } from "../../packages/demo/src/index.ts";
import { nodeArgsFor } from "../../packages/sdk/test/support/child.ts";

const PLAIN = fileURLToPath(new URL("../../packages/demo/src/plain-server.ts", import.meta.url));
const STRIPE_BIN = fileURLToPath(
  new URL("../../packages/servers/stripe/src/bin.ts", import.meta.url),
);

// Run every server from source, so the test needs no build.
const commands: DemoCommands = {
  plainServer: {
    command: process.execPath,
    args: ["--experimental-strip-types", "--no-warnings", PLAIN],
  },
  hardenedServer: { command: process.execPath, args: nodeArgsFor(STRIPE_BIN) },
};

const folder = mkdtempSync(join(tmpdir(), "retrysafe-demo-test-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("the duplicate-charge demo", () => {
  const output: string[] = [];
  const castPath = join(folder, "demo.cast");
  let result: DemoResult;
  const started = Date.now();
  beforeAll(async () => {
    result = await runDemo({
      fast: true,
      write: (text) => output.push(text),
      recordPath: castPath,
      commands,
    });
  }, 120_000);

  it("DEMO-1: the plain server charges the customer more than once", () => {
    expect(result.plain.charges).toBeGreaterThan(1);
    expect(result.unprotected).toBe(result.plain.charges);
  });

  it("DEMO-2: the same server behind the RetrySafe runtime charges exactly once", () => {
    expect(result.runtime.charges).toBe(1);
  });

  it("DEMO-3: the hardened Stripe server charges exactly once and returns the first result", () => {
    expect(result.hardened.charges).toBe(1);
    expect(output.join("").replace(/\s+/g, " ")).toContain(
      "The payment intent was already created (id pi_000001)",
    );
  });

  it("DEMO-4: the tally is printed in plain words and the demo reports success", () => {
    expect(result.protected).toEqual([1, 1]);
    expect(result.ok).toBe(true);
    const text = output.join("");
    expect(text).toContain("Unprotected: 2 charges. Protected: 1 charge.");
    expect(text.includes(String.fromCharCode(27))).toBe(false); // No colour unless asked for.
  });

  it("DEMO-5: --record writes asciicast v2, and fast mode finishes quickly", () => {
    // The recording's own clock is about a minute even though nothing was waited for.
    expect(result.seconds).toBeGreaterThan(50);
    expect(result.seconds).toBeLessThan(80);
    expect(Date.now() - started).toBeLessThan(60_000);

    const lines = readFileSync(castPath, "utf8").trimEnd().split("\n");
    const header = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
    expect(header.version).toBe(2);
    expect(typeof header.width).toBe("number");
    expect(typeof header.height).toBe("number");
    let last = 0;
    for (const line of lines.slice(1)) {
      const event = JSON.parse(line) as [number, string, string];
      expect(event[1]).toBe("o");
      expect(event[0]).toBeGreaterThanOrEqual(last);
      last = event[0];
    }
    expect(lines.slice(1).join("")).toContain("Unprotected: 2 charges. Protected: 1 charge.");
  });
});
