/**
 * `retrysafe profile validate <path...>`: the command line wraps the profiles
 * package's validator. The repository's own profiles pass; a broken one fails with its path and
 * the field at fault; a missing path or no path at all is refused.
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { main } from "../src/index.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const RESEND = join(REPO, "profiles", "resend", "emails.send.yaml");

async function run(argv: string[], cwd: string) {
  const out = new PassThrough();
  const err = new PassThrough();
  const outText: string[] = [];
  const errText: string[] = [];
  out.on("data", (d: Buffer) => outText.push(String(d)));
  err.on("data", (d: Buffer) => errText.push(String(d)));
  const code = await main(argv, { stdin: new PassThrough(), stdout: out, stderr: err, cwd });
  return { code, out: outText.join(""), err: errText.join("") };
}

function folder(): string {
  return mkdtempSync(join(tmpdir(), "retrysafe-pv-"));
}

describe("retrysafe profile validate", () => {
  it("PV-1 validates the repository's profiles folder, one line per file, exit 0", async () => {
    const result = await run(["profile", "validate", "profiles"], REPO);
    expect(result.code).toBe(0);
    expect(result.out).toContain("ok    profiles/resend/emails.send.yaml");
    expect(result.out).toContain("ok    profiles/stripe/refunds.create.yaml");
    expect(result.out).toMatch(/\d+ profile\(s\) valid\./);
    expect(result.err).toBe("");
  });

  it("PV-2 takes several paths, relative to where it runs", async () => {
    const result = await run(
      [
        "profile",
        "validate",
        "profiles/resend/emails.send.yaml",
        "profiles/stripe/payment_intents.create.yaml",
      ],
      REPO,
    );
    expect(result.code).toBe(0);
    expect(result.out).toContain("ok    profiles/resend/emails.send.yaml");
    expect(result.out).toContain("ok    profiles/stripe/payment_intents.create.yaml");
    expect(result.out).toContain("2 profile(s) valid.");
  });

  it("PV-3 an invalid profile fails with exit 1, naming the file and the field", async () => {
    const dir = folder();
    mkdirSync(join(dir, "resend"));
    const bad = readFileSync(RESEND, "utf8").replace("trust_level: VERIFIED", "trust_level: SURE");
    writeFileSync(join(dir, "resend", "emails.send.yaml"), bad);
    const result = await run(["profile", "validate", dir], dir);
    expect(result.code).toBe(1);
    expect(result.out).toContain("FAIL  resend/emails.send.yaml");
    expect(result.out).toContain("$.trust_level");
    expect(result.out).toContain("1 of 1 profile(s) invalid.");
  });

  it("PV-4 VERIFIED without a fault-tested run is refused", async () => {
    const dir = folder();
    mkdirSync(join(dir, "resend"));
    const bad = readFileSync(RESEND, "utf8")
      .replace("fault_tested: true", "fault_tested: false")
      .replace(/fault_test_run: .*/, "fault_test_run: null");
    writeFileSync(join(dir, "resend", "emails.send.yaml"), bad);
    const result = await run(["profile", "validate", dir], dir);
    expect(result.code).toBe(1);
    expect(result.out).toContain("VERIFIED requires evidence.fault_tested true");
  });

  it("PV-5 a missing path, an empty folder, and no path at all are refused", async () => {
    const dir = folder();
    const missing = await run(["profile", "validate", "no-such-folder"], dir);
    expect(missing.code).toBe(1);
    expect(missing.out).toContain("cannot read path");
    const empty = await run(["profile", "validate", dir], dir);
    expect(empty.code).toBe(1);
    expect(empty.out).toContain("No profile files found.");
    const none = await run(["profile", "validate"], dir);
    expect(none.code).toBe(2);
    expect(none.err).toContain("profile validate needs at least one profile file or folder");
    const other = await run(["profile", "lint"], dir);
    expect(other.code).toBe(2);
    expect(other.err).toContain("retrysafe profile validate <path...>");
  });

  it("PV-6 a valid copy outside the repository passes", async () => {
    const dir = folder();
    mkdirSync(join(dir, "resend"));
    copyFileSync(RESEND, join(dir, "resend", "emails.send.yaml"));
    const result = await run(["profile", "validate", join(dir, "resend", "emails.send.yaml")], "/");
    expect(result.code).toBe(0);
  });
});
