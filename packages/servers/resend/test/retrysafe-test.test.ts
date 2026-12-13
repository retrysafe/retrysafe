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
  const errText: string[] = [];
  out.on("data", (d: Buffer) => outText.push(String(d)));
  err.on("data", (d: Buffer) => errText.push(String(d)));
  const code = await main(argv, { stdin: new PassThrough(), stdout: out, stderr: err, cwd });
  return { code, out: outText.join(""), err: errText.join("") };
}

describe("retrysafe test against the hardened Resend server (fake Resend API)", () => {
  it("send-email is SAFE: every lost-response scenario ends with one email", async () => {
    const folder = tempDir("retrysafe-resend-cli-");
    const result = await capture(
      [
        "test",
        "--tool",
        "send-email",
        "--args",
        JSON.stringify({
          from: "Shop <orders@example.com>",
          to: "buyer@example.com",
          subject: "Your order",
          text: "Thanks.",
        }),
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
  }, 240_000);
});

describe("retrysafe test --http-fake against the hardened Resend server (the CI dogfood run)", () => {
  it("send-email is SAFE with the server started from a scrubbed environment and no real network", async () => {
    const folder = tempDir("retrysafe-resend-httpfake-");
    const result = await capture(
      [
        "test",
        "--tool",
        "send-email",
        "--args",
        JSON.stringify({
          from: "Shop <orders@example.com>",
          to: "buyer@example.com",
          subject: "Your order",
          text: "Thanks.",
        }),
        "--http-fake",
        "resend",
        "--env",
        "RESEND_API_KEY=re_0000000000000000",
        "--env",
        "RESEND_BASE_URL={fake-url}",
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
