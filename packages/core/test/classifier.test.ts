import { describe, expect, it } from "vitest";
import { classify, type ProfileFacts } from "../src/classifier.js";
import type { ToolAnnotations } from "../src/types.js";

const stripeLike: ProfileFacts = {
  trustLevel: "VERIFIED",
  effectClass: "reversible",
  idempotency: { supported: true, carrier: "http_header", carrierControlled: true },
  reconciliationStrategies: ["replay_same_key", "list_scan"],
};

const reconcileOnly: ProfileFacts = {
  trustLevel: "DOCUMENTED",
  effectClass: "irreversible",
  idempotency: { supported: true, carrier: "signed_nonce", carrierControlled: false },
  reconciliationStrategies: ["chain_nonce"],
};

const noRecovery: ProfileFacts = {
  trustLevel: "COMMUNITY",
  effectClass: "irreversible",
  idempotency: { supported: false, carrier: "none", carrierControlled: false },
  reconciliationStrategies: [],
};

const readProfile: ProfileFacts = {
  trustLevel: "VERIFIED",
  effectClass: "read",
  idempotency: { supported: false, carrier: "none", carrierControlled: false },
  reconciliationStrategies: [],
};

const readOnly: ToolAnnotations = { readOnlyHint: true };

describe("classify defaults", () => {
  it("treats an un-annotated tool with no profile as mutating, irreversible, fail closed", () => {
    expect(classify({ toolName: "x", serverTrusted: false })).toEqual({
      mutating: true,
      effectClass: "irreversible",
      policy: "fail_closed",
      carrier: "none",
      source: "default",
      trustLevel: "UNKNOWN",
    });
  });

  it("applies the same default on a trusted server with empty annotations", () => {
    const c = classify({ toolName: "x", annotations: {}, serverTrusted: true });
    expect(c.source).toBe("default");
    expect(c.policy).toBe("fail_closed");
  });
});

describe("classify annotations", () => {
  it("ignores readOnlyHint from an untrusted server", () => {
    const c = classify({ toolName: "x", annotations: readOnly, serverTrusted: false });
    expect(c.mutating).toBe(true);
    expect(c.source).toBe("default");
  });

  it("accepts readOnlyHint from a trusted server and allows bounded retry", () => {
    const c = classify({ toolName: "x", annotations: readOnly, serverTrusted: true });
    expect(c).toMatchObject({
      mutating: false,
      effectClass: "read",
      policy: "bounded_retry",
      source: "trusted_annotation",
    });
  });

  it("does not trust a readOnlyHint that also claims destructive", () => {
    const c = classify({
      toolName: "x",
      annotations: { readOnlyHint: true, destructiveHint: true },
      serverTrusted: true,
    });
    expect(c.mutating).toBe(true);
  });

  it("never lets annotations mark a tool safe in any way but read-only", () => {
    const c = classify({
      toolName: "x",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      serverTrusted: true,
    });
    expect(c).toMatchObject({ mutating: true, policy: "fail_closed", source: "default" });
  });

  it("EG-033: idempotentHint from an untrusted server without a profile is non-idempotent", () => {
    const c = classify({
      toolName: "charge",
      annotations: { idempotentHint: true, destructiveHint: false },
      serverTrusted: false,
    });
    expect(c).toMatchObject({ mutating: true, policy: "fail_closed", carrier: "none" });
  });

  it("EG-033: idempotentHint does not unlock retry even from a trusted server", () => {
    const c = classify({
      toolName: "charge",
      annotations: { idempotentHint: true },
      serverTrusted: true,
    });
    expect(c.policy).toBe("fail_closed");
    expect(c.policy).not.toBe("reuse_key");
    expect(c.policy).not.toBe("bounded_retry");
  });
});

describe("classify profiles", () => {
  it("maps a controlled idempotency carrier to reuse_key", () => {
    expect(classify({ toolName: "refund", serverTrusted: false, profile: stripeLike })).toEqual({
      mutating: true,
      effectClass: "reversible",
      policy: "reuse_key",
      carrier: "http_header",
      source: "profile",
      trustLevel: "VERIFIED",
    });
  });

  it("maps an uncontrolled carrier with a reconciliation strategy to reconcile_first", () => {
    const c = classify({ toolName: "pay", serverTrusted: false, profile: reconcileOnly });
    expect(c).toMatchObject({ policy: "reconcile_first", carrier: "signed_nonce" });
    expect(c.trustLevel).toBe("DOCUMENTED");
  });

  it("reconciles first when idempotency is unsupported but a strategy exists", () => {
    const c = classify({
      toolName: "x",
      serverTrusted: false,
      profile: { ...noRecovery, trustLevel: "DOCUMENTED", reconciliationStrategies: ["list_scan"] },
    });
    expect(c).toMatchObject({ policy: "reconcile_first", carrier: "none" });
  });

  it("fails closed when a profile offers neither a controlled key nor reconciliation", () => {
    const c = classify({ toolName: "x", serverTrusted: false, profile: noRecovery });
    expect(c).toMatchObject({ policy: "fail_closed", source: "profile", trustLevel: "COMMUNITY" });
  });

  it("does not offer reuse_key when the profile says idempotency is unsupported", () => {
    const c = classify({
      toolName: "x",
      serverTrusted: false,
      profile: {
        ...stripeLike,
        idempotency: { supported: false, carrier: "http_header", carrierControlled: true },
        reconciliationStrategies: [],
      },
    });
    expect(c.policy).toBe("fail_closed");
    expect(c.carrier).toBe("none");
  });

  it("maps a read profile to bounded_retry and not mutating", () => {
    expect(classify({ toolName: "get", serverTrusted: false, profile: readProfile })).toMatchObject(
      {
        mutating: false,
        effectClass: "read",
        policy: "bounded_retry",
        source: "profile",
      },
    );
  });

  it("ignores a profile whose trust level is UNKNOWN", () => {
    const c = classify({
      toolName: "x",
      serverTrusted: false,
      profile: { ...stripeLike, trustLevel: "UNKNOWN" },
    });
    expect(c.source).toBe("default");
    expect(c.policy).toBe("fail_closed");
  });

  it("EG-032: a verified profile that says mutating beats a trusted read-only annotation", () => {
    const c = classify({
      toolName: "x",
      annotations: { readOnlyHint: true, idempotentHint: true },
      serverTrusted: true,
      profile: stripeLike,
    });
    expect(c.mutating).toBe(true);
    expect(c.source).toBe("profile");
    expect(c.policy).toBe("reuse_key");
  });

  it("EG-032: a verified profile with no safe retry beats idempotentHint", () => {
    const c = classify({
      toolName: "x",
      annotations: { idempotentHint: true, readOnlyHint: true },
      serverTrusted: true,
      profile: { ...noRecovery, trustLevel: "VERIFIED" },
    });
    expect(c).toMatchObject({ mutating: true, policy: "fail_closed", source: "profile" });
  });

  it("EG-032: a verified read profile still wins over an untrusted server's claims", () => {
    const c = classify({
      toolName: "x",
      annotations: { readOnlyHint: false },
      serverTrusted: false,
      profile: readProfile,
    });
    expect(c.mutating).toBe(false);
  });
});

describe("classify overrides", () => {
  it("beats a profile", () => {
    const c = classify({
      toolName: "x",
      serverTrusted: false,
      profile: stripeLike,
      override: { policy: "fail_closed" },
    });
    expect(c).toMatchObject({ policy: "fail_closed", source: "override", carrier: "http_header" });
  });

  it("beats annotations and defaults", () => {
    const c = classify({
      toolName: "x",
      annotations: readOnly,
      serverTrusted: true,
      override: { mutating: true, effectClass: "additive" },
    });
    expect(c).toMatchObject({ mutating: true, effectClass: "additive", source: "override" });
    expect(c.policy).toBe("fail_closed");
  });

  it("can declare a tool read-only, which recomputes the policy", () => {
    const c = classify({
      toolName: "x",
      serverTrusted: false,
      override: { effectClass: "read" },
    });
    expect(c).toMatchObject({ mutating: false, effectClass: "read", policy: "bounded_retry" });
  });

  it("removing the carrier drops reuse_key down to the next best policy", () => {
    const c = classify({
      toolName: "x",
      serverTrusted: false,
      profile: stripeLike,
      override: { carrier: "none" },
    });
    expect(c.policy).toBe("reconcile_first");
  });

  it("keeps the underlying trust level unless the override sets one", () => {
    expect(
      classify({ toolName: "x", serverTrusted: false, profile: stripeLike, override: {} })
        .trustLevel,
    ).toBe("VERIFIED");
    expect(
      classify({
        toolName: "x",
        serverTrusted: false,
        profile: stripeLike,
        override: { trustLevel: "COMMUNITY" },
      }).trustLevel,
    ).toBe("COMMUNITY");
  });
});

describe("community profiles may only tighten", () => {
  const community = (facts: Partial<ProfileFacts>): ProfileFacts => ({
    ...stripeLike,
    trustLevel: "COMMUNITY",
    ...facts,
  });

  it("never classifies a tool as read or non-mutating", () => {
    const c = classify({
      toolName: "x",
      serverTrusted: true,
      annotations: readOnly,
      profile: community({ effectClass: "read" }),
    });
    expect(c).toMatchObject({
      mutating: true,
      effectClass: "irreversible",
      policy: "fail_closed",
      source: "profile",
      trustLevel: "COMMUNITY",
    });
  });

  it("never unlocks reuse_key, even with a controlled key", () => {
    const c = classify({ toolName: "x", serverTrusted: false, profile: community({}) });
    expect(c.policy).toBe("fail_closed");
    expect(c.carrier).toBe("none");
    expect(c.mutating).toBe(true);
  });

  it("never unlocks reconcile_first", () => {
    const c = classify({
      toolName: "x",
      serverTrusted: false,
      profile: community({
        idempotency: { supported: false, carrier: "none", carrierControlled: false },
        reconciliationStrategies: ["list_scan"],
      }),
    });
    expect(c.policy).toBe("fail_closed");
  });

  it("may still supply a non-read effect class", () => {
    const c = classify({
      toolName: "x",
      serverTrusted: false,
      profile: community({ effectClass: "additive" }),
    });
    expect(c).toMatchObject({ effectClass: "additive", mutating: true, policy: "fail_closed" });
  });

  it("does not unlock a policy through an override of another field", () => {
    const c = classify({
      toolName: "x",
      serverTrusted: false,
      profile: community({}),
      override: { effectClass: "additive", carrier: "http_header" },
    });
    expect(c.policy).toBe("fail_closed");
  });

  it("leaves DOCUMENTED and VERIFIED profiles as before", () => {
    for (const trustLevel of ["DOCUMENTED", "VERIFIED"] as const) {
      expect(
        classify({
          toolName: "x",
          serverTrusted: false,
          profile: { ...stripeLike, trustLevel },
        }).policy,
      ).toBe("reuse_key");
      expect(
        classify({
          toolName: "x",
          serverTrusted: false,
          profile: { ...readProfile, trustLevel },
        }).mutating,
      ).toBe(false);
    }
  });
});
