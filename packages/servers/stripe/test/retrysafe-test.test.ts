import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { main } from "@retrysafe/cli";
import type { Report } from "@retrysafe/tester";
import { describe, expect, it } from "vitest";
import { nodeArgsFor, tempDir } from "../../../sdk/test/support/child.js";

const BIN = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
const LAUNCHER = fileURLToPath(new URL("./launcher.ts", import.meta.url));

async function capture(argv: string[], cwd: string) {
  const out = new PassThrough();
  const err = new PassThrough();
  const outText: string[] = [];
  out.on("data", (d: Buffer) => outText.push(String(d)));
  const code = await main(argv, { stdin: new PassThrough(), stdout: out, stderr: err, cwd });
  return { code, out: outText.join("") };
}

describe("retrysafe test against the hardened Stripe server (fake Stripe API)", () => {
  it.each([
    ["create-refund", { charge: "ch_test_1", amount: 500 }],
    ["create-payment-intent", { amount: 2000, currency: "usd" }],
  ])(
    "%s is SAFE: every lost-response scenario ends with one action",
    async (tool, args) => {
      const folder = tempDir("retrysafe-stripe-cli-");
      const result = await capture(
        [
          "test",
          "--tool",
          tool,
          "--args",
          JSON.stringify(args),
          "--",
          process.execPath,
          ...nodeArgsFor(LAUNCHER),
          join(folder, "ledger.db"),
        ],
        folder,
      );
      const report = JSON.parse(
        readFileSync(join(folder, "retrysafe-report", "report.json"), "utf8"),
      ) as Report;
      const scenarios = Object.fromEntries(
        (report.tools[0]?.scenarios ?? []).map((s) => [s.id, s.result]),
      );
      expect(scenarios).toMatchObject({
        A: "PASS",
        B: "PASS",
        C: "PASS",
        D: "PASS",
        E: "PASS",
        F: "PASS",
        G: "PASS",
        I: "PASS",
      });
      expect(result.out).toContain("RESULT: SAFE");
      expect(report.verdict).toBe("SAFE");
      expect(result.code).toBe(0);
    },
    240_000,
  );
});

describe("retrysafe test --http-fake against the hardened Stripe server (the CI dogfood run)", () => {
  it("create-refund is SAFE with the server started from a scrubbed environment and no real network", async () => {
    const folder = tempDir("retrysafe-stripe-httpfake-");
    const result = await capture(
      [
        "test",
        "--tool",
        "create-refund",
        "--args",
        JSON.stringify({ charge: "ch_test_1", amount: 500 }),
        "--http-fake",
        "stripe",
        "--env",
        "STRIPE_SECRET_KEY=sk_test_0000000000000000",
        "--env",
        "STRIPE_BASE_URL={fake-url}",
        "--env",
        `RETRYSAFE_LEDGER=${join(folder, "ledger.db")}`,
        "--env",
        "RETRYSAFE_HTTP_TIMEOUT_MS=3000",
        "--",
        process.execPath,
        ...nodeArgsFor(BIN),
      ],
      folder,
    );
    const report = JSON.parse(
      readFileSync(join(folder, "retrysafe-report", "report.json"), "utf8"),
    ) as Report;
    expect(report.verdict, result.out).toBe("SAFE");
    expect(report.tools[0]?.observation.ok).toBe(true);
    expect(result.code).toBe(0);
  }, 240_000);
});
