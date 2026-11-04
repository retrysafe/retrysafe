import { describe, expect, it } from "vitest";
import { CARRIER_META_KEY, declaredCarrierArgument } from "../src/common.js";

describe("the carrier a tool declares in tools/list", () => {
  it("uses the key the hardened server kit writes", () => {
    expect(CARRIER_META_KEY).toBe("com.retrysafe/carrier");
  });

  it("reads arg:<name> with a plain name and nothing else", () => {
    const declared = (value: unknown) =>
      declaredCarrierArgument({ _meta: { [CARRIER_META_KEY]: value } });
    expect(declared("arg:operation_id")).toBe("operation_id");
    expect(declared("arg:idempotency-key.v2")).toBe("idempotency-key.v2");
    for (const bad of [
      "meta",
      "arg:",
      "arg:a b",
      "arg:a\nb",
      "ARG:x",
      7,
      null,
      ["arg:x"],
      `arg:${"x".repeat(65)}`,
    ]) {
      expect(declared(bad), String(bad)).toBeUndefined();
    }
    expect(declaredCarrierArgument({})).toBeUndefined();
    expect(declaredCarrierArgument({ _meta: "arg:x" })).toBeUndefined();
  });
});
