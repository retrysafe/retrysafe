import { describe, expect, it } from "vitest";
import {
  classifyFetchFailure,
  defaultOutcomeForStatus,
  describeProviderCodes,
  dispatchHttp,
  type FetchLike,
  plainProviderCode,
  readSuccessBody,
  redact,
  redactOutcome,
  sendHttp,
} from "../src/index.js";
import { listen, sendJson } from "./support/http.js";

function failing(code: string, name = "TypeError"): FetchLike {
  return () => {
    const cause = Object.assign(new Error(code), { code });
    const error = new Error("fetch failed", { cause });
    error.name = name;
    return Promise.reject(error);
  };
}

const map = (response: Parameters<typeof defaultOutcomeForStatus>[0]) =>
  response.status === 200
    ? ({ kind: "success", result: response.json, receipt: null } as const)
    : defaultOutcomeForStatus(response);

describe("HTTP outcomes", () => {
  it("connection refused is not_sent: nothing left this machine", async () => {
    const server = await listen((_req, res) => {
      res.end();
    });
    const url = server.url;
    await server.close();
    const outcome = await dispatchHttp({ method: "POST", url, body: "{}" }, map, {
      timeoutMs: 2000,
    });
    expect(outcome.kind).toBe("not_sent");
  });

  it.each(["ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT", "ENETUNREACH"])(
    "%s is not_sent",
    async (code) => {
      const outcome = await dispatchHttp({ method: "POST", url: "http://x.test/" }, map, {
        fetch: failing(code),
      });
      expect(outcome.kind).toBe("not_sent");
    },
  );

  it("an address that cannot be parsed is not_sent", async () => {
    const outcome = await dispatchHttp({ method: "GET", url: "not a url" }, map);
    expect(outcome.kind).toBe("not_sent");
  });

  it("a connection reset after sending is ambiguous", async () => {
    const server = await listen((req) => {
      req.socket.destroy();
    });
    const outcome = await dispatchHttp({ method: "POST", url: server.url, body: "{}" }, map, {
      timeoutMs: 2000,
    });
    await server.close();
    expect(outcome.kind).toBe("ambiguous");
  });

  it("a timeout after sending is ambiguous", async () => {
    const server = await listen(() => new Promise(() => {}));
    const outcome = await dispatchHttp({ method: "POST", url: server.url, body: "{}" }, map, {
      timeoutMs: 150,
    });
    await server.close();
    expect(outcome).toMatchObject({ kind: "ambiguous" });
  });

  it("a body cut short after the status line is ambiguous", async () => {
    const server = await listen((_req, res) => {
      res.writeHead(200, { "content-length": "100" });
      res.write("{");
      setTimeout(() => res.destroy(), 20);
    });
    const attempt = await sendHttp({ method: "GET", url: server.url }, { timeoutMs: 2000 });
    await server.close();
    expect(attempt.kind).toBe("ambiguous");
  });

  it("a 5xx and an unexpected status are ambiguous; 200 reaches the caller's mapping", async () => {
    const server = await listen((req, res) => {
      const status = Number(req.url?.slice(1));
      sendJson(res, status, { ok: status === 200 });
    });
    const at = (status: number) =>
      dispatchHttp({ method: "GET", url: `${server.url}/${status}` }, map, { timeoutMs: 2000 });
    expect((await at(503)).kind).toBe("ambiguous");
    expect((await at(500)).kind).toBe("ambiguous");
    expect((await at(302)).kind).toBe("ambiguous");
    expect((await at(200)).kind).toBe("success");
    await server.close();
  });

  it("a mapper that throws is ambiguous", async () => {
    const server = await listen((_req, res) => sendJson(res, 200, {}));
    const outcome = await dispatchHttp(
      { method: "GET", url: server.url },
      () => {
        throw new Error("bad");
      },
      { timeoutMs: 2000 },
    );
    await server.close();
    expect(outcome.kind).toBe("ambiguous");
  });

  it("removes secrets from error text", () => {
    expect(redact("key sk_test_abc leaked", ["sk_test_abc"])).toBe("key [redacted] leaked");
    const attempt = classifyFetchFailure(new Error("boom sk_test_abc"), ["sk_test_abc"]);
    expect(JSON.stringify(attempt)).not.toContain("sk_test_abc");
  });
});

describe("provider error text", () => {
  it("keeps a provider's error code only when it is short and plain", () => {
    expect(plainProviderCode("idempotency_error")).toBe("idempotency_error");
    expect(plainProviderCode("resource_missing")).toBe("resource_missing");
    expect(plainProviderCode("a sentence with spaces")).toBeUndefined();
    expect(plainProviderCode("x".repeat(65))).toBeUndefined();
    expect(plainProviderCode(42)).toBeUndefined();
    expect(plainProviderCode(undefined)).toBeUndefined();
  });

  it("describes codes in our own words and never the message", () => {
    expect(
      describeProviderCodes([
        ["error type", "invalid_request_error"],
        ["code", "resource_missing"],
      ]),
    ).toBe("error type invalid_request_error, code resource_missing");
    expect(describeProviderCodes([["error type", "bad sentence here"]])).toBe(
      "no error code given",
    );
  });

  it("redacts a secret from every outcome's error and drops a rejection's raw body", () => {
    const secrets = ["sk_test_secret"];
    expect(
      redactOutcome({ kind: "rejected", error: "no sk_test_secret", result: { a: 1 } }, secrets),
    ).toEqual({ kind: "rejected", error: "no [redacted]", result: null });
    for (const kind of ["not_sent", "key_mismatch", "key_in_progress", "ambiguous"] as const) {
      expect(redactOutcome({ kind, error: "x sk_test_secret y" }, secrets)).toEqual({
        kind,
        error: "x [redacted] y",
      });
    }
  });

  it("dispatchHttp redacts a code that echoes the key", async () => {
    const outcome = await dispatchHttp(
      { method: "POST", url: "http://x.test/" },
      () => ({ kind: "ambiguous", error: "code sk_test_secret" }),
      {
        secrets: ["sk_test_secret"],
        fetch: async () => new Response("{}", { status: 200 }),
      },
    );
    expect(outcome).toEqual({ kind: "ambiguous", error: "code [redacted]" });
  });
});

describe("R4-6 a success answer must be proof", () => {
  const answer = (json: unknown, status = 200) => ({
    status,
    headers: {},
    text: json === undefined ? "<html>proxy</html>" : JSON.stringify(json),
    json,
  });

  it("accepts a JSON object with a non-empty text id, and hands back the body and the receipt", () => {
    const checked = readSuccessBody(answer({ id: "re_1", amount: 5 }), "Stripe");
    expect(checked).toEqual({ ok: true, body: { id: "re_1", amount: 5 }, receipt: "re_1" });
    expect(readSuccessBody(answer({ ref: "r9" }), "Acme", "ref")).toMatchObject({
      ok: true,
      receipt: "r9",
    });
  });

  it.each([
    ["a web page", undefined],
    ["null", null],
    ["a list", ["re_1"]],
    ["a string", "ok"],
    ["an object with no id", { object: "refund" }],
    ["an empty id", { id: "" }],
    ["a number id", { id: 7 }],
  ])("%s is ambiguous, never done", (_name, json) => {
    const checked = readSuccessBody(answer(json), "Stripe");
    expect(checked.ok).toBe(false);
    if (!checked.ok) {
      expect(checked.outcome.kind).toBe("ambiguous");
      expect(JSON.stringify(checked.outcome)).toContain("does not show that the action happened");
    }
  });
});
