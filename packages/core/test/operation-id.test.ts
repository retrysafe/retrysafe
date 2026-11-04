import { describe, expect, it } from "vitest";
import {
  argumentHash,
  compareOperation,
  createOperationIdGenerator,
  isOperationId,
  newOperationId,
} from "../src/operation-id.js";

describe("newOperationId", () => {
  it("produces 26 Crockford base32 characters", () => {
    const id = newOperationId();
    expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(isOperationId(id)).toBe(true);
  });

  it("encodes time zero as ten zeros", () => {
    expect(createOperationIdGenerator(() => 0)().slice(0, 10)).toBe("0000000000");
  });

  it("encodes a known timestamp the same way the ULID spec does", () => {
    // 1469918176385 -> 01ARYZ6S41 (example from the ULID spec).
    expect(createOperationIdGenerator(() => 1469918176385)().slice(0, 10)).toBe("01ARYZ6S41");
  });

  it("sorts by creation time", () => {
    const ids = [1000, 1001, 5000, 99999999999].map((t) => createOperationIdGenerator(() => t)());
    expect([...ids].sort()).toEqual(ids);
  });

  it("is strictly increasing within the same millisecond and when the clock steps back", () => {
    let now = 2_000_000_000_000;
    const next = createOperationIdGenerator(() => now);
    const ids: string[] = [];
    for (let i = 0; i < 1000; i++) ids.push(next());
    now = 1_999_999_999_000;
    ids.push(next());
    now = 2_000_000_000_001;
    ids.push(next());
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("is monotonic with the real clock", () => {
    const ids = Array.from({ length: 5000 }, () => newOperationId());
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(5000);
  });

  it("rejects times outside 48 bits", () => {
    expect(() => createOperationIdGenerator(() => -1)()).toThrow(RangeError);
    expect(() => createOperationIdGenerator(() => 2 ** 48)()).toThrow(RangeError);
  });
});

describe("isOperationId", () => {
  it("accepts ULIDs and rejects everything else", () => {
    expect(isOperationId("01ARYZ6S41TSV4RRFFQ69G5FAV")).toBe(true);
    expect(isOperationId("01ARYZ6S41TSV4RRFFQ69G5FA")).toBe(false);
    expect(isOperationId("01ARYZ6S41TSV4RRFFQ69G5FAVV")).toBe(false);
    expect(isOperationId("01ARYZ6S41TSV4RRFFQ69G5FAU")).toBe(false); // U is not Crockford
    expect(isOperationId("01arYZ6S41TSV4RRFFQ69G5FAV")).toBe(false); // lowercase
    expect(isOperationId("81ARYZ6S41TSV4RRFFQ69G5FAV")).toBe(false); // overflows 128 bits
    expect(isOperationId(42)).toBe(false);
    expect(isOperationId(undefined)).toBe(false);
  });
});

describe("argumentHash", () => {
  it("is a sha256 hex digest", () => {
    expect(argumentHash({})).toBe(
      "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
    );
  });

  it("does not depend on key order, at any depth", () => {
    expect(argumentHash({ a: 1, b: { c: 2, d: [1, { e: 1, f: 2 }] } })).toBe(
      argumentHash({ b: { d: [1, { f: 2, e: 1 }], c: 2 }, a: 1 }),
    );
  });

  it("changes when a value changes", () => {
    expect(argumentHash({ amount: 100 })).not.toBe(argumentHash({ amount: 101 }));
    expect(argumentHash({ amount: 100 })).not.toBe(argumentHash({ amount: "100" }));
  });

  it("treats 1.0 and 1 as the same number", () => {
    expect(argumentHash({ amount: 1.0 })).toBe(argumentHash({ amount: 1 }));
  });
});

describe("compareOperation", () => {
  it("calls an equal hash a continuation and a different hash a mismatch", () => {
    const a = argumentHash({ amount: 100 });
    const b = argumentHash({ amount: 200 });
    expect(compareOperation(a, a)).toBe("continuation");
    expect(compareOperation(a, b)).toBe("mismatch");
  });
});
