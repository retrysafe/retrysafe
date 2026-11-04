import { describe, expect, it } from "vitest";
import { mapStripeResponse } from "../src/index.js";

function reply(status: number, json?: unknown, headers: Record<string, string> = {}) {
  return { status, headers, text: JSON.stringify(json ?? ""), json };
}
const error = (type: string, code?: string) => ({
  error: { type, message: "m", ...(code ? { code } : {}) },
});
const SECRET_SENTENCE = "Your key sk_test_leaked is not valid";

describe("Stripe answers as outcomes (spec 4.3)", () => {
  it("2xx is success with the response id as the receipt, and the replay header recorded", () => {
    const fresh = mapStripeResponse(reply(200, { id: "re_1" }));
    expect(fresh).toMatchObject({
      kind: "success",
      receipt: { field: "id", value: "re_1" },
      result: { idempotent_replayed: false },
    });
    const replayed = mapStripeResponse(
      reply(200, { id: "re_1" }, { "idempotent-replayed": "true" }),
    );
    expect(replayed).toMatchObject({ kind: "success", result: { idempotent_replayed: true } });
  });

  it("R4-6 a 2xx that is not valid JSON, or has no id, is ambiguous: never done", () => {
    const webPage = {
      status: 200,
      headers: {},
      text: "<html>Welcome to the proxy</html>",
      json: undefined,
    };
    for (const answer of [
      mapStripeResponse(webPage),
      mapStripeResponse(reply(201, {})),
      mapStripeResponse(reply(200)),
      mapStripeResponse(reply(200, { object: "refund" })),
      mapStripeResponse(reply(200, { id: "" })),
      mapStripeResponse(reply(200, { id: 7 })),
      mapStripeResponse(reply(200, ["re_1"])),
      mapStripeResponse(reply(200, "ok")),
      mapStripeResponse(reply(200, null)),
    ]) {
      expect(answer.kind).toBe("ambiguous");
    }
  });

  it("400 idempotency_error is a key mismatch; 409 is a key still in progress", () => {
    expect(mapStripeResponse(reply(400, error("idempotency_error"))).kind).toBe("key_mismatch");
    expect(mapStripeResponse(reply(409, error("invalid_request_error", "lock_timeout"))).kind).toBe(
      "key_in_progress",
    );
  });

  it("401, 429 and other 400s are rejected (Stripe does not store them)", () => {
    for (const status of [401, 429]) {
      expect(mapStripeResponse(reply(status, error("invalid_request_error"))).kind).toBe(
        "rejected",
      );
    }
    expect(mapStripeResponse(reply(400, error("invalid_request_error"))).kind).toBe("rejected");
    expect(mapStripeResponse(reply(400)).kind).toBe("rejected");
    expect(mapStripeResponse(reply(404, error("invalid_request_error"))).kind).toBe("rejected");
  });

  it("500 is ambiguous, and so are other 5xx and anything unexpected", () => {
    for (const status of [500, 502, 503, 504, 302, 100]) {
      expect(mapStripeResponse(reply(status)).kind).toBe("ambiguous");
    }
  });

  it("never repeats Stripe's message text, only its error type and code", () => {
    const body = (type: string, code?: string) => ({
      error: { type, message: SECRET_SENTENCE, ...(code ? { code } : {}) },
    });
    const answers = [
      mapStripeResponse(reply(400, body("idempotency_error"))),
      mapStripeResponse(reply(409, body("invalid_request_error", "lock_timeout"))),
      mapStripeResponse(reply(404, body("invalid_request_error", "resource_missing"))),
      mapStripeResponse(reply(401, body("invalid_request_error"))),
    ];
    for (const answer of answers) {
      expect(JSON.stringify(answer)).not.toContain("sk_test_leaked");
    }
    expect(answers[0]).toMatchObject({ error: expect.stringContaining("idempotency_error") });
    expect(answers[2]).toMatchObject({
      kind: "rejected",
      error: expect.stringContaining("resource_missing"),
      result: null,
    });
  });
});
