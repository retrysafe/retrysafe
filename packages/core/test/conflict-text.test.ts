import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGuard, type Guard, type GuardRequest } from "../src/guard.js";
import { type Ledger, openLedger } from "../src/ledger.js";
import {
  conflictDetailsText,
  conflictRefusalText,
  conflictToolText,
  inProgressText,
} from "../src/refusal.js";
import { type Classification, RetrySafeError } from "../src/types.js";

const classification: Classification = {
  mutating: true,
  effectClass: "reversible",
  carrier: "http_header",
  source: "profile",
  trustLevel: "VERIFIED",
  policy: "reuse_key",
};

describe("the words for a refused operation ID", () => {
  it("never advise dropping the ID, switching to another one, or changing the details", () => {
    const texts = [
      conflictDetailsText("K"),
      conflictToolText("K"),
      conflictRefusalText("anything else", "K"),
      inProgressText("K"),
    ];
    for (const text of texts) {
      expect(text).not.toMatch(/leave (it|the operation ID|the ID) out/i);
      expect(text).not.toMatch(/give one operation ID/i);
      expect(text).not.toMatch(/pick another/i);
    }
    // The only advice for the same action: the earlier ID, the earlier details.
    expect(conflictDetailsText("K")).toContain(
      "exactly the earlier details and the same operation ID",
    );
    expect(conflictToolText("K")).toContain("that same tool");
    // A new ID is named only for a separate action.
    for (const text of [conflictDetailsText("K"), conflictToolText("K")]) {
      expect(text).toContain("only for a separate action that you want done as well");
    }
  });

  it("picks the tool text for a reused ID on another tool, and the details text otherwise", () => {
    expect(conflictRefusalText("Operation K already exists for srv/other_tool", "K")).toBe(
      conflictToolText("K"),
    );
    expect(conflictRefusalText("Operation K already exists with different arguments", "K")).toBe(
      conflictDetailsText("K"),
    );
    expect(
      conflictRefusalText("Operation K already exists with different arguments", null),
    ).toContain("this one");
  });
});

describe("an ID reused on another tool is refused as another tool", () => {
  let dir: string;
  let ledger: Ledger;
  let guard: Guard;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "retrysafe-conflict-"));
    ledger = openLedger(join(dir, "ledger.db"));
    guard = createGuard({ ledger, serverId: "srv" });
  });
  afterEach(() => {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const request = (toolName: string, args: Record<string, unknown>): GuardRequest => ({
    operationId: "K",
    toolName,
    args,
    classification,
    dispatch: async () => ({
      kind: "success",
      result: {},
      receipt: null,
    }),
  });

  it("with other arguments and with the same arguments", async () => {
    await guard.execute(request("create_charge", { amount: 500 }));
    for (const args of [{ amount: 500 }, { name: "x" }]) {
      const error = await guard.execute(request("create_customer", args)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RetrySafeError);
      expect((error as RetrySafeError).code).toBe("idempotency_key_conflict");
      expect((error as RetrySafeError).message).toContain("already exists for srv/create_charge");
    }
    // The same tool with other arguments is still the details conflict.
    const details = await guard
      .execute(request("create_charge", { amount: 900 }))
      .catch((e: unknown) => e);
    expect((details as RetrySafeError).message).toContain(
      "already exists with different arguments",
    );
  });
});
