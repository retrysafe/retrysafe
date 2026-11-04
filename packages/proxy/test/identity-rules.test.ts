import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Ledger, openLedger, resolveByHand, transition } from "@retrysafe/core";
import { loadProfile } from "@retrysafe/profiles";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkRulesKnown,
  declarationIgnoredWarning,
  ledgerIdentityRules,
  memoryIdentityRules,
  operatorChangeAppliedNotice,
  operatorChangeHeldWarning,
  operatorRuleChangeWarning,
  printableName,
  provisionalHeldWarning,
  ToolPolicy,
} from "../src/common.js";

const RESEND = loadProfile(
  fileURLToPath(new URL("../../../profiles/resend/emails.send.yaml", import.meta.url)),
);

function listing(declaration: string | undefined, properties = ["to", "idempotency_key"]) {
  return {
    tools: [
      {
        name: "send_email",
        inputSchema: {
          type: "object",
          properties: Object.fromEntries(properties.map((n) => [n, { type: "string" }])),
        },
        ...(declaration === undefined ? {} : { _meta: { "com.retrysafe/carrier": declaration } }),
      },
    ],
  };
}

const PARAMS = { arguments: { to: "a@example.com", idempotency_key: "K" }, _meta: {} };

function policyWith(
  warnings: string[],
  extra: Partial<ConstructorParameters<typeof ToolPolicy>[0]> = {},
) {
  return new ToolPolicy({
    profiles: { p: RESEND },
    toolProfileMap: { send_email: "p" },
    warn: (m) => warnings.push(m),
    ...extra,
  });
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("each tool's identity rule is frozen the first time it is needed", () => {
  it("FR-1 the first listing freezes the declared argument; later listings never change it", () => {
    const warnings: string[] = [];
    const p = policyWith(warnings);
    p.cacheTools(listing("arg:idempotency_key"));
    expect(p.identityRule("send_email")).toEqual({ kind: "arg", name: "idempotency_key" });
    for (const later of [undefined, "arg:to", undefined, "arg:to"]) {
      p.cacheTools(listing(later));
      const plan = p.plan(PARAMS, "send_email");
      expect(plan?.operationId).toBe("K");
      expect(plan?.identityArgs).toEqual({ to: "a@example.com" });
      expect(plan?.identityRule).toEqual({ kind: "arg", name: "idempotency_key" });
    }
    // One notice for the adoption, then one warning per distinct differing declaration.
    expect(warnings.filter((w) => w.includes("ignores that change"))).toHaveLength(2);
  });

  it("FR-2 a mutating call before any listing sets 'no argument' provisionally; with nothing unsettled the first listing decides, and a later one is ignored", () => {
    // Changed by the thirteenth review: the provisional rule no longer locks the tool for good.
    const warnings: string[] = [];
    const p = policyWith(warnings);
    expect(p.identityRule("send_email")).toBeUndefined();
    expect(p.plan(PARAMS, "send_email")?.operationId).toBeUndefined();
    expect(p.identityRule("send_email")).toEqual({ kind: "none" });
    p.cacheTools(listing("arg:idempotency_key"));
    const plan = p.plan(PARAMS, "send_email");
    expect(plan?.operationId).toBe("K");
    expect(plan?.identityArgs).toEqual({ to: "a@example.com" });
    expect(warnings.join("\n")).toContain("reading the agent's operation ID");
    p.cacheTools(listing(undefined));
    expect(p.plan(PARAMS, "send_email")?.operationId).toBe("K");
    expect(warnings.join("\n")).toContain("no longer declares an operation ID argument");
  });

  it("FR-3 a first listing with no declaration, or one the input does not list, freezes 'no argument'", () => {
    for (const first of [listing(undefined), listing("arg:idempotency_key", ["to"])]) {
      const p = policyWith([]);
      p.cacheTools(first);
      expect(p.identityRule("send_email")).toEqual({ kind: "none" });
      p.cacheTools(listing("arg:idempotency_key"));
      expect(p.plan(PARAMS, "send_email")?.operationId).toBeUndefined();
    }
  });

  it("FR-5 the operator's carrier freezes the rule and ignores every declaration", () => {
    const warnings: string[] = [];
    const p = policyWith(warnings, {
      keyCarriers: { send_email: { kind: "arg", name: "idempotency_key" } },
    });
    expect(p.identityRule("send_email")).toEqual({ kind: "arg", name: "idempotency_key" });
    p.cacheTools(listing("arg:to"));
    expect(p.identityRule("send_email")).toEqual({ kind: "arg", name: "idempotency_key" });
    expect(warnings).toEqual([]);
    const none = policyWith([], { keyCarriers: { send_email: { kind: "none" } } });
    none.cacheTools(listing("arg:idempotency_key"));
    expect(none.identityRule("send_email")).toEqual({ kind: "none" });
    const meta = policyWith([], { keyCarriers: { send_email: { kind: "meta" } } });
    meta.cacheTools(listing("arg:idempotency_key"));
    expect(meta.identityRule("send_email")).toEqual({ kind: "none" });
  });

  it("FR-6 a ledger store keeps the rule across a restart; an operator change wins and is logged once", () => {
    const dir = mkdtempSync(join(tmpdir(), "retrysafe-rules-"));
    dirs.push(dir);
    const path = join(dir, "ledger.db");
    const start = (warnings: string[], extra = {}) => {
      const ledger = openLedger(path);
      const p = policyWith(warnings, extra);
      p.useIdentityRules(ledgerIdentityRules(ledger, "srv"));
      return { ledger, p };
    };
    let w: string[] = [];
    let run = start(w);
    run.p.cacheTools(listing("arg:idempotency_key"));
    run.ledger.close();

    w = [];
    run = start(w);
    expect(run.p.plan(PARAMS, "send_email")?.operationId).toBe("K");
    run.ledger.close();

    w = [];
    run = start(w, { keyCarriers: { send_email: { kind: "none" } } });
    expect(w).toHaveLength(1);
    expect(w[0]).toContain("your carrier setting changes how RetrySafe reads");
    expect(run.p.plan(PARAMS, "send_email")?.operationId).toBeUndefined();
    run.ledger.close();

    // The same setting again: nothing changes, nothing is logged.
    w = [];
    run = start(w, { keyCarriers: { send_email: { kind: "none" } } });
    expect(w).toEqual([]);
    run.ledger.close();

    // The setting is removed: the operator's last rule stays frozen.
    w = [];
    run = start(w);
    run.p.cacheTools(listing("arg:idempotency_key"));
    expect(run.p.plan(PARAMS, "send_email")?.operationId).toBeUndefined();
    run.ledger.close();
  });

  it("FR-7 a memory store freezes once and lets the operator replace", () => {
    const store = memoryIdentityRules();
    expect(store.freeze("t", { kind: "none" }, "first_call").rule).toEqual({ kind: "none" });
    expect(store.freeze("t", { kind: "arg", name: "x" }, "listing").rule).toEqual({ kind: "none" });
    expect(store.set("t", { kind: "arg", name: "x" }, "operator")?.rule).toEqual({ kind: "none" });
    expect(store.get("t")).toEqual({ rule: { kind: "arg", name: "x" }, source: "operator" });
  });
});

/** Records an operation of the tool that was sent and whose reply was lost: UNCERTAIN. */
function uncertainOperation(ledger: Ledger, operationId: string, tool = "send_email"): void {
  const planned = ledger.plan({
    operationId,
    serverId: "srv",
    toolName: tool,
    argumentHash: `h-${operationId}`,
    classification: {
      mutating: true,
      effectClass: "irreversible",
      policy: "fail_closed",
      carrier: "none",
      source: "default",
      trustLevel: "UNKNOWN",
    },
  });
  const at = () => new Date().toISOString();
  ledger.apply(
    transition({
      operationId,
      from: planned.record.state,
      fromOutcome: null,
      to: "DISPATCHED",
      attempt: 0,
      reason: "test",
      at: at(),
    }),
  );
  ledger.apply(
    transition({
      operationId,
      from: "DISPATCHED",
      fromOutcome: null,
      to: "UNCERTAIN",
      attempt: 1,
      reason: "test",
      at: at(),
    }),
  );
}

const settle = (ledger: Ledger, operationId: string) =>
  resolveByHand(ledger, {
    operationId,
    resolution: "confirmed",
    note: "checked the dashboard, it went out",
    by: "tester",
  });

describe("a tool's rule changes only while the tool has no unsettled operation", () => {
  function ledgerAt(): { path: string; open: () => Ledger } {
    const dir = mkdtempSync(join(tmpdir(), "retrysafe-held-"));
    dirs.push(dir);
    const path = join(dir, "a space", "ledger.db");
    mkdirSync(join(dir, "a space"));
    return { path, open: () => openLedger(path) };
  }

  it("FR-8 an operator change waits while the tool has an unsettled operation: old rule, no carrier, the commands printed; once settled, the next call applies it", () => {
    const { open } = ledgerAt();
    let ledger = open();
    let w: string[] = [];
    let p = policyWith(w);
    p.useIdentityRules(ledgerIdentityRules(ledger, "srv"));
    p.cacheTools(listing("arg:idempotency_key"));
    uncertainOperation(ledger, "K");
    ledger.close();

    // Restart with carrier=meta: it would read no argument, but K is unsettled.
    ledger = open();
    w = [];
    p = policyWith(w, { keyCarriers: { send_email: { kind: "meta" } } });
    p.useIdentityRules(ledgerIdentityRules(ledger, "srv"));
    expect(p.operatorSettingHeld("send_email")).toBe(true);
    const held = w.find((m) => m.includes("not applied yet")) ?? "";
    expect(held).toContain("tool send_email: your carrier setting is not applied yet");
    expect(held).toContain("1 earlier call of this tool is unsettled");
    expect(held).toContain(`retrysafe ops list --ledger '${ledger.path}'`);
    expect(held).toContain(`retrysafe ops resolve K --confirmed --note`);
    expect(held).toContain(`retrysafe ops resolve K --not-executed --note`);
    expect(held).not.toMatch(/[\n\r]/);
    let plan = p.plan(PARAMS, "send_email");
    expect(plan?.operationId).toBe("K");
    expect(plan?.identityRule).toEqual({ kind: "arg", name: "idempotency_key" });
    expect(plan?.strategies).toEqual([]);
    expect(plan?.keyArgument).toBeNull();
    expect(ledger.identityRule("srv", "send_email")?.rule).toEqual({
      kind: "arg",
      name: "idempotency_key",
    });

    // Settled by hand (as ops resolve does, even while the runtime runs): the next call applies it.
    settle(ledger, "K");
    plan = p.plan(PARAMS, "send_email");
    expect(p.operatorSettingHeld("send_email")).toBe(false);
    expect(plan?.identityRule).toEqual({ kind: "none" });
    expect(plan?.operationId).toBeUndefined();
    expect(w.join("\n")).toContain("every earlier call of this tool is settled now");
    expect(ledger.identityRule("srv", "send_email")).toMatchObject({
      rule: { kind: "none" },
      source: "operator",
    });
    ledger.close();
  });

  it("FR-9 a held change also applies at the next listing once settled, and at the next start", () => {
    const { open } = ledgerAt();
    let ledger = open();
    let p = policyWith([]);
    p.useIdentityRules(ledgerIdentityRules(ledger, "srv"));
    p.cacheTools(listing("arg:idempotency_key"));
    uncertainOperation(ledger, "K");
    ledger.close();

    ledger = open();
    const w: string[] = [];
    p = policyWith(w, { keyCarriers: { send_email: { kind: "none" } } });
    p.useIdentityRules(ledgerIdentityRules(ledger, "srv"));
    p.cacheTools(listing("arg:idempotency_key"));
    expect(p.operatorSettingHeld("send_email")).toBe(true);
    settle(ledger, "K");
    p.cacheTools(listing("arg:idempotency_key"));
    expect(p.operatorSettingHeld("send_email")).toBe(false);
    expect(p.identityRule("send_email")).toEqual({ kind: "none" });
    ledger.close();

    // A fresh start on a settled tool applies a further change at once.
    ledger = open();
    const w2: string[] = [];
    p = policyWith(w2, { keyCarriers: { send_email: { kind: "arg", name: "idempotency_key" } } });
    p.useIdentityRules(ledgerIdentityRules(ledger, "srv"));
    expect(p.operatorSettingHeld("send_email")).toBe(false);
    expect(w2.join("\n")).toContain("No earlier call of this tool is unsettled");
    ledger.close();
  });

  it("FR-10 a provisional rule with unsettled calls waits for them, prints why once, and the declaration is adopted at the next call once they are settled", () => {
    const { open } = ledgerAt();
    const ledger = open();
    const w: string[] = [];
    const p = policyWith(w);
    p.useIdentityRules(ledgerIdentityRules(ledger, "srv"));
    expect(p.plan(PARAMS, "send_email")?.operationId).toBeUndefined();
    expect(ledger.identityRule("srv", "send_email")?.source).toBe("first_call");
    uncertainOperation(ledger, "U1");
    p.cacheTools(listing("arg:idempotency_key"));
    p.cacheTools(listing("arg:idempotency_key"));
    const why = w.filter((m) => m.includes("was called before RetrySafe read a listing"));
    expect(why).toHaveLength(1);
    expect(why[0]).toContain("retrysafe ops resolve U1 --confirmed");
    expect(p.plan(PARAMS, "send_email")?.operationId).toBeUndefined();

    settle(ledger, "U1");
    const plan = p.plan(PARAMS, "send_email");
    expect(plan?.operationId).toBe("K");
    expect(ledger.identityRule("srv", "send_email")).toMatchObject({
      rule: { kind: "arg", name: "idempotency_key" },
      source: "listing",
    });
    expect(w.join("\n")).toContain("reading the agent's operation ID");
    ledger.close();
  });

  it("FR-11 no rule changes while a guarded call of the tool is still running in this process", () => {
    const { open } = ledgerAt();
    const ledger = open();
    const p = policyWith([]);
    p.useIdentityRules(ledgerIdentityRules(ledger, "srv"));
    p.plan(PARAMS, "send_email");
    const over = p.beginCall("send_email");
    p.cacheTools(listing("arg:idempotency_key"));
    expect(p.plan(PARAMS, "send_email")?.operationId).toBeUndefined();
    over();
    over();
    expect(p.plan(PARAMS, "send_email")?.operationId).toBe("K");
    ledger.close();
  });

  it("FR-12 a ledger with an unsettled operation whose tool has no rule is refused, with both ways forward", () => {
    const { open } = ledgerAt();
    const ledger = open();
    uncertainOperation(ledger, "K");
    expect(() => checkRulesKnown(ledger, "other-server")).not.toThrow();
    let text = "";
    try {
      checkRulesKnown(ledger, "srv");
    } catch (error) {
      text = (error as Error).message;
    }
    expect(text).toContain("upgraded by an earlier development build");
    expect(text).toContain("1 unsettled operation of this server (tools: send_email (1))");
    expect(text).toContain(`retrysafe ops list --ledger '${ledger.path}'`);
    expect(text).toContain("mv ");
    settle(ledger, "K");
    expect(() => checkRulesKnown(ledger, "srv")).not.toThrow();
    ledger.close();
  });

  it("FR-13 a rule an earlier carrier setting made is described as that, never as a declaration the server dropped", () => {
    const line = declarationIgnoredWarning(
      "pay",
      { kind: "none" },
      { kind: "arg", name: "memo" },
      "operator",
    );
    expect(line).not.toContain("no longer declares");
    expect(line).toContain(
      "an earlier carrier setting of yours fixed how RetrySafe reads its calls",
    );
    expect(line).toContain("declares no operation ID argument");
  });
});

describe("names a server gave are printed safely", () => {
  it("PN-1 strips control and formatting characters and cuts to 64 characters", () => {
    expect(printableName("pay")).toBe("pay");
    const odd = [0x07, 0x1b, 0x202e, 0x2028].map((c) => String.fromCharCode(c));
    expect(printableName(`a\nb\r\tc${odd[0]}${odd[1]}[0m${odd[2]}${odd[3]}d`)).toBe("abc[0md");
    expect(printableName("x".repeat(64))).toBe("x".repeat(64));
    expect(printableName("x".repeat(65))).toBe(`${"x".repeat(64)}...`);
    expect(printableName(`${"é".repeat(70)}`)).toBe(`${"é".repeat(64)}...`);
  });

  it("PN-2 every new warning is one line", () => {
    const bad = "t\nretrysafe: fake";
    for (const line of [
      declarationIgnoredWarning(bad, { kind: "arg", name: "a\nb" }, { kind: "none" }),
      operatorRuleChangeWarning(bad, { kind: "none" }, { kind: "arg", name: "k" }),
      operatorChangeHeldWarning(bad, { kind: "none" }, { kind: "arg", name: "k" }, []),
      operatorChangeAppliedNotice(bad, { kind: "none" }, { kind: "arg", name: "k" }),
      provisionalHeldWarning(bad, { kind: "arg", name: "k" }, []),
      declarationIgnoredWarning(bad, { kind: "none" }, { kind: "arg", name: "k" }, "operator"),
    ]) {
      expect(line).not.toMatch(/[\n\r]/);
      expect(line).toContain("tretrysafe: fake");
    }
  });
});
