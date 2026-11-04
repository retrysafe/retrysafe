import { describe, expect, it } from "vitest";
import { mapResendResponse } from "../src/index.js";

function reply(status: number, json?: unknown) {
  return { status, headers: {}, text: JSON.stringify(json ?? ""), json };
}
const named = (name: string) => ({ statusCode: 409, name, message: "m" });

describe("Resend answers as outcomes (spec 4.3)", () => {
  it("200 is success with the response's `id` as the receipt", () => {
    expect(mapResendResponse(reply(200, { id: "49a3999c" }))).toMatchObject({
      kind: "success",
      receipt: { field: "id", value: "49a3999c" },
    });
  });

  it("R4-6 a 200 that is not valid JSON, or has no id, is ambiguous: never done", () => {
    const webPage = {
      status: 200,
      headers: {},
      text: "<html>Welcome to the proxy</html>",
      json: undefined,
    };
    for (const answer of [
      mapResendResponse(webPage),
      mapResendResponse(reply(200)),
      mapResendResponse(reply(200, { email_id: "old-name" })),
      mapResendResponse(reply(200, { id: "" })),
      mapResendResponse(reply(200, { id: 7 })),
      mapResendResponse(reply(200, ["49a3999c"])),
      mapResendResponse(reply(200, "ok")),
      mapResendResponse(reply(200, null)),
    ]) {
      expect(answer.kind).toBe("ambiguous");
    }
  });

  it("409 invalid_idempotent_request is a key mismatch", () => {
    expect(mapResendResponse(reply(409, named("invalid_idempotent_request"))).kind).toBe(
      "key_mismatch",
    );
  });

  it("409 concurrent_idempotent_requests is a key still in progress", () => {
    expect(mapResendResponse(reply(409, named("concurrent_idempotent_requests"))).kind).toBe(
      "key_in_progress",
    );
  });

  it("400, 401, 403, 404, 422 and 429 are rejected", () => {
    for (const status of [400, 401, 403, 404, 422, 429]) {
      expect(mapResendResponse(reply(status, { name: "x", message: "m" })).kind).toBe("rejected");
    }
  });

  it("everything else is ambiguous, including an unknown 409 and any 5xx", () => {
    expect(mapResendResponse(reply(409, named("something_else"))).kind).toBe("ambiguous");
    for (const status of [405, 413, 500, 502, 503, 302]) {
      expect(mapResendResponse(reply(status)).kind).toBe("ambiguous");
    }
  });

  it("never repeats Resend's message text, only its error name", () => {
    const body = (name: string) => ({
      statusCode: 409,
      name,
      message: "Your key re_leaked is not valid",
    });
    const answers = [
      mapResendResponse(reply(409, body("invalid_idempotent_request"))),
      mapResendResponse(reply(409, body("concurrent_idempotent_requests"))),
      mapResendResponse(reply(422, body("validation_error"))),
    ];
    for (const answer of answers) {
      expect(JSON.stringify(answer)).not.toContain("re_leaked");
    }
    expect(answers[0]).toMatchObject({
      error: expect.stringContaining("invalid_idempotent_request"),
    });
    expect(answers[2]).toMatchObject({
      kind: "rejected",
      error: expect.stringContaining("validation_error"),
      result: null,
    });
  });
});
