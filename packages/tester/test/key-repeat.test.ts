/**
 * The shared list of repeat-key names, and the split of a same-key repeat at a provider the scan
 * does not model out of the repeats it counts (Review SW-R, finding 1). Permanent tests.
 *
 * KEY-REPEAT-U1  one list: every documented header and body field is read as the key.
 * KEY-REPEAT-U2  the generic stand-in records the key from a header or a body field, and marks
 *                nothing as unmodelled unless the observer is told to.
 * KEY-REPEAT-U3  sameKeyRepeats: same key at an unmodelled host only; different, missing or
 *                profiled keys return undefined.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  findRepeatKey,
  GENERIC_PROFILE,
  HttpFakeObserver,
  HttpFakeProvider,
  IDEMPOTENCY_KEY_HEADERS,
  type ObservedEffect,
  STRIPE_PROFILE,
  sameKeyRepeats,
} from "../src/index.ts";

describe("KEY-REPEAT-U1: one list of key names", () => {
  it("reads every listed header, including PayPal-Request-Id", () => {
    expect(IDEMPOTENCY_KEY_HEADERS).toContain("paypal-request-id");
    expect(IDEMPOTENCY_KEY_HEADERS).toContain("idempotency-key");
    for (const name of IDEMPOTENCY_KEY_HEADERS) {
      expect(findRepeatKey({ [name]: "k1" }, undefined, undefined)).toBe("k1");
    }
  });

  it("reads body and form fields, and nothing that is only a trace id", () => {
    expect(findRepeatKey({}, { idempotency_key: "b1" }, undefined)).toBe("b1");
    expect(findRepeatKey({}, { idempotencyKey: "b2" }, undefined)).toBe("b2");
    expect(findRepeatKey({}, { "Idempotency-Key": "b3" }, undefined)).toBe("b3");
    expect(findRepeatKey({}, { customerTransactionId: "w1" }, undefined)).toBe("w1");
    expect(findRepeatKey({}, undefined, new URLSearchParams("idempotency_key=f1"))).toBe("f1");
    expect(findRepeatKey({ "x-request-id": "trace" }, { request_id: "t" }, undefined)).toBeNull();
    expect(findRepeatKey({}, { idempotency_key: "" }, undefined)).toBeNull();
  });

  it("a profile's own header comes first", () => {
    expect(
      findRepeatKey({ "x-own": "own", "idempotency-key": "std" }, undefined, undefined, ["x-own"]),
    ).toBe("own");
  });
});

const open: HttpFakeProvider[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((f) => f.close()));
});

describe("KEY-REPEAT-U2: the stand-in records the key and the profile", () => {
  it("records a body-field key and the profile name; unmodelled only when asked", async () => {
    const fake = new HttpFakeProvider({ profile: GENERIC_PROFILE });
    open.push(fake);
    const url = await fake.listen();
    for (const n of [1, 2]) {
      await fetch(`${url}/v2/payments`, {
        method: "POST",
        headers: { "content-type": "application/json", host: "connect.squareup.com" },
        body: JSON.stringify({ idempotency_key: "same", n }),
      });
    }
    const effects = fake.effects();
    expect(effects.map((e) => e.idempotencyKey)).toEqual(["same", "same"]);
    expect(effects.every((e) => e.profile === "generic")).toBe(true);
    const plain = new HttpFakeObserver(() => fake.effects());
    expect((await plain.effects("t")).some((e) => e.keyUnmodelled === true)).toBe(false);
    const flagged = new HttpFakeObserver(
      () => fake.effects(),
      () => true,
      () => true,
      (e) => e.profile === "generic",
    );
    expect((await flagged.effects("t")).every((e) => e.keyUnmodelled === true)).toBe(true);
  });

  it("a profile with its own idempotency keeps replaying: one effect, not two", async () => {
    const fake = new HttpFakeProvider({ profile: STRIPE_PROFILE });
    open.push(fake);
    const url = await fake.listen();
    for (let i = 0; i < 2; i += 1) {
      await fetch(`${url}/v1/charges`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "k" },
        body: JSON.stringify({ a: 1 }),
      });
    }
    expect(fake.effects()).toHaveLength(1);
  });
});

function effect(over: Partial<ObservedEffect> & { id: string }): ObservedEffect {
  return {
    operation: "t",
    idempotencyKey: "k",
    host: "api.gocardless.com",
    method: "POST",
    path: "/payments",
    keyUnmodelled: true,
    ...over,
  };
}

describe("KEY-REPEAT-U3: which repeats are split out", () => {
  it("the same key both times at an unmodelled host: split out, naming the request", () => {
    const r = sameKeyRepeats([effect({ id: "1" }), effect({ id: "2" })]);
    expect(r).toEqual([
      { host: "api.gocardless.com", method: "POST", path: "/payments", count: 2 },
    ]);
  });

  it("different keys, no key or a profiled host: not split out", () => {
    expect(
      sameKeyRepeats([effect({ id: "1" }), effect({ id: "2", idempotencyKey: "j" })]),
    ).toBeUndefined();
    expect(
      sameKeyRepeats([
        effect({ id: "1", idempotencyKey: null }),
        effect({ id: "2", idempotencyKey: null }),
      ]),
    ).toBeUndefined();
    expect(
      sameKeyRepeats([effect({ id: "1" }), effect({ id: "2", idempotencyKey: null })]),
    ).toBeUndefined();
    const profiled = { keyUnmodelled: false };
    expect(
      sameKeyRepeats([effect({ id: "1", ...profiled }), effect({ id: "2", ...profiled })]),
    ).toBeUndefined();
  });

  it("one repeated request that does not qualify keeps the whole repeat counted", () => {
    expect(
      sameKeyRepeats([
        effect({ id: "1" }),
        effect({ id: "2" }),
        effect({ id: "3", path: "/mandates", idempotencyKey: "x" }),
        effect({ id: "4", path: "/mandates", idempotencyKey: "y" }),
      ]),
    ).toBeUndefined();
  });

  it("no repeated request at all is not split out", () => {
    expect(sameKeyRepeats([effect({ id: "1" })])).toBeUndefined();
    expect(
      sameKeyRepeats([effect({ id: "1" }), effect({ id: "2", path: "/other" })]),
    ).toBeUndefined();
  });
});

describe("KEY-REPEAT-U4: the observer says whether the provider has repeat protection", () => {
  it("a profile with idempotency rules is honoured, one without is not, the generic one is not known", async () => {
    const sent = async (profile: typeof STRIPE_PROFILE) => {
      const fake = new HttpFakeProvider({ profile });
      const url = await fake.listen();
      try {
        await fetch(`${url}/v1/charges`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-wrong-name": "k1" },
          body: "{}",
        });
        return await new HttpFakeObserver(() => fake.effects()).recorded();
      } finally {
        await fake.close();
      }
    };
    const { idempotency: _dropped, ...rest } = STRIPE_PROFILE;
    const plain: typeof STRIPE_PROFILE = { ...rest, name: "plain" } as typeof STRIPE_PROFILE;
    expect((await sent(STRIPE_PROFILE))[0]?.keyHonoured).toBe(true);
    expect((await sent(GENERIC_PROFILE))[0]?.keyHonoured).toBeUndefined();
    expect((await sent(plain))[0]?.keyHonoured).toBe(false);
  });
});
