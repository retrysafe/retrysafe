import { describe, expect, it } from "vitest";
import { canonicalJson } from "../src/canonical-json.js";

describe("canonicalJson", () => {
  it("sorts object keys and drops whitespace", () => {
    expect(canonicalJson({ b: 1, a: 2, c: { z: true, y: null } })).toBe(
      '{"a":2,"b":1,"c":{"y":null,"z":true}}',
    );
  });

  it("keeps array order and sorts keys of objects inside arrays", () => {
    expect(canonicalJson([3, { b: 1, a: 2 }, [2, 1]])).toBe('[3,{"a":2,"b":1},[2,1]]');
  });

  it("sorts keys by UTF-16 code units, not code points", () => {
    // U+1F600 is the surrogate pair D83D DE00, which sorts before U+FF5E.
    expect(canonicalJson({ "～": 1, "\u{1f600}": 2 })).toBe('{"\u{1f600}":2,"～":1}');
    expect(canonicalJson({ b: 1, B: 2, "10": 3, "9": 4 })).toBe('{"10":3,"9":4,"B":2,"b":1}');
  });

  it("escapes strings like JSON and leaves unicode alone", () => {
    expect(canonicalJson('a"b\\c\n\u0001é€')).toBe('"a\\"b\\\\c\\n\\u0001é€"');
    expect(canonicalJson({ ключ: "значение" })).toBe('{"ключ":"значение"}');
  });

  it("serialises numbers the ECMAScript way", () => {
    expect(canonicalJson(1.0)).toBe("1");
    expect(canonicalJson(1.5)).toBe("1.5");
    expect(canonicalJson(1e21)).toBe("1e+21");
    expect(canonicalJson(1e-7)).toBe("1e-7");
    expect(canonicalJson(123456789012345680000)).toBe("123456789012345680000");
    expect(canonicalJson(-0)).toBe("0");
    expect(canonicalJson([0, -0])).toBe("[0,0]");
  });

  it("serialises primitives", () => {
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson(true)).toBe("true");
    expect(canonicalJson(false)).toBe("false");
    expect(canonicalJson("")).toBe('""');
    expect(canonicalJson({})).toBe("{}");
    expect(canonicalJson([])).toBe("[]");
  });

  it("rejects non-finite numbers", () => {
    expect(() => canonicalJson(Number.NaN)).toThrow(TypeError);
    expect(() => canonicalJson(Number.POSITIVE_INFINITY)).toThrow(TypeError);
    expect(() => canonicalJson({ a: Number.NEGATIVE_INFINITY })).toThrow(/\$\.a/);
  });

  it("rejects bigint, functions, symbols and undefined", () => {
    expect(() => canonicalJson(10n)).toThrow(TypeError);
    expect(() => canonicalJson(() => 1)).toThrow(TypeError);
    expect(() => canonicalJson(Symbol("x"))).toThrow(TypeError);
    expect(() => canonicalJson(undefined)).toThrow(TypeError);
    expect(() => canonicalJson({ a: undefined })).toThrow(/\$\.a/);
    expect(() => canonicalJson([1, undefined])).toThrow(/\$\[1\]/);
    expect(() => canonicalJson({ a: { b: () => 1 } })).toThrow(/\$\.a\.b/);
  });

  it("rejects values JSON cannot represent faithfully", () => {
    expect(() => canonicalJson(new Date())).toThrow(TypeError);
    expect(() => canonicalJson(new Map())).toThrow(TypeError);
    // biome-ignore lint/suspicious/noSparseArray: the hole is the point of the test
    expect(() => canonicalJson([1, , 3])).toThrow(TypeError);
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(() => canonicalJson(loop)).toThrow(/circular/);
  });

  it("allows the same object twice when it is not a cycle", () => {
    const shared = { a: 1 };
    expect(canonicalJson([shared, shared])).toBe('[{"a":1},{"a":1}]');
  });
});
