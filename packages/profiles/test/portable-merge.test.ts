import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  capToCommunity,
  listProfileFiles,
  loadProfile,
  mergeStricter,
  type Profile,
  parseProfile,
  validateProfile,
} from "../src/index.js";
import { parseProfilePortable, validateProfilePortable } from "../src/portable.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROFILES_DIR = join(HERE, "..", "..", "..", "profiles");
const stripe = (): Profile => loadProfile(join(PROFILES_DIR, "stripe", "refunds.create.yaml"));
// Tests change arbitrary fields of a profile, including wrong ones, so the copy is loosely typed.
// biome-ignore lint/suspicious/noExplicitAny: see above
type Loose = Record<string, any>;
const edit = (p: Profile, change: (copy: Loose) => void): Profile => {
  const copy = JSON.parse(JSON.stringify(p)) as Loose;
  change(copy);
  return copy as unknown as Profile;
};

describe("the portable validator (the one a Worker runs)", () => {
  it("accepts every shipped profile, as the Node validator does", () => {
    for (const file of listProfileFiles(PROFILES_DIR)) {
      const text = readFileSync(file, "utf8");
      expect(parseProfilePortable(text).ok, file).toBe(true);
      expect(parseProfile(text).ok, file).toBe(true);
    }
  });

  it("gives the same problems as the Node validator for a bad profile", () => {
    const bad = edit(stripe(), (c) => {
      c.trust_level = "VERIFIED";
      c.evidence.fault_tested = false;
      c.evidence.fault_test_run = null;
      c.surprise = 1;
      c.idempotency.field = "";
    });
    const portable = validateProfilePortable(bad);
    expect(portable.length).toBeGreaterThan(0);
    expect(portable).toEqual(validateProfile(bad));
  });

  it("says where the problem is, in plain words", () => {
    const result = parseProfilePortable("schema_version: '0.2'\nprovider: x\n");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.message === "is required")).toBe(true);
  });

  it("the compiled schema is up to date with the schema file", () => {
    const script = join(HERE, "..", "scripts", "generate-standalone.mjs");
    expect(() =>
      execFileSync(process.execPath, [script, "--check"], { stdio: "pipe" }),
    ).not.toThrow();
  });
});

describe("stricter-only merging", () => {
  it("a profile with nothing to compare against is capped at COMMUNITY", () => {
    expect(capToCommunity(stripe()).trust_level).toBe("COMMUNITY");
    const unknown = edit(stripe(), (c) => {
      c.trust_level = "UNKNOWN";
    });
    expect(capToCommunity(unknown).trust_level).toBe("UNKNOWN");
  });

  it("never loosens: every looser setting is kept at the base value and reported", () => {
    const base = edit(stripe(), (c) => {
      c.retry = {
        before_dispatch: "forbidden",
        after_ambiguous_dispatch: "fail_closed",
        reuse_operation_key: false,
      };
      c.effect.class = "irreversible";
    });
    const looser = edit(stripe(), (c) => {
      c.retry = {
        before_dispatch: "allowed",
        after_ambiguous_dispatch: "reconcile_first",
        reuse_operation_key: true,
      };
      c.effect.class = "read";
      c.idempotency.ttl = "30d";
      c.trust_level = "VERIFIED";
    });
    const { profile, kept } = mergeStricter(base, looser);
    expect(profile.retry).toEqual(base.retry);
    expect(profile.effect.class).toBe("irreversible");
    expect(profile.idempotency.ttl).toBe(base.idempotency.ttl);
    expect(profile.trust_level).toBe(base.trust_level);
    expect(kept).toEqual(
      expect.arrayContaining([
        "$.effect.class",
        "$.idempotency",
        "$.retry.before_dispatch",
        "$.retry.after_ambiguous_dispatch",
        "$.retry.reuse_operation_key",
      ]),
    );
    expect(validateProfile(profile)).toEqual([]);
  });

  it("takes stricter settings", () => {
    const base = stripe();
    const stricter = edit(base, (c) => {
      c.retry = {
        before_dispatch: "forbidden",
        after_ambiguous_dispatch: "fail_closed",
        reuse_operation_key: false,
      };
      c.idempotency.ttl = "1h";
      c.reconciliation.secondary = [];
      c.trust_level = "COMMUNITY";
    });
    const { profile, kept } = mergeStricter(base, stricter);
    expect(profile.retry).toEqual(stricter.retry);
    expect(profile.idempotency.ttl).toBe("1h");
    expect(profile.reconciliation.secondary).toEqual([]);
    expect(profile.trust_level).toBe(base.trust_level);
    expect(kept).toEqual([]);
    expect(validateProfile(profile)).toEqual([]);
  });

  it("cannot add a way to check that the base does not have", () => {
    const base = edit(stripe(), (c) => {
      c.reconciliation.secondary = [];
    });
    const richer = edit(stripe(), (c) => {
      c.reconciliation.secondary = [{ strategy: "list_scan", endpoint: "GET /x" }];
    });
    const { profile, kept } = mergeStricter(base, richer);
    expect(profile.reconciliation.secondary).toEqual([]);
    expect(kept).toContain("$.reconciliation.secondary");
  });

  it("refuses to merge two different operations", () => {
    const other = loadProfile(join(PROFILES_DIR, "resend", "emails.send.yaml"));
    expect(() => mergeStricter(stripe(), other)).toThrow(/different operations/);
  });
});
