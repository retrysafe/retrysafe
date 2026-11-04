import { fileURLToPath } from "node:url";
import type { DispatchContext } from "@retrysafe/core";
import { loadProfile, type Profile } from "@retrysafe/profiles";
import { describe, expect, it } from "vitest";
import { forwardedParams, type McpKeyCarrier, ToolPolicy } from "../src/common.js";

const profileFile = (name: string): string =>
  fileURLToPath(new URL(`../../../profiles/${name}.yaml`, import.meta.url));

const RESEND = loadProfile(profileFile("resend/emails.send")); // http_header, 24h, VERIFIED
const EC2 = loadProfile(profileFile("aws-ec2/run_instances")); // request_param, no ttl, DOCUMENTED
const X402 = loadProfile(profileFile("x402/exact-evm")); // signed_nonce

const PARAMS = { name: "send_email", arguments: { to: "a@example.com" }, _meta: { client: 1 } };

function policy(
  profile: Profile,
  carrier: McpKeyCarrier | undefined,
  tool = "send_email",
): ToolPolicy {
  return new ToolPolicy({
    profiles: { p: profile },
    toolProfileMap: { [tool]: "p" },
    ...(carrier === undefined ? {} : { keyCarriers: { [tool]: carrier } }),
  });
}

/** A tools/list result for send_email whose input lists these argument names. */
function listing(...names: string[]) {
  return {
    tools: [
      {
        name: "send_email",
        inputSchema: {
          type: "object",
          properties: Object.fromEntries(names.map((n) => [n, { type: "string" }])),
        },
      },
    ],
  };
}

function planFor(p: ToolPolicy) {
  const plan = p.plan(PARAMS, "send_email");
  if (plan === undefined) throw new Error("expected a mutating plan");
  return plan;
}

const withIdempotency = (profile: Profile, change: Partial<Profile["idempotency"]>): Profile => ({
  ...profile,
  idempotency: { ...profile.idempotency, ...change },
});

describe("when a lost reply may be replayed", () => {
  it("replays when the carrier is declared, the policy is reuse_key and the profile has a ttl", () => {
    for (const carrier of [{ kind: "meta" }, { kind: "arg", name: "idempotency_key" }] as const) {
      const p = policy(RESEND, carrier);
      // An argument carrier is checked against the tool's input format first.
      p.cacheTools(listing("to", "idempotency_key"));
      const plan = planFor(p);
      expect(plan.classification.policy).toBe("reuse_key");
      expect(plan.keyTtlMs).toBe(86_400_000);
      expect(plan.strategies.map((s) => s.name)).toEqual(["replay_same_key"]);
    }
  });

  it("never replays without a declared carrier, even for a profile that names replay", () => {
    const plan = planFor(policy(RESEND, undefined));
    expect(plan.strategies).toEqual([]);
    expect(plan.keyArgument).toBeNull();
    // A tool_argument profile is reuse_key already; still no strategy without the flag.
    const arg = withIdempotency(RESEND, { carrier: "tool_argument" });
    expect(planFor(policy(arg, undefined)).strategies).toEqual([]);
  });

  it("never replays when the profile documents no key lifetime", () => {
    const carrier: McpKeyCarrier = { kind: "meta" };
    expect(EC2.idempotency.ttl).toBeNull();
    const plan = planFor(policy(EC2, carrier));
    expect(plan.keyTtlMs).toBeNull();
    expect(plan.strategies).toEqual([]);
    const noTtl = withIdempotency(RESEND, { ttl: null });
    expect(planFor(policy(noTtl, carrier)).strategies).toEqual([]);
  });

  it("never replays on a community profile: it can only make behaviour stricter", () => {
    const community: Profile = { ...RESEND, trust_level: "COMMUNITY" };
    const plan = planFor(policy(community, { kind: "meta" }));
    expect(plan.classification.policy).toBe("fail_closed");
    expect(plan.strategies).toEqual([]);
  });

  it("never replays for a profile that does not support keys", () => {
    const off = withIdempotency(RESEND, { supported: false });
    expect(() => policy(off, { kind: "meta" })).toThrow(/no idempotency key the runtime can set/);
  });

  it("refuses a declared carrier for signed_nonce and none profiles", () => {
    expect(X402.idempotency.carrier).toBe("signed_nonce");
    expect(() => policy(X402, { kind: "meta" })).toThrow(/no idempotency key the runtime can set/);
    const none = withIdempotency(RESEND, { carrier: "none" });
    expect(() => policy(none, { kind: "arg", name: "k" })).toThrow(
      /no idempotency key the runtime can set/,
    );
  });

  it("refuses a carrier for a tool with no profile, and a nameless argument", () => {
    expect(() => new ToolPolicy({ keyCarriers: { send_email: { kind: "meta" } } })).toThrow(
      /no profile/,
    );
    expect(() => policy(RESEND, { kind: "arg", name: " " })).toThrow(/needs a name/);
  });
});

describe("an argument carrier is checked against the tool's input format", () => {
  const arg = (name: string): McpKeyCarrier => ({ kind: "arg", name });

  it("CK-1 before tools/list shows the tool, the key is set but nothing is ever sent again", () => {
    const p = policy(RESEND, arg("idempotency_key"));
    expect(p.argCarrierStatus("send_email")).toBe("pending");
    const plan = planFor(p);
    expect(plan.keyArgument).toBe("idempotency_key");
    expect(plan.strategies).toEqual([]);
  });

  it("CK-2 a name the tool lists is verified, and replay is allowed", () => {
    const p = policy(RESEND, arg("idempotency_key"));
    p.cacheTools(listing("to", "idempotency_key"));
    expect(p.argCarrierStatus("send_email")).toBe("verified");
    expect(planFor(p).strategies.map((s) => s.name)).toEqual(["replay_same_key"]);
  });

  it("CK-3 a typo is refused with a plain message: no argument set, no replay, and it stays refused", () => {
    const warnings: string[] = [];
    const p = new ToolPolicy({
      profiles: { p: RESEND },
      toolProfileMap: { send_email: "p" },
      keyCarriers: { send_email: arg("idempotency_kye") },
      warn: (m) => warnings.push(m),
    });
    expect(warnings).toEqual([]);
    p.cacheTools(listing("to", "idempotency_key"));
    expect(p.argCarrierStatus("send_email")).toBe("refused");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("carrier=arg:idempotency_kye refused");
    expect(warnings[0]).toContain("(it takes: to, idempotency_key)");
    const plan = planFor(p);
    expect(plan.keyArgument).toBeNull();
    expect(plan.strategies).toEqual([]);
    // A later listing does not bring it back, and does not warn twice.
    p.cacheTools(listing("to", "idempotency_kye"));
    expect(p.argCarrierStatus("send_email")).toBe("refused");
    expect(warnings).toHaveLength(1);
  });

  it("CK-4 a tool whose input lists no arguments at all refuses an argument carrier", () => {
    const p = policy(RESEND, arg("idempotency_key"));
    p.cacheTools({ tools: [{ name: "send_email" }] });
    expect(p.argCarrierStatus("send_email")).toBe("refused");
    expect(planFor(p).strategies).toEqual([]);
  });

  it("CK-5 a verified carrier that a later listing no longer shows is refused", () => {
    const p = policy(RESEND, arg("idempotency_key"));
    p.cacheTools(listing("idempotency_key"));
    p.cacheTools(listing("to"));
    expect(p.argCarrierStatus("send_email")).toBe("refused");
    expect(planFor(p).strategies).toEqual([]);
  });

  it("CK-6 a meta carrier warns at start that it suits only servers that read _meta.idempotencyKey", () => {
    const warnings: string[] = [];
    new ToolPolicy({
      profiles: { p: RESEND },
      toolProfileMap: { send_email: "p" },
      keyCarriers: { send_email: { kind: "meta" } },
      warn: (m) => warnings.push(m),
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("tool send_email uses carrier=meta");
    expect(warnings[0]).toContain("reads _meta.idempotencyKey");
  });
});

describe("what the runtime forwards", () => {
  const ctx: DispatchContext = {
    operationId: "OP1",
    attempt: 2,
    idempotencyKey: "OP1",
    meta: { "com.retrysafe/operation": { id: "OP1", attempt: 2 }, idempotencyKey: "OP1" },
  };

  it("meta carrier: _meta.idempotencyKey only, arguments untouched", () => {
    const plan = planFor(policy(RESEND, { kind: "meta" }));
    const sent = forwardedParams(PARAMS, plan, ctx);
    expect(sent.arguments).toEqual({ to: "a@example.com" });
    expect(sent._meta).toMatchObject({ client: 1, idempotencyKey: "OP1" });
  });

  it("arg carrier: an absent or empty argument is set to the key, and the plan keeps the client's arguments", () => {
    const p = policy(RESEND, { kind: "arg", name: "idempotency_key" });
    for (const given of [{}, { idempotency_key: "" }, { idempotency_key: null }]) {
      const params = { ...PARAMS, arguments: { to: "a@example.com", ...given } };
      const plan = p.plan(params, "send_email");
      expect(plan?.refusal).toBeNull();
      expect(plan?.operationId).toBeUndefined();
      const sent = forwardedParams(params, plan as NonNullable<typeof plan>, ctx);
      expect(sent.arguments).toEqual({ to: "a@example.com", idempotency_key: "OP1" });
      expect(sent._meta).toMatchObject({ idempotencyKey: "OP1" });
      expect(params.arguments).toEqual({ to: "a@example.com", ...given });
    }
  });

  it("R4-1 arg carrier: the client's own value IS the operation ID and is passed through unchanged", () => {
    const p = policy(RESEND, { kind: "arg", name: "idempotency_key" });
    const params = { ...PARAMS, arguments: { to: "a@example.com", idempotency_key: "client" } };
    const plan = p.plan(params, "send_email");
    expect(plan?.operationId).toBe("client");
    expect(plan?.refusal).toBeNull();
    // The guard then uses "client" as the key everywhere, so the context carries it back.
    const own: DispatchContext = {
      operationId: "client",
      attempt: 1,
      idempotencyKey: "client",
      meta: {
        "com.retrysafe/operation": { id: "client", attempt: 1 },
        idempotencyKey: "client",
      },
    };
    const sent = forwardedParams(params, plan as NonNullable<typeof plan>, own);
    expect(sent.arguments).toBe(params.arguments);
    expect(sent.arguments).toEqual({ to: "a@example.com", idempotency_key: "client" });
    expect(sent._meta).toMatchObject({ idempotencyKey: "client" });
  });

  it("R4-4 arg carrier: _meta with the same ID is fine; a different one is refused as a conflict", () => {
    const p = policy(RESEND, { kind: "arg", name: "idempotency_key" });
    const args = { to: "a@example.com", idempotency_key: "client" };
    const same = p.plan(
      { ...PARAMS, arguments: args, _meta: { idempotencyKey: "client" } },
      "send_email",
    );
    expect(same?.refusal).toBeNull();
    expect(same?.operationId).toBe("client");
    for (const meta of [
      { idempotencyKey: "other" },
      { "com.retrysafe/operation": { id: "other" } },
      { "com.retrysafe/operation": { id: "client" }, idempotencyKey: "other" },
    ]) {
      const plan = p.plan({ ...PARAMS, arguments: args, _meta: meta }, "send_email");
      expect(plan?.refusal?.reason).toBe("different_ids");
      expect(plan?.operationId).toBeUndefined();
    }
  });

  it("arg carrier: a value that is not text cannot be an operation ID and is refused", () => {
    const p = policy(RESEND, { kind: "arg", name: "idempotency_key" });
    for (const value of [42, true, { id: "x" }, ["x"]]) {
      const plan = p.plan(
        { ...PARAMS, arguments: { to: "a@example.com", idempotency_key: value } },
        "send_email",
      );
      expect(plan?.refusal).toEqual({ kind: "refused", reason: "not_text", givenIds: [value] });
    }
  });

  it("no carrier: the same as before this change", () => {
    const plan = planFor(policy(RESEND, undefined));
    const sent = forwardedParams(PARAMS, plan, ctx);
    expect(sent.arguments).toBe(PARAMS.arguments);
    expect(sent._meta).toMatchObject({ idempotencyKey: "OP1" });
  });
});
