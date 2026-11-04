import { describe, expect, it } from "vitest";
import {
  createFakeClient,
  createFakeServer,
  FakeProvider,
  FakeTransportError,
  type FaultRule,
  Latch,
  PROVIDER_ERRORS,
} from "../src/index.ts";
import { CHARGE, EMAIL, expectKind, rpc } from "./helpers.ts";

const NOW = new Date("2026-10-11T12:00:00.000Z");

function setup(faults: readonly FaultRule[] = [], keyed = false) {
  const provider = new FakeProvider(keyed ? { defaultOperation: { idempotency: "keyed" } } : {});
  const server = createFakeServer({ provider, faults });
  const client = createFakeClient(server, { clock: () => NOW });
  return { provider, server, client };
}

describe("fake client: outcome mapping", () => {
  it("maps success to success with a receipt holding the provider object id", async () => {
    const { client, provider } = setup();
    const outcome = expectKind(await client.callTool("create_charge", CHARGE, { a: 1 }), "success");
    const id = provider.effects()[0]?.id;
    expect(outcome.receipt).toEqual({ field: "id", value: id, observedAt: NOW.toISOString() });
    expect(client.requests[0]?.params?._meta).toEqual({ a: 1 });
  });

  it("always sends _meta, defaulting to an empty object", async () => {
    const { client, server } = setup();
    await client.callTool("create_charge", CHARGE);
    expect(server.calls[0]?.meta).toEqual({});
  });

  it("maps a missing object, bad params and unknown tools to rejected", async () => {
    const { client } = setup();
    expectKind(await client.callTool("get_charge", { id: "nope" }), "rejected");
    expectKind(await client.callTool("create_charge", { currency: "usd" }), "rejected");
    expectKind(await client.callTool("no_such_tool", {}), "rejected");
  });

  it("maps provider key mismatch and in-progress to their own kinds", async () => {
    const latch = new Latch();
    const held = setup(
      [{ tool: "create_charge", call: 1, fault: { kind: "hold-before-commit", latch } }],
      true,
    );
    const first = held.client.callTool("create_charge", { ...CHARGE, idempotency_key: "k" });
    await latch.whenWaiting(1);
    const concurrent = expectKind(
      await held.client.callTool("create_charge", { ...CHARGE, idempotency_key: "k" }),
      "key_in_progress",
    );
    expect(concurrent.error).toContain(PROVIDER_ERRORS.stripe.inProgress.code);
    latch.release();
    expectKind(await first, "success");

    const mismatch = await held.client.callTool("create_charge", {
      ...CHARGE,
      amount: 1,
      idempotency_key: "k",
    });
    expectKind(mismatch, "key_mismatch");
  });

  it("returns the replayed original on the same key and arguments", async () => {
    const { client, provider } = setup([], true);
    const a = expectKind(
      await client.callTool("create_charge", { ...CHARGE, idempotency_key: "k" }),
      "success",
    );
    const b = expectKind(
      await client.callTool("create_charge", { ...CHARGE, idempotency_key: "k" }),
      "success",
    );
    expect(b.receipt?.value).toBe(a.receipt?.value);
    expect(provider.count("create_charge")).toBe(1);
  });
});

describe("fault: fail-before-dispatch", () => {
  it("reaches neither the server nor the provider, and maps to not_sent", async () => {
    const { client, server, provider } = setup([
      { tool: "create_charge", call: 1, fault: { kind: "fail-before-dispatch" } },
    ]);
    const outcome = expectKind(await client.callTool("create_charge", CHARGE), "not_sent");
    expect(outcome.error).toContain("fail-before-dispatch");
    expect(server.calls).toHaveLength(0);
    expect(server.attempts("create_charge")).toBe(1);
    expect(provider.count()).toBe(0);
    // The next attempt is call number 2 and goes through.
    expectKind(await client.callTool("create_charge", CHARGE), "success");
    expect(provider.count()).toBe(1);
  });

  it("rejects at the server with a FakeTransportError of kind not_sent", async () => {
    const { server } = setup([
      { tool: "create_charge", call: 1, fault: { kind: "fail-before-dispatch" } },
    ]);
    const error = await rpc(server, "tools/call", {
      name: "create_charge",
      arguments: CHARGE,
      _meta: {},
    }).catch((e) => e);
    expect(error).toBeInstanceOf(FakeTransportError);
    expect(error.kind).toBe("not_sent");
  });
});

describe("fault: commit-then-drop", () => {
  it("commits, then the response never arrives: ambiguous", async () => {
    const { client, provider, server } = setup([
      { tool: "create_charge", call: 1, fault: { kind: "commit-then-drop" } },
    ]);
    expectKind(await client.callTool("create_charge", CHARGE), "ambiguous");
    expect(provider.count("create_charge")).toBe(1);
    expect(server.calls).toHaveLength(1);
    // A blind second call is a duplicate on a provider without idempotency.
    expectKind(await client.callTool("create_charge", CHARGE), "success");
    expect(provider.count("create_charge")).toBe(2);
  });

  it("is selected by tool and call number only", async () => {
    const { client, provider } = setup([
      { tool: "create_charge", call: [2, 3], fault: { kind: "commit-then-drop" } },
    ]);
    expectKind(await client.callTool("create_charge", CHARGE), "success");
    expectKind(await client.callTool("create_charge", CHARGE), "ambiguous");
    expectKind(await client.callTool("create_charge", CHARGE), "ambiguous");
    expectKind(await client.callTool("create_charge", CHARGE), "success");
    expectKind(await client.callTool("send_email", EMAIL), "success");
    expect(provider.count("create_charge")).toBe(4);
  });

  it("with a keyed provider, replay after the drop recovers the original", async () => {
    const { client, provider } = setup(
      [{ tool: "create_charge", call: 1, fault: { kind: "commit-then-drop" } }],
      true,
    );
    const args = { ...CHARGE, idempotency_key: "k" };
    expectKind(await client.callTool("create_charge", args), "ambiguous");
    const replay = expectKind(await client.callTool("create_charge", args), "success");
    expect(replay.receipt?.value).toBe(provider.effects()[0]?.id);
    expect(provider.count("create_charge")).toBe(1);
  });
});

describe("fault: timeout-after-commit", () => {
  it("commits, withholds the response past the client timeout, then delivers it late", async () => {
    const { client, provider, server } = setup([
      { tool: "create_charge", call: 1, fault: { kind: "timeout-after-commit" } },
    ]);
    const outcome = expectKind(await client.callTool("create_charge", CHARGE), "ambiguous");
    expect(outcome.error).toContain("timeout");
    expect(provider.count()).toBe(1);
    expect(server.lateResponseCount).toBe(1);
    expect(server.releaseLateResponses()).toBe(1);
    expect(server.lateResponseCount).toBe(0);
  });

  it("honors an explicit timeout promise too", async () => {
    const latch = new Latch();
    const { client } = setup([
      { tool: "create_charge", call: 1, fault: { kind: "hold-before-commit", latch } },
    ]);
    let expire: () => void = () => {};
    const timeout = new Promise<void>((resolve) => {
      expire = resolve;
    });
    const pending = client.callTool("create_charge", CHARGE, {}, { timeout });
    await latch.whenWaiting(1);
    expire();
    expectKind(await pending, "ambiguous");
    latch.release();
  });
});

describe("fault: reject-before-commit", () => {
  it("returns positive evidence nothing committed: rejected", async () => {
    const { client, provider } = setup([
      {
        tool: "send_email",
        call: 1,
        fault: {
          kind: "reject-before-commit",
          status: 422,
          code: "validation_error",
          message: "bad",
        },
      },
    ]);
    const outcome = expectKind(await client.callTool("send_email", EMAIL), "rejected");
    expect(outcome.error).toContain("validation_error");
    expect(provider.count()).toBe(0);
    expectKind(await client.callTool("send_email", EMAIL), "success");
    expect(provider.count()).toBe(1);
  });
});

describe("fault: process-kill marker", () => {
  it("calls back after commit and never answers when hanging", async () => {
    const seen: unknown[] = [];
    const { server, provider } = setup([
      {
        tool: "create_charge",
        call: 1,
        fault: { kind: "process-kill", onCommitted: (info) => void seen.push(info) },
      },
    ]);
    let withheld = false;
    let answered = false;
    void server
      .handle(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "create_charge", arguments: CHARGE, _meta: {} },
        },
        {
          onWithheld: () => {
            withheld = true;
          },
        },
      )
      .then(() => {
        answered = true;
      });
    await Promise.resolve();
    await Promise.resolve();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      tool: "create_charge",
      callNumber: 1,
      effectId: provider.effects()[0]?.id,
    });
    expect(provider.count()).toBe(1);
    expect(withheld).toBe(true);
    expect(answered).toBe(false);
  });

  it("answers normally when hang is false", async () => {
    const { client, provider } = setup([
      {
        tool: "create_charge",
        call: 1,
        fault: { kind: "process-kill", hang: false, onCommitted: () => {} },
      },
    ]);
    expectKind(await client.callTool("create_charge", CHARGE), "success");
    expect(provider.count()).toBe(1);
  });
});

describe("fault: hold-before-commit", () => {
  it("lets ten calls overlap before any of them commits", async () => {
    const latch = new Latch();
    const { client, provider } = setup([
      { tool: "create_charge", call: "all", fault: { kind: "hold-before-commit", latch } },
    ]);
    const calls = Array.from({ length: 10 }, () => client.callTool("create_charge", CHARGE));
    await latch.whenWaiting(10);
    expect(latch.waiting).toBe(10);
    expect(provider.count()).toBe(0);
    latch.release();
    const outcomes = await Promise.all(calls);
    expect(outcomes.every((o) => o.kind === "success")).toBe(true);
    expect(provider.count("create_charge")).toBe(10);
  });

  it("with a keyed provider only one call is in flight; the rest see key_in_progress", async () => {
    const latch = new Latch();
    const { client, provider } = setup(
      [{ tool: "create_charge", call: "all", fault: { kind: "hold-before-commit", latch } }],
      true,
    );
    const args = { ...CHARGE, idempotency_key: "k" };
    const calls = Array.from({ length: 10 }, () => client.callTool("create_charge", args));
    await latch.whenWaiting(1);
    const others = await Promise.all(calls.slice(1));
    expect(others.every((o) => o.kind === "key_in_progress")).toBe(true);
    latch.release();
    const [winner] = calls;
    if (winner === undefined) throw new Error("no calls");
    expectKind(await winner, "success");
    expect(provider.count("create_charge")).toBe(1);
  });
});
