import { describe, expect, it } from "vitest";
import {
  MAX_OPERATION_ID_LENGTH,
  type OperationIdReading,
  readOperationId,
} from "../src/read-operation-id.js";
import {
  FIRST_CALL_ID_ADVICE,
  operationIdRefusalData,
  operationIdRefusalText,
  refundOperationIdRequiredText,
} from "../src/refusal.js";

const OWN = "com.retrysafe/operation";

function meta(own: unknown, key: unknown): Record<string, unknown> {
  return {
    ...(own === undefined ? {} : { [OWN]: { id: own, attempt: 1 } }),
    ...(key === undefined ? {} : { idempotencyKey: key }),
  };
}

describe("readOperationId: named cases", () => {
  const long = "x".repeat(MAX_OPERATION_ID_LENGTH);
  const cases: Array<[string, Parameters<typeof readOperationId>[0], OperationIdReading]> = [
    ["nothing anywhere", { meta: {} }, { kind: "none" }],
    [
      "empty and null count as absent",
      { argument: { name: "a", value: "" }, meta: meta(null, "") },
      { kind: "none" },
    ],
    [
      "argument only",
      { argument: { name: "a", value: "K" }, meta: {} },
      { kind: "id", operationId: "K" },
    ],
    ["own meta key only", { meta: meta("K", undefined) }, { kind: "id", operationId: "K" }],
    ["idempotencyKey only", { meta: meta(undefined, "K") }, { kind: "id", operationId: "K" }],
    [
      "the same ID in all three places",
      { argument: { name: "a", value: "K" }, meta: meta("K", "K") },
      { kind: "id", operationId: "K" },
    ],
    ["the longest allowed ID", { meta: meta(undefined, long) }, { kind: "id", operationId: long }],
    [
      "a number in the argument",
      { argument: { name: "a", value: 5 }, meta: {} },
      { kind: "refused", reason: "not_text", givenIds: [5] },
    ],
    [
      "a number in idempotencyKey",
      { meta: meta(undefined, 5) },
      { kind: "refused", reason: "not_text", givenIds: [5] },
    ],
    [
      "a number as the own meta id",
      { meta: meta(5, undefined) },
      { kind: "refused", reason: "not_text", givenIds: [5] },
    ],
    [
      "true in idempotencyKey",
      { meta: meta(undefined, true) },
      { kind: "refused", reason: "not_text", givenIds: [true] },
    ],
    [
      "false in the argument",
      { argument: { name: "a", value: false }, meta: {} },
      { kind: "refused", reason: "not_text", givenIds: [false] },
    ],
    [
      "an object in the argument",
      { argument: { name: "a", value: { id: "K" } }, meta: {} },
      { kind: "refused", reason: "not_text", givenIds: [{ id: "K" }] },
    ],
    [
      "a list in idempotencyKey",
      { meta: meta(undefined, ["K"]) },
      { kind: "refused", reason: "not_text", givenIds: [["K"]] },
    ],
    [
      "a number next to the same text",
      { argument: { name: "a", value: "5" }, meta: meta(undefined, 5) },
      { kind: "refused", reason: "not_text", givenIds: ["5", 5] },
    ],
    [
      "a non-text own meta key that is not an object",
      { meta: { [OWN]: 5 } },
      { kind: "refused", reason: "not_text", givenIds: [5] },
    ],
    ["text as the own meta key itself", { meta: { [OWN]: "K" } }, { kind: "id", operationId: "K" }],
    [
      "argument and idempotencyKey differ",
      { argument: { name: "a", value: "K" }, meta: meta(undefined, "J") },
      { kind: "refused", reason: "different_ids", givenIds: ["K", "J"] },
    ],
    [
      "argument and own key differ",
      { argument: { name: "a", value: "K" }, meta: meta("J", undefined) },
      { kind: "refused", reason: "different_ids", givenIds: ["K", "J"] },
    ],
    [
      "the two meta keys differ",
      { meta: meta("L", "J") },
      { kind: "refused", reason: "different_ids", givenIds: ["L", "J"] },
    ],
    [
      "three different IDs",
      { argument: { name: "a", value: "K" }, meta: meta("L", "J") },
      { kind: "refused", reason: "different_ids", givenIds: ["K", "L", "J"] },
    ],
    [
      "two IDs, one badly formed",
      { argument: { name: "a", value: "K 2" }, meta: meta(undefined, "K") },
      { kind: "refused", reason: "different_ids", givenIds: ["K 2", "K"] },
    ],
    [
      "an ID with a space",
      { argument: { name: "a", value: "K 2" }, meta: {} },
      { kind: "refused", reason: "bad_format", givenIds: ["K 2"] },
    ],
    [
      "only spaces",
      { meta: meta(undefined, "   ") },
      { kind: "refused", reason: "bad_format", givenIds: ["   "] },
    ],
    [
      "one character too long",
      { meta: meta(undefined, `${long}x`) },
      { kind: "refused", reason: "bad_format", givenIds: [`${long}x`] },
    ],
    [
      "a character that is not visible ASCII",
      { meta: meta(undefined, "Ké") },
      { kind: "refused", reason: "bad_format", givenIds: ["Ké"] },
    ],
    [
      "a control character",
      { meta: meta(undefined, "K\n") },
      { kind: "refused", reason: "bad_format", givenIds: ["K\n"] },
    ],
  ];
  for (const [name, sources, expected] of cases) {
    it(name, () => {
      expect(readOperationId(sources)).toEqual(expected);
    });
  }
});

describe("readOperationId: every combination of values in the three places", () => {
  const values: unknown[] = [undefined, null, "", "K", "J", 5, true, {}, "K 2"];
  const absent = (v: unknown) => v === undefined || v === null || v === "";
  const wellFormed = (v: string) => /^[\x21-\x7e]{1,255}$/.test(v);

  /** The rules written out a second time, plainly, to check the reader against. */
  function oracle(places: unknown[]): OperationIdReading {
    const given: unknown[] = [];
    for (const v of places) if (!absent(v) && !given.includes(v)) given.push(v);
    if (given.some((v) => typeof v !== "string")) {
      return { kind: "refused", reason: "not_text", givenIds: given };
    }
    if (given.length > 1) return { kind: "refused", reason: "different_ids", givenIds: given };
    if (given.length === 0) return { kind: "none" };
    const only = given[0] as string;
    return wellFormed(only)
      ? { kind: "id", operationId: only }
      : { kind: "refused", reason: "bad_format", givenIds: given };
  }

  it("matches the rules for every combination, with and without an argument (810 in all)", () => {
    let checked = 0;
    for (const withArgument of [true, false]) {
      for (const arg of withArgument ? values : [undefined]) {
        for (const own of values) {
          for (const key of values) {
            const sources = {
              ...(withArgument ? { argument: { name: "operation_id", value: arg } } : {}),
              meta: meta(own, key),
            };
            const places = withArgument ? [arg, own, key] : [own, key];
            expect(readOperationId(sources), JSON.stringify(sources)).toEqual(oracle(places));
            checked++;
          }
        }
      }
    }
    expect(checked).toBe(values.length ** 3 + values.length ** 2);
  });
});

describe("the words and data of an operation-ID refusal", () => {
  for (const reason of ["not_text", "different_ids", "bad_format"] as const) {
    it(`${reason}: says which ID to send, warns against dropping or switching, prints ops list`, () => {
      const text = operationIdRefusalText(reason, "retrysafe ops list --ledger /tmp/x.db");
      expect(text).toContain("Nothing was sent");
      expect(text).toContain(
        "Send the operation ID that was used before for this action, as text, in every place where you give an operation ID, with exactly the earlier details.",
      );
      expect(text).toContain(
        "Do not drop it, switch to another ID or change the details: that could make the action run twice.",
      );
      expect(text).toContain("\n  retrysafe ops list --ledger /tmp/x.db\n");
      expect(text).toContain("Use a new operation ID only for a separate action");
      expect(text).not.toMatch(/must be a string|send the same (operation )?ID/i);
    });
  }

  it("names no given ID as the operation ID", () => {
    expect(
      operationIdRefusalData({ kind: "refused", reason: "different_ids", givenIds: ["K", "J"] }),
    ).toEqual({
      code: "idempotency_key_conflict",
      reason: "different_ids",
      operation_id: null,
      given_ids: ["K", "J"],
    });
  });

  it("adds the first-call sentence to a bad-format refusal only, after the earlier-ID advice", () => {
    const earlier = "Send the operation ID that was used before for this action";
    const bad = operationIdRefusalText("bad_format", "retrysafe ops list");
    expect(FIRST_CALL_ID_ADVICE).toBe(
      "If this is the first time you send this action, send a well-formed operation ID (1 to 255 visible characters, no spaces), or none.",
    );
    expect(bad).toContain(FIRST_CALL_ID_ADVICE);
    expect(bad.indexOf(earlier)).toBeLessThan(bad.indexOf(FIRST_CALL_ID_ADVICE));
    for (const reason of ["not_text", "different_ids"] as const) {
      expect(operationIdRefusalText(reason, "retrysafe ops list")).not.toContain(
        FIRST_CALL_ID_ADVICE,
      );
    }
  });
});

describe("the words for a refund with no operation ID", () => {
  it("sends the caller to the ID used before first, prints the ops list command, and names a new ID last", () => {
    const text = refundOperationIdRequiredText("retrysafe ops list --ledger /tmp/x.db");
    expect(text).toBe(
      [
        "A refund needs an operation_id: a name for this one refund. No refund was made and nothing was sent. If you sent this refund before, send it again with the operation ID you used then, as text, with exactly the same details. If you do not know it, check before sending:",
        "  retrysafe ops list --ledger /tmp/x.db",
        "Only if this is a refund you have never asked for before, choose a new operation ID and use that same ID on every retry.",
      ].join("\n"),
    );
  });
});
