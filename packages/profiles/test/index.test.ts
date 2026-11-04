import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { classify } from "@retrysafe/core";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  formatReport,
  isIsoDate,
  listProfileFiles,
  loadProfile,
  loadProfileDir,
  PACKAGE_NAME,
  type Profile,
  ProfileError,
  parseDuration,
  parseProfile,
  toProfileFacts,
  validateCommand,
  validateProfile,
} from "../src/index.js";

const PROFILES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "profiles");
const EXPECTED_FILES = [
  "acp/checkout_complete.yaml",
  "aws-ec2/run_instances.yaml",
  "resend/emails.send.yaml",
  "shopify/refundCreate.yaml",
  "stripe/payment_intents.create.yaml",
  "stripe/refunds.create.yaml",
  "x402/exact-evm.yaml",
];

function load(file: string): Profile {
  return loadProfile(join(PROFILES_DIR, file));
}

// biome-ignore lint/suspicious/noExplicitAny: test-only loose shape, mutated field by field
type Loose = Record<string, any>;

/** A fresh mutable copy of a known-good profile to break one field at a time. */
function sample(file = "stripe/payment_intents.create.yaml"): Loose {
  return parse(readFileSync(join(PROFILES_DIR, file), "utf8")) as Loose;
}

function paths(obj: unknown): string[] {
  return validateProfile(obj).map((e) => e.path);
}

describe("@retrysafe/profiles", () => {
  it("exports its package name", () => {
    expect(PACKAGE_NAME).toBe("@retrysafe/profiles");
  });
});

describe("profiles/ directory", () => {
  it("contains exactly the seven M2.5 profiles", () => {
    const found = listProfileFiles(PROFILES_DIR).map((p) => p.slice(PROFILES_DIR.length + 1));
    expect(found).toEqual(EXPECTED_FILES);
  });

  it.each(EXPECTED_FILES)("%s validates", (file) => {
    expect(validateProfile(sample(file))).toEqual([]);
    expect(load(file).schema_version).toBe("0.2");
  });

  it("loadProfileDir loads all seven and validateCommand passes", () => {
    expect(loadProfileDir(PROFILES_DIR)).toHaveLength(7);
    const { ok, report } = validateCommand([PROFILES_DIR]);
    expect(ok).toBe(true);
    expect(report.checked).toBe(7);
    expect(formatReport(report)).toContain("7 profile(s) valid.");
  });

  it("only the two sandbox-verified profiles are VERIFIED; the rest are DOCUMENTED, not fault tested", () => {
    // M2.8: refunds.create and emails.send were fault tested against the real APIs (docs/sandbox-runs.md).
    const verified = new Set(["stripe/refunds.create.yaml", "resend/emails.send.yaml"]);
    for (const file of EXPECTED_FILES) {
      const profile = load(file);
      if (verified.has(file)) {
        expect(profile.trust_level, file).toBe("VERIFIED");
        expect(profile.evidence.source, file).toBe("sandbox_run");
        expect(profile.evidence.fault_tested, file).toBe(true);
        expect(profile.evidence.fault_test_run, file).toMatch(
          /^sandbox-\d{4}-\d{2}-\d{2}-[0-9a-f]{10}$/,
        );
        expect(profile.evidence.last_verified, file).toBe("2026-10-15");
      } else {
        expect(profile.trust_level, file).toBe("DOCUMENTED");
        expect(profile.evidence.fault_tested, file).toBe(false);
        expect(profile.evidence.fault_test_run, file).toBeNull();
        expect(profile.evidence.last_verified, file).toBe("2026-10-07");
      }
    }
  });

  it("every null value in a profile file carries a comment saying why", () => {
    for (const file of EXPECTED_FILES) {
      const lines = readFileSync(join(PROFILES_DIR, file), "utf8").split("\n");
      for (const [i, line] of lines.entries()) {
        if (/(:|,)\s*null\b/.test(line.split("#")[0] ?? "")) {
          expect(line, `${file}:${i + 1}`).toContain("#");
        }
      }
    }
  });

  it("pins the provider facts the spec marks as easy to get wrong", () => {
    expect(load("resend/emails.send.yaml").reconciliation.receipt_field).toBe("id");
    expect(load("aws-ec2/run_instances.yaml").idempotency.ttl).toBeNull();
    expect(load("stripe/refunds.create.yaml").reconciliation.lookup_by_key_api).toBe(false);
    expect(load("stripe/payment_intents.create.yaml").reconciliation.lookup_by_key_api).toBe(false);

    const refunds = load("stripe/refunds.create.yaml");
    const strategies = [
      refunds.reconciliation.primary?.strategy,
      ...refunds.reconciliation.secondary.map((s) => s.strategy),
    ];
    expect(strategies).toEqual(["replay_same_key", "list_scan"]);
    expect(strategies).not.toContain("metadata_search");
    expect(JSON.stringify(refunds.reconciliation)).not.toMatch(/metadata/i);
    expect(
      load("stripe/payment_intents.create.yaml").reconciliation.secondary.map((s) => s.strategy),
    ).toContain("metadata_search");
  });

  it("pins the other documented values", () => {
    const stripe = load("stripe/refunds.create.yaml");
    expect(stripe.idempotency).toMatchObject({
      carrier: "http_header",
      field: "Idempotency-Key",
      ttl: "24h",
      mismatch_error: { status: 400, code: "idempotency_error" },
      concurrent_error: { status: 409, code: null },
      replay_marker: { header: "Idempotent-Replayed", value: "true" },
    });
    expect(stripe.reconciliation.primary).toMatchObject({
      strategy: "replay_same_key",
      deadline: "ttl",
    });

    const resend = load("resend/emails.send.yaml");
    expect(resend.idempotency.mismatch_error).toEqual({
      status: 409,
      code: "invalid_idempotent_request",
    });
    expect(resend.idempotency.concurrent_error).toEqual({
      status: 409,
      code: "concurrent_idempotent_requests",
    });
    expect(resend.compensation).toMatchObject({ supported: true, note: "not a reversal" });

    const ec2 = load("aws-ec2/run_instances.yaml");
    expect(ec2.idempotency).toMatchObject({ carrier: "request_param", field: "ClientToken" });
    expect(ec2.idempotency.mismatch_error?.code).toBe("IdempotentParameterMismatch");
    expect(ec2.reconciliation.primary?.strategy).toBe("lookup_by_token");
    expect(ec2.reconciliation.primary?.lag_budget).toBeNull();

    const x402 = load("x402/exact-evm.yaml");
    expect(x402.idempotency).toMatchObject({ supported: false, carrier: "signed_nonce" });
    expect(x402.reconciliation.primary?.strategy).toBe("chain_nonce");
    expect(x402.reconciliation.receipt_field).toBe("transaction");

    const shopify = load("shopify/refundCreate.yaml");
    expect(shopify.idempotency.ttl).toBe("24h");
    expect(shopify.idempotency.mismatch_error?.code).toBe("IDEMPOTENCY_KEY_PARAMETER_MISMATCH");
    expect(shopify.idempotency.concurrent_error?.code).toBe("IDEMPOTENCY_CONCURRENT_REQUEST");
    expect(shopify.reconciliation.lookup_by_key_api).toBe(false);

    const acp = load("acp/checkout_complete.yaml");
    expect(acp.idempotency).toMatchObject({ carrier: "http_header", field: "Idempotency-Key" });
    expect(acp.idempotency.ttl).toBeNull();
  });

  it("keeps the key lifetime and the reconciliation deadline as separate fields", () => {
    const ec2 = load("aws-ec2/run_instances.yaml");
    expect(ec2.idempotency.ttl).toBeNull();
    expect(ec2.reconciliation.primary).toHaveProperty("deadline");
    const stripe = load("stripe/refunds.create.yaml");
    expect(stripe.idempotency.ttl).toBe("24h");
    expect(stripe.reconciliation.primary?.deadline).toBe("ttl");
  });
});

describe("validateProfile: schema", () => {
  it("accepts a good profile", () => {
    expect(validateProfile(sample())).toEqual([]);
  });

  it("rejects non-objects", () => {
    expect(validateProfile(null)).not.toEqual([]);
    expect(validateProfile("x")).not.toEqual([]);
    expect(validateProfile([])).not.toEqual([]);
  });

  it("reports a missing required field with its JSON path", () => {
    const p = sample();
    delete p.idempotency.ttl;
    expect(paths(p)).toContain("$.idempotency.ttl");
    const q = sample();
    delete q.evidence;
    expect(paths(q)).toContain("$.evidence");
  });

  it("rejects a wrong schema version, an unknown field, a bad enum and a bad duration", () => {
    const v = sample();
    v.schema_version = "0.1";
    expect(paths(v)).toContain("$.schema_version");

    const extra = sample();
    extra.idempotency.tll = "24h";
    expect(paths(extra)).toContain("$.idempotency.tll");

    const carrier = sample();
    carrier.idempotency.carrier = "cookie";
    expect(paths(carrier)).toContain("$.idempotency.carrier");

    const ttl = sample();
    ttl.idempotency.ttl = "tomorrow";
    expect(paths(ttl)).toContain("$.idempotency.ttl");

    const deadline = sample();
    deadline.reconciliation.primary.deadline = "soon";
    expect(paths(deadline)).toContain("$.reconciliation.primary.deadline");

    const ttlLiteral = sample();
    ttlLiteral.idempotency.ttl = "ttl";
    expect(paths(ttlLiteral)).toContain("$.idempotency.ttl");
  });

  it("uses array indexes in paths", () => {
    const p = sample();
    p.reconciliation.secondary[0].strategy = "guess";
    expect(paths(p)).toContain("$.reconciliation.secondary[0].strategy");
  });
});

describe("validateProfile: semantic rules", () => {
  it("VERIFIED requires fault_tested true and a fault_test_run", () => {
    const p = sample();
    p.trust_level = "VERIFIED";
    expect(paths(p)).toContain("$.trust_level");

    p.evidence.fault_tested = true; // still no run id
    expect(paths(p)).toContain("$.trust_level");

    p.evidence.fault_test_run = "run-2026-10-20-stripe";
    expect(validateProfile(p)).toEqual([]);
  });

  it("fault_tested true requires a fault_test_run", () => {
    const p = sample();
    p.evidence.fault_tested = true;
    expect(paths(p)).toContain("$.evidence.fault_test_run");
  });

  it("a recorded fault_test_run requires fault_tested true", () => {
    const p = sample();
    p.evidence.fault_test_run = "run-1";
    expect(paths(p)).toContain("$.evidence.fault_tested");
  });

  it('carrier "none" requires supported false', () => {
    const p = sample();
    p.idempotency.carrier = "none";
    expect(paths(p)).toContain("$.idempotency.supported");
    p.idempotency.supported = false;
    p.reconciliation.primary = { strategy: "list_scan", deadline: null };
    expect(validateProfile(p)).toEqual([]);
  });

  it("supported true requires a field", () => {
    const p = sample();
    p.idempotency.field = null;
    expect(paths(p)).toContain("$.idempotency.field");
  });

  it("primary replay_same_key requires supported true", () => {
    const p = sample();
    p.idempotency.supported = false;
    expect(paths(p)).toContain("$.reconciliation.primary.strategy");
  });

  it("primary replay_same_key requires a non-null ttl", () => {
    const p = sample();
    p.idempotency.ttl = null;
    const found = validateProfile(p);
    expect(found.map((e) => e.path)).toContain("$.reconciliation.primary.strategy");
    expect(found.map((e) => e.message).join(" ")).toMatch(/ttl/);
  });

  it('deadline "ttl" requires a non-null ttl', () => {
    const p = sample("aws-ec2/run_instances.yaml");
    p.reconciliation.primary.deadline = "ttl";
    expect(paths(p)).toContain("$.reconciliation.primary.deadline");
  });

  it("last_verified must be a real ISO date", () => {
    for (const bad of ["2026-13-01", "2026-02-30", "07/10/2026", "2026-1-7", "yesterday"]) {
      const p = sample();
      p.evidence.last_verified = bad;
      expect(paths(p), bad).toContain("$.evidence.last_verified");
    }
    const ok = sample();
    ok.evidence.last_verified = "2028-02-29";
    expect(validateProfile(ok)).toEqual([]);
    expect(isIsoDate("2026-10-07")).toBe(true);
    expect(isIsoDate(20261007)).toBe(false);
  });
});

describe("loading", () => {
  const withTempDir = (): string => mkdtempSync(join(tmpdir(), "retrysafe-profiles-"));

  it("parseProfile reports YAML syntax errors and duplicate keys", () => {
    expect(parseProfile("a: [").ok).toBe(false);
    expect(parseProfile("schema_version: '0.2'\nschema_version: '0.2'\n").ok).toBe(false);
  });

  it("loadProfile throws ProfileError carrying the path and the errors", () => {
    const dir = withTempDir();
    const file = join(dir, "bad.yaml");
    writeFileSync(file, "schema_version: '0.2'\n");
    try {
      loadProfile(file);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ProfileError);
      expect((error as ProfileError).file).toBe(file);
      expect((error as ProfileError).errors.length).toBeGreaterThan(0);
    }
    expect(() => loadProfile(join(dir, "missing.yaml"))).toThrow(ProfileError);
  });

  it("loadProfileDir and validateCommand flag a misplaced file and a duplicate", () => {
    const dir = withTempDir();
    const good = readFileSync(join(PROFILES_DIR, "stripe/refunds.create.yaml"), "utf8");
    mkdirSync(join(dir, "stripe"));
    writeFileSync(join(dir, "stripe", "refunds.create.yaml"), good);
    writeFileSync(join(dir, "stripe", "copy.yaml"), good);
    expect(() => loadProfileDir(dir)).toThrow(/copy\.yaml/);
    const { ok, report } = validateCommand([dir]);
    expect(ok).toBe(false);
    expect(report.failed).toBe(2); // the misplaced copy, and the file it collides with
    expect(formatReport(report)).toContain("FAIL");
  });

  it("validateCommand fails on a missing path and on an empty directory", () => {
    expect(validateCommand(["/definitely/not/here"]).ok).toBe(false);
    expect(validateCommand([withTempDir()]).ok).toBe(false);
    expect(formatReport(validateCommand([withTempDir()]).report)).toBe("No profile files found.");
  });
});

describe("parseDuration", () => {
  it("converts to milliseconds", () => {
    expect(parseDuration("60s")).toBe(60_000);
    expect(parseDuration("120s")).toBe(120_000);
    expect(parseDuration("24h")).toBe(86_400_000);
    expect(parseDuration("5m")).toBe(300_000);
    expect(parseDuration("7d")).toBe(604_800_000);
    expect(parseDuration("250ms")).toBe(250);
  });

  it("returns null for null, undefined, the ttl literal and anything malformed", () => {
    for (const bad of [
      null,
      undefined,
      "ttl",
      "",
      "0s",
      "-5s",
      "1.5h",
      "24",
      "h",
      "24 h",
      "24H",
      "1y",
    ]) {
      expect(parseDuration(bad), String(bad)).toBeNull();
    }
    expect(parseDuration("99999999999999999999d")).toBeNull();
  });
});

describe("toProfileFacts", () => {
  it("maps the fields core reads", () => {
    const facts = toProfileFacts(load("stripe/refunds.create.yaml"));
    expect(facts).toEqual({
      trustLevel: "VERIFIED",
      effectClass: "irreversible",
      idempotency: { supported: true, carrier: "http_header", carrierControlled: false },
      reconciliationStrategies: ["replay_same_key", "list_scan"],
    });
  });

  it("controls tool_argument always; header and request_param only on a hardened server", () => {
    const base = load("stripe/refunds.create.yaml");
    const withCarrier = (carrier: Profile["idempotency"]["carrier"]): Profile => ({
      ...base,
      idempotency: { ...base.idempotency, carrier },
    });
    const controlled = (carrier: Profile["idempotency"]["carrier"], hardenedServer?: boolean) =>
      toProfileFacts(
        withCarrier(carrier),
        hardenedServer === undefined ? undefined : { hardenedServer },
      ).idempotency.carrierControlled;

    expect(controlled("tool_argument")).toBe(true);
    expect(controlled("tool_argument", false)).toBe(true);
    expect(controlled("tool_argument", true)).toBe(true);
    for (const carrier of ["http_header", "request_param"] as const) {
      expect(controlled(carrier), carrier).toBe(false);
      expect(controlled(carrier, false), carrier).toBe(false);
      expect(controlled(carrier, true), carrier).toBe(true);
    }
    for (const carrier of ["signed_nonce", "none"] as const) {
      expect(controlled(carrier), carrier).toBe(false);
      expect(controlled(carrier, true), carrier).toBe(false);
    }
  });

  it("a declared key carrier controls header and request_param too, but never signed_nonce or none", () => {
    const base = load("stripe/refunds.create.yaml");
    const controlled = (carrier: Profile["idempotency"]["carrier"], declaredKeyCarrier: boolean) =>
      toProfileFacts(
        { ...base, idempotency: { ...base.idempotency, carrier } },
        { declaredKeyCarrier },
      ).idempotency.carrierControlled;
    for (const carrier of ["tool_argument", "http_header", "request_param"] as const) {
      expect(controlled(carrier, true), carrier).toBe(true);
    }
    for (const carrier of ["http_header", "request_param"] as const) {
      expect(controlled(carrier, false), carrier).toBe(false);
    }
    for (const carrier of ["signed_nonce", "none"] as const) {
      expect(controlled(carrier, true), carrier).toBe(false);
    }
  });

  it("applies hardenedServer to the real profiles", () => {
    const hardened = { hardenedServer: true };
    expect(toProfileFacts(load("resend/emails.send.yaml")).idempotency.carrierControlled).toBe(
      false,
    );
    expect(
      toProfileFacts(load("resend/emails.send.yaml"), hardened).idempotency.carrierControlled,
    ).toBe(true);
    expect(
      toProfileFacts(load("aws-ec2/run_instances.yaml"), hardened).idempotency.carrierControlled,
    ).toBe(true);
    expect(
      toProfileFacts(load("x402/exact-evm.yaml"), hardened).idempotency.carrierControlled,
    ).toBe(false);
  });

  it("leaves out strategies core cannot run, and de-duplicates", () => {
    expect(
      toProfileFacts(load("stripe/payment_intents.create.yaml")).reconciliationStrategies,
    ).toEqual(["replay_same_key", "list_scan"]);
    expect(toProfileFacts(load("x402/exact-evm.yaml")).reconciliationStrategies).toEqual([
      "chain_nonce",
    ]);
    expect(toProfileFacts(load("acp/checkout_complete.yaml")).reconciliationStrategies).toEqual([]);
  });

  it("feeds core's classifier: key reuse only on a hardened server, fail closed for ACP", () => {
    const resend = load("resend/emails.send.yaml");
    const plain = classify({
      toolName: "send-email",
      serverTrusted: false,
      profile: toProfileFacts(resend),
    });
    expect(plain.policy).toBe("reconcile_first");
    const hardened = classify({
      toolName: "send-email",
      serverTrusted: false,
      profile: toProfileFacts(resend, { hardenedServer: true }),
    });
    expect(hardened.policy).toBe("reuse_key");

    const acp = classify({
      toolName: "checkout",
      serverTrusted: false,
      profile: toProfileFacts(load("acp/checkout_complete.yaml"), { hardenedServer: true }),
    });
    expect(acp.policy).toBe("reuse_key");
  });
});
