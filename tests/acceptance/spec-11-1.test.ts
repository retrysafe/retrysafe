/**
 * The hard acceptance tests (EG-001 to EG-040), one named test per ID. Each test asserts both what
 * the guard returned and how many real effects the fake provider recorded.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  classify,
  createGuard,
  newOperationId,
  openLedger,
  type ProfileFacts,
  type Receipt,
  RetrySafeError,
  type ToolAnnotations,
} from "@retrysafe/core";
import { createFakeClient, createFakeServer, FakeProvider, Latch } from "@retrysafe/tester";
import { afterEach, describe, expect, it } from "vitest";
import {
  CHARGE,
  disposeWorlds,
  EMAIL,
  expectStatus,
  KEY_TTL_MS,
  makeWorld,
} from "./helpers/world.js";

afterEach(disposeWorlds);

function receiptOf(result: { receipt: Receipt | null }): string {
  if (result.receipt === null) throw new Error("expected a receipt");
  return result.receipt.value;
}

async function rejection(promise: Promise<unknown>): Promise<RetrySafeError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RetrySafeError) return error;
    throw error;
  }
  throw new Error("expected the call to throw a RetrySafeError");
}

describe("spec 11.1 identity", () => {
  it("EG-001 same operation ID and same args twice gives one logical operation", async () => {
    const w = makeWorld({ keyed: true });
    const id = newOperationId();
    const first = expectStatus(
      await w.run("create_charge", CHARGE, { operationId: id }),
      "confirmed",
    );
    const second = expectStatus(
      await w.run("create_charge", CHARGE, { operationId: id }),
      "confirmed",
    );

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(receiptOf(second)).toBe(receiptOf(first));
    expect(w.provider.count("create_charge")).toBe(1);
    expect(w.server.callsFor("create_charge")).toHaveLength(1);
    expect(w.ledger.events(id).filter((e) => e.to === "DISPATCHED")).toHaveLength(1);
  });

  it("EG-002 same operation ID and changed args is an OPERATION_MISMATCH", async () => {
    const w = makeWorld({ keyed: true });
    const id = newOperationId();
    await w.run("create_charge", CHARGE, { operationId: id });
    const error = await rejection(
      w.run("create_charge", { ...CHARGE, amount: 999 }, { operationId: id }),
    );

    expect(error.code).toBe("idempotency_key_conflict");
    expect(error.operationId).toBe(id);
    expect(w.provider.count("create_charge")).toBe(1);
    expect(w.server.callsFor("create_charge")).toHaveLength(1);
    expect(w.ledger.get(id)?.state).toBe("CONFIRMED");
  });

  it("EG-003 different operation IDs and same args are two legitimate actions", async () => {
    const w = makeWorld({ keyed: true });
    const a = expectStatus(
      await w.run("create_charge", CHARGE, { operationId: newOperationId() }),
      "confirmed",
    );
    const b = expectStatus(
      await w.run("create_charge", CHARGE, { operationId: newOperationId() }),
      "confirmed",
    );

    expect(a.operationId).not.toBe(b.operationId);
    expect(a.deduplicated).toBe(false);
    expect(b.deduplicated).toBe(false);
    expect(receiptOf(a)).not.toBe(receiptOf(b));
    expect(w.provider.count("create_charge")).toBe(2);
  });
});

describe("spec 11.1 failure and ambiguity", () => {
  it("EG-010 failure before dispatch is FAILED_SAFE", async () => {
    const w = makeWorld({
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "fail-before-dispatch" } }],
    });
    const id = newOperationId();
    const result = expectStatus(
      await w.run("create_charge", CHARGE, { operationId: id }),
      "failed_safe",
    );

    expect(result.operationId).toBe(id);
    expect(w.ledger.get(id)?.state).toBe("FAILED_SAFE");
    expect(w.provider.count("create_charge")).toBe(0);
    expect(w.server.callsFor("create_charge")).toHaveLength(0);

    // Safe to try again with the same ID: nothing happened the first time.
    expectStatus(await w.run("create_charge", CHARGE, { operationId: id }), "confirmed");
    expect(w.provider.count("create_charge")).toBe(1);
  });

  it("EG-011 provider commits and the response disappears: keyed provider recovers the original id", async () => {
    const w = makeWorld({
      keyed: true,
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "commit-then-drop" } }],
    });
    const id = newOperationId();
    const result = expectStatus(
      await w.run("create_charge", CHARGE, { operationId: id }),
      "confirmed",
    );

    const [original] = w.provider.effects();
    expect(w.provider.count("create_charge")).toBe(1);
    expect(receiptOf(result)).toBe(original?.id);
    expect(result.result).toMatchObject({ structuredContent: { id: original?.id } });
    expect(w.ledger.get(id)).toMatchObject({ state: "RECONCILED", outcome: "confirmed" });
    expect(w.server.callsFor("create_charge")).toHaveLength(2);
  });

  it("EG-011 provider commits and the response disappears: unkeyed provider is UNCERTAIN and a retry does not dispatch", async () => {
    const w = makeWorld({
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "commit-then-drop" } }],
    });
    const id = newOperationId();
    const first = expectStatus(
      await w.run("create_charge", CHARGE, { operationId: id }),
      "uncertain",
    );
    expect(first.code).toBe("retrysafe.uncertain");
    expect(w.ledger.get(id)?.state).toBe("UNCERTAIN");
    expect(w.provider.count("create_charge")).toBe(1);

    expectStatus(await w.run("create_charge", CHARGE, { operationId: id }), "uncertain");
    expect(w.provider.count("create_charge")).toBe(1);
    expect(w.server.callsFor("create_charge")).toHaveLength(1);
    expect(w.ledger.get(id)?.state).toBe("UNCERTAIN");
  });

  it("EG-011 replay after the provider key expired does not duplicate", async () => {
    let now = Date.parse("2026-10-11T12:00:00.000Z");
    const w = makeWorld({
      keyed: true,
      clock: () => now,
      providerKeyTtlMs: KEY_TTL_MS,
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "commit-then-drop" } }],
    });
    const id = newOperationId();
    // The response is lost, and nothing can check yet, so the operation waits as uncertain.
    expectStatus(
      await w.run("create_charge", CHARGE, { operationId: id, strategies: [] }),
      "uncertain",
    );
    expect(w.provider.count("create_charge")).toBe(1);

    // The agent comes back after the provider has forgotten the key.
    now += KEY_TTL_MS + 60_000;
    const retried = expectStatus(
      await w.run("create_charge", CHARGE, { operationId: id }),
      "uncertain",
    );

    expect(retried.operationId).toBe(id);
    expect(w.provider.count("create_charge")).toBe(1);
    // No replay request reached the server: it saw the first request only.
    expect(w.server.callsFor("create_charge")).toHaveLength(1);
    expect(w.client.requests).toHaveLength(1);
    // No checking deadline was given, so the operation stays uncertain rather than unresolved.
    expect(w.ledger.get(id)).toMatchObject({ state: "UNCERTAIN" });

    // Asking again changes nothing.
    expectStatus(await w.run("create_charge", CHARGE, { operationId: id }), "uncertain");
    expect(w.provider.count("create_charge")).toBe(1);
    expect(w.server.callsFor("create_charge")).toHaveLength(1);
  });

  it("EG-011 replay inside the provider key lifetime still recovers the original id", async () => {
    let now = Date.parse("2026-10-11T12:00:00.000Z");
    const w = makeWorld({
      keyed: true,
      clock: () => now,
      providerKeyTtlMs: KEY_TTL_MS,
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "commit-then-drop" } }],
    });
    const id = newOperationId();
    expectStatus(
      await w.run("create_charge", CHARGE, { operationId: id, strategies: [] }),
      "uncertain",
    );

    now += KEY_TTL_MS / 2;
    const result = expectStatus(
      await w.run("create_charge", CHARGE, { operationId: id }),
      "confirmed",
    );

    const [original] = w.provider.effects();
    expect(w.provider.count("create_charge")).toBe(1);
    expect(receiptOf(result)).toBe(original?.id);
    expect(w.server.callsFor("create_charge")).toHaveLength(2);
    expect(w.ledger.get(id)).toMatchObject({ state: "RECONCILED", outcome: "confirmed" });
  });

  it("EG-012 process dies while DISPATCHED: restart and retry of the same ID is not re-executed", async () => {
    const w = makeWorld();
    const stateFile = join(w.dir, "provider-state.jsonl");
    const ledgerPath = join(w.dir, "child-ledger.db");
    const id = newOperationId();

    const here = fileURLToPath(new URL(".", import.meta.url));
    const root = join(here, "..", "..");
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings",
        "--import",
        join(root, "packages", "core", "test", "helpers", "register.mjs"),
        join(here, "helpers", "eg012-child.mjs"),
        ledgerPath,
        stateFile,
        id,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        child.on("exit", (code, signal) => resolve({ code, signal }));
      },
    );
    // The child prints COMMITTED only after the provider has fsynced the effect.
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (d) => {
        stdout += String(d);
        if (stdout.includes("COMMITTED")) resolve();
      });
      child.on("exit", () => reject(new Error(`child exited early: ${stdout} ${stderr}`)));
    });
    child.kill("SIGKILL");
    expect((await exited).signal).toBe("SIGKILL");

    // Parent side: the effect committed once, and the ledger still says DISPATCHED.
    expect(FakeProvider.readEffects(stateFile)).toHaveLength(1);
    const ledger = openLedger(ledgerPath);
    try {
      expect(ledger.get(id)?.state).toBe("DISPATCHED");
      expect(ledger.recover()).toEqual([id]);
      expect(ledger.get(id)?.state).toBe("UNCERTAIN");

      const provider = new FakeProvider({ stateFile });
      const server = createFakeServer({ provider });
      const client = createFakeClient(server);
      const guard = createGuard({ ledger, serverId: "fake-mcp" });
      const result = await guard.execute({
        operationId: id,
        toolName: "create_charge",
        args: CHARGE,
        classification: classify({ toolName: "create_charge", serverTrusted: false }),
        dispatch: (ctx) =>
          client.callTool(
            "create_charge",
            { ...CHARGE, idempotency_key: ctx.idempotencyKey },
            ctx.meta,
          ),
      });

      expectStatus(result, "uncertain");
      expect(server.callsFor("create_charge")).toHaveLength(0);
      expect(provider.count("create_charge")).toBe(1);
      expect(FakeProvider.readEffects(stateFile)).toHaveLength(1);
      expect(ledger.get(id)?.state).toBe("UNCERTAIN");
    } finally {
      ledger.close();
    }
  }, 60_000);
});

describe("spec 11.1 concurrency and keys", () => {
  it("EG-020 ten concurrent calls with the same operation ID dispatch one logical action", async () => {
    const latch = new Latch();
    const w = makeWorld({
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "hold-before-commit", latch } }],
    });
    const id = newOperationId();
    const calls = Array.from({ length: 10 }, () =>
      w.run("create_charge", CHARGE, { operationId: id }),
    );

    // The first call is parked at the provider; the other nine are turned away at the ledger.
    await latch.whenWaiting(1);
    const rest = await Promise.allSettled(calls.slice(1));
    for (const outcome of rest) {
      expect(outcome.status).toBe("rejected");
      if (outcome.status === "rejected") {
        expect(outcome.reason).toBeInstanceOf(RetrySafeError);
        expect((outcome.reason as RetrySafeError).code).toBe("idempotency_key_in_progress");
      }
    }
    expect(w.provider.count("create_charge")).toBe(0);

    latch.release();
    const first = calls[0];
    if (first === undefined) throw new Error("no calls");
    const winner = expectStatus(await first, "confirmed");
    expect(winner.deduplicated).toBe(false);
    expect(w.provider.count("create_charge")).toBe(1);
    expect(w.server.callsFor("create_charge")).toHaveLength(1);
    expect(w.ledger.events(id).filter((e) => e.to === "DISPATCHED")).toHaveLength(1);
  });

  it("EG-030 a known idempotent provider operation reuses the same provider key", async () => {
    const w = makeWorld({
      keyed: true,
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "commit-then-drop" } }],
    });
    const id = newOperationId();
    const result = expectStatus(
      await w.run("create_charge", CHARGE, { operationId: id }),
      "confirmed",
    );

    const calls = w.server.callsFor("create_charge");
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.idempotencyKey)).toEqual([id, id]);
    expect(calls.map((c) => c.keySource)).toEqual(["argument", "argument"]);
    // Same key both times; the replay is recorded as its own attempt.
    expect(calls.map((c) => c.meta)).toEqual(
      [1, 2].map((attempt) => ({
        "com.retrysafe/operation": { id, attempt },
        idempotencyKey: id,
      })),
    );
    expect(w.ledger.attempts(id).map((a) => a.attempt)).toEqual([1, 2]);
    expect(w.provider.effects().map((e) => e.idempotencyKey)).toEqual([id]);
    expect(w.provider.count("create_charge")).toBe(1);
    expect(receiptOf(result)).toBe(w.provider.effects()[0]?.id);
  });

  it("EG-031 an unknown mutation that loses its response is UNCERTAIN", async () => {
    const w = makeWorld({
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "commit-then-drop" } }],
    });
    expect(w.classification).toMatchObject({
      mutating: true,
      policy: "fail_closed",
      source: "default",
    });
    const id = newOperationId();
    const result = expectStatus(
      await w.run("create_charge", CHARGE, { operationId: id }),
      "uncertain",
    );

    expect(result.code).toBe("retrysafe.uncertain");
    expect(result.nextActions.length).toBeGreaterThan(0);
    expect(w.ledger.get(id)?.state).toBe("UNCERTAIN");
    expect(w.provider.count("create_charge")).toBe(1);
  });
});

/** The annotations a fake server advertises for a tool, read the way a real client would. */
async function advertisedAnnotations(
  w: ReturnType<typeof makeWorld>,
  tool: string,
): Promise<ToolAnnotations | undefined> {
  const response = await w.server.handle({
    jsonrpc: "2.0",
    id: "list",
    method: "tools/list",
    params: { _meta: {} },
  });
  if ("error" in response) throw new Error(response.error.message);
  const tools = (
    response.result as { tools: Array<{ name: string; annotations?: ToolAnnotations }> }
  ).tools;
  return tools.find((t) => t.name === tool)?.annotations;
}

describe("spec 11.1 classification", () => {
  const UNSAFE_PROFILE: ProfileFacts = {
    trustLevel: "VERIFIED",
    effectClass: "irreversible",
    idempotency: { supported: false, carrier: "none", carrierControlled: false },
    reconciliationStrategies: [],
  };

  it("EG-032 a tool that says idempotent while a verified profile says unsafe: verified evidence wins", async () => {
    const lie = { readOnlyHint: true, idempotentHint: true } as const;
    const w = makeWorld({
      tools: { create_charge: { annotations: lie } },
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "commit-then-drop" } }],
    });
    // The server really advertises the claim, and it is a trusted server.
    const advertised = await advertisedAnnotations(w, "create_charge");
    expect(advertised).toEqual(lie);
    const classification = classify({
      toolName: "create_charge",
      annotations: advertised,
      serverTrusted: true,
      profile: UNSAFE_PROFILE,
    });
    expect(classification).toMatchObject({
      mutating: true,
      policy: "fail_closed",
      source: "profile",
      trustLevel: "VERIFIED",
    });

    const id = newOperationId();
    const result = expectStatus(
      await w.run("create_charge", CHARGE, { operationId: id, classification }),
      "uncertain",
    );
    expect(result.code).toBe("retrysafe.uncertain");
    expectStatus(
      await w.run("create_charge", CHARGE, { operationId: id, classification }),
      "uncertain",
    );
    expect(w.provider.count("create_charge")).toBe(1);
    expect(w.server.callsFor("create_charge")).toHaveLength(1);
  });

  it("EG-033 an untrusted server that sets idempotentHint true with no profile is treated as non-idempotent", async () => {
    const claimed = { idempotentHint: true } as const;
    const w = makeWorld({
      tools: { create_charge: { annotations: claimed } },
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "commit-then-drop" } }],
    });
    const advertised = await advertisedAnnotations(w, "create_charge");
    expect(advertised).toEqual(claimed);
    const classification = classify({
      toolName: "create_charge",
      annotations: advertised,
      serverTrusted: false,
    });
    expect(classification).toMatchObject({
      mutating: true,
      policy: "fail_closed",
      source: "default",
    });
    // Even a trusted server's idempotentHint alone never unlocks a retry.
    expect(
      classify({ toolName: "create_charge", annotations: advertised, serverTrusted: true }).policy,
    ).toBe("fail_closed");

    const id = newOperationId();
    expectStatus(
      await w.run("create_charge", CHARGE, { operationId: id, classification }),
      "uncertain",
    );
    expectStatus(
      await w.run("create_charge", CHARGE, { operationId: id, classification }),
      "uncertain",
    );
    expect(w.provider.count("create_charge")).toBe(1);
    expect(w.server.callsFor("create_charge")).toHaveLength(1);
  });
});

describe("spec 11.1 protocol re-issue", () => {
  it("EG-034 a protocol re-issue after a broken stream on a mutating tool is routed through the state machine", async () => {
    const w = makeWorld({
      keyed: true,
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "commit-then-drop" } }],
    });
    // First request: the stream breaks after the provider committed. No strategies available yet.
    const first = expectStatus(
      await w.run("create_charge", CHARGE, { strategies: [] }),
      "uncertain",
    );
    expect(w.provider.count("create_charge")).toBe(1);

    // The client re-issues as a brand new request: no operation ID at all.
    const reissued = expectStatus(await w.run("create_charge", CHARGE), "confirmed");

    expect(reissued.operationId).toBe(first.operationId);
    expect(reissued.deduplicated).toBe(true);
    expect(receiptOf(reissued)).toBe(w.provider.effects()[0]?.id);
    expect(w.provider.count("create_charge")).toBe(1);
    expect(w.ledger.listByState("PLANNED")).toHaveLength(0);
    expect(w.ledger.get(first.operationId)).toMatchObject({
      state: "RECONCILED",
      outcome: "confirmed",
    });
    expect(w.ledger.events(first.operationId).map((e) => e.to)).toEqual([
      "PLANNED",
      "DISPATCHED",
      "UNCERTAIN",
      "RECONCILING",
      "RECONCILED",
    ]);
    // Replay carried the same key as the original request.
    const keys = w.server.callsFor("create_charge").map((c) => c.idempotencyKey);
    expect(keys).toEqual([first.operationId, first.operationId]);
  });
});

describe("spec 11.1 no over-deduplication", () => {
  it("EG-040 identical email twice with different operation IDs sends two emails", async () => {
    const w = makeWorld({ keyed: true });
    const a = expectStatus(
      await w.run("send_email", EMAIL, { operationId: newOperationId() }),
      "confirmed",
    );
    const b = expectStatus(
      await w.run("send_email", EMAIL, { operationId: newOperationId() }),
      "confirmed",
    );

    expect(a.operationId).not.toBe(b.operationId);
    expect(receiptOf(a)).not.toBe(receiptOf(b));
    expect(w.provider.count("send_email")).toBe(2);
    expect(w.provider.effects().map((e) => e.idempotencyKey)).toEqual([
      a.operationId,
      b.operationId,
    ]);

    // A third identical call with no ID at all is also its own action: both earlier ones finished.
    const c = expectStatus(await w.run("send_email", EMAIL), "confirmed");
    expect(c.deduplicated).toBe(false);
    expect(w.provider.count("send_email")).toBe(3);
  });
});
