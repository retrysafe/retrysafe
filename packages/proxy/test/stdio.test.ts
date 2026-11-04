import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { newOperationId, openLedger, REPEAT_OF_SAME_ID_TEXT, transition } from "@retrysafe/core";
import { loadProfile } from "@retrysafe/profiles";
import { FakeProvider } from "@retrysafe/tester";
import { afterEach, describe, expect, it } from "vitest";
import { LedgerLockedError, lockPathFor, startStdioProxy } from "../src/index.js";
import {
  CHARGE,
  cleanup,
  fakeServer,
  ledgerRecords,
  mockServerCommand,
  readLog,
  startProxy,
  startReady,
  tempDir,
} from "./harness.js";

afterEach(cleanup);

const TIMEOUT = 500;

function structured(reply: { result?: Record<string, unknown> }): Record<string, unknown> {
  return reply.result?.structuredContent as Record<string, unknown>;
}

/** RetrySafe's own machine-readable answer, which is always in `_meta["com.retrysafe/answer"]`. */
function answer(reply: { result?: Record<string, unknown> }): Record<string, unknown> {
  const meta = reply.result?._meta as Record<string, unknown> | undefined;
  return (meta?.["com.retrysafe/answer"] ?? {}) as Record<string, unknown>;
}

function textOf(reply: { result?: Record<string, unknown> }): string {
  const content = reply.result?.content as Array<{ text: string }>;
  return content[0]?.text ?? "";
}

describe("transparent relay", () => {
  it("passes initialize and tools/list through from the real server", async () => {
    const dir = tempDir();
    const { client } = await startProxy(fakeServer(dir, { requireMeta: true }), { dir });
    const init = await client.request("initialize", { protocolVersion: "2026-07-28", _meta: {} });
    expect(init.result).toMatchObject({
      protocolVersion: "2026-07-28",
      serverInfo: { name: "retrysafe-fake-server" },
    });
    const list = await client.request("tools/list", { _meta: {} });
    const tools = list.result?.tools as Array<{ name: string; annotations?: unknown }>;
    expect(tools.map((t) => t.name)).toEqual(["get_charge", "create_charge", "send_email"]);
    expect(tools[0]?.annotations).toEqual({ readOnlyHint: true });
    // A request the proxy knows nothing about still gets the server's own answer.
    const missing = await client.request("no/such/method", { _meta: {} });
    expect(missing.error?.code).toBe(-32601);
  });

  it("relays notifications and server-to-client requests untouched, in both directions", async () => {
    const dir = tempDir();
    const log = join(dir, "server.log");
    const { client, finish } = await startProxy(mockServerCommand(log), { dir });
    await client.request("initialize", { _meta: {} });

    // The server's own request reaches the client byte for byte.
    const serverRequest = await client.when((m) => m.id === "srv-1" && m.method !== undefined);
    expect(client.rawLines).toContain(
      '{"jsonrpc":"2.0","id":"srv-1","method":"sampling/createMessage","params":{"x":1}}',
    );
    expect(serverRequest.method).toBe("sampling/createMessage");

    // The client's answer and a notification reach the server byte for byte, odd spacing included.
    const answer = '{ "jsonrpc":"2.0", "id":"srv-1", "result": {"role":"assistant"} }';
    const note = '{"jsonrpc":"2.0","method":"notifications/initialized"}';
    client.sendRaw(answer);
    client.sendRaw(note);
    const ack = await client.when((m) => m.method === "notifications/got-answer");
    expect(ack.params).toEqual({ result: { role: "assistant" } });
    await client.request("ping", { _meta: {} });

    const received = readFileSync(log, "utf8").split("\n");
    expect(received).toContain(answer);
    expect(received).toContain(note);
    await finish();
  });

  it("forwards a read-only tool call once and unchanged when the server's labels are trusted", async () => {
    const dir = tempDir();
    const log = join(dir, "server.log");
    const { client, finish, ledgerPath } = await startReady(mockServerCommand(log), {
      dir,
      trustServerAnnotations: true,
    });
    await client.request("tools/list", { _meta: {} });
    const sent =
      '{"jsonrpc":"2.0","id":41,"method":"tools/call","params":{"name":"lookup","arguments":{"q":"x"},"_meta":{"progressToken":"p"}}}';
    const waiting = client.when((m) => m.id === 41);
    client.sendRaw(sent);
    const reply = await waiting;
    expect(textOf(reply)).toBe("found");

    const received = readFileSync(log, "utf8").split("\n");
    expect(received.filter((l) => l.includes('"name":"lookup"'))).toEqual([sent]);
    await finish();
    expect(ledgerRecords(ledgerPath)).toHaveLength(0);
  });

  it("treats a read-only label as untrusted by default and guards the call", async () => {
    const dir = tempDir();
    const log = join(dir, "server.log");
    const { client, finish, ledgerPath } = await startReady(mockServerCommand(log), { dir });
    await client.request("tools/list", { _meta: {} });
    const reply = await client.call("lookup", { q: "x" });
    expect(textOf(reply)).toBe("found");
    const forwarded = readLog(log).find((m) => m.method === "tools/call") as {
      params: { _meta: Record<string, unknown> };
    };
    expect(forwarded.params._meta).toHaveProperty("idempotencyKey");
    await finish();
    expect(ledgerRecords(ledgerPath)).toHaveLength(1);
  });

  it("refuses client ids in the proxy's own namespace and batched tool calls", async () => {
    const dir = tempDir();
    const { client } = await startReady(fakeServer(dir, {}), { dir });
    const reserved = await client.requestWithId("retrysafe:abc", "ping", { _meta: {} });
    expect(reserved.error?.code).toBe(-32600);

    const batchReply = client.when((m) => m.id === null && m.error !== undefined);
    client.sendRaw(
      JSON.stringify([
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "create_charge", arguments: CHARGE },
        },
      ]),
    );
    expect((await batchReply).error?.code).toBe(-32600);
  });
});

describe("guarded tool calls", () => {
  it("injects the operation id into _meta and keeps the client's own _meta keys", async () => {
    const dir = tempDir();
    const log = join(dir, "server.log");
    const { client, finish } = await startReady(mockServerCommand(log), { dir });
    const operationId = newOperationId();
    const reply = await client.request("tools/call", {
      name: "act",
      arguments: { mode: "ok" },
      _meta: { progressToken: "p1", "com.retrysafe/operation": { id: operationId } },
    });
    // The client sees the server's result under its own request id.
    expect(reply.id).toBe(2);
    expect(structured(reply)).toEqual({ id: "act_1" });

    const forwarded = readLog(log).find((m) => m.method === "tools/call") as {
      id: string;
      params: { _meta: Record<string, unknown> };
    };
    expect(forwarded.id).toMatch(/^retrysafe:[0-9A-Z]{26}$/);
    expect(forwarded.params._meta).toEqual({
      progressToken: "p1",
      "com.retrysafe/operation": { id: operationId, attempt: 1 },
      idempotencyKey: operationId,
    });
    await finish();
  });

  it("gives the server an idempotencyKey equal to the operation id, from a client id or a new one", async () => {
    const dir = tempDir();
    const stateFile = join(dir, "effects.jsonl");
    const server = fakeServer(dir, {
      stateFile,
      honorMetaKey: true,
      requireMeta: true,
      operations: { create_charge: { idempotency: "keyed" } },
    });
    const { client, finish, ledgerPath } = await startReady(server, { dir });
    const fromClient = newOperationId();
    expect((await client.call("create_charge", CHARGE, fromClient)).result?.isError).toBe(false);
    // A deliberate repeat with no id is a new action with a new id.
    expect((await client.call("create_charge", CHARGE)).result?.isError).toBe(false);
    await finish();

    const keys = FakeProvider.readEffects(stateFile).map((e) => e.idempotencyKey);
    const ids = ledgerRecords(ledgerPath).map((r) => r.operationId);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(fromClient);
    expect(new Set(keys).size).toBe(2);
    expect([...ids].sort()).toEqual([...(keys as string[])].sort());
  });

  it("returns the first result, then an 'already happened' answer, for the same operation id", async () => {
    const dir = tempDir();
    const stateFile = join(dir, "effects.jsonl");
    const { client, finish } = await startReady(fakeServer(dir, { stateFile, requireMeta: true }), {
      dir,
    });
    // The runtime has seen the tool listed with no output schema, so it KNOWS there is none.
    await client.request("tools/list", { _meta: {} });
    const id = newOperationId();
    const first = await client.call("create_charge", CHARGE, id);
    expect(first.result?.isError).toBe(false);
    const again = await client.call("create_charge", CHARGE, id);
    expect(again.result?.isError).toBe(false);
    // No stored result and a tool known to declare no output schema: not an error, no structured
    // content at all, and the marker is in _meta.
    expect(structured(again)).toBeUndefined();
    expect(
      (again.result?._meta as Record<string, unknown> | undefined)?.["com.retrysafe/repeat"],
    ).toEqual({
      operation_id: id,
      repeat_of_earlier_call: true,
      deduplicated: true,
      receipt: null,
    });
    expect(textOf(again)).toBe(REPEAT_OF_SAME_ID_TEXT);
    expect(FakeProvider.readEffects(stateFile)).toHaveLength(1);
    await finish();
  });

  it("refuses the same operation id with different arguments, without sending", async () => {
    const dir = tempDir();
    const stateFile = join(dir, "effects.jsonl");
    const { client, finish } = await startReady(fakeServer(dir, { stateFile, requireMeta: true }), {
      dir,
    });
    const id = newOperationId();
    await client.call("create_charge", CHARGE, id);
    const clash = await client.call("create_charge", { ...CHARGE, amount: 999 }, id);
    expect(clash.error?.code).toBe(-32602);
    expect(clash.error?.data).toMatchObject({ code: "idempotency_key_conflict", operation_id: id });
    expect(FakeProvider.readEffects(stateFile)).toHaveLength(1);
    await finish();
  });

  it("records the receipt and key lifetime from an Effect Profile", async () => {
    const dir = tempDir();
    const profile = loadProfile(
      join(import.meta.dirname, "../../../profiles/resend/emails.send.yaml"),
    );
    const { client, finish, ledgerPath } = await startReady(
      fakeServer(dir, { stateFile: join(dir, "effects.jsonl"), requireMeta: true }),
      {
        dir,
        profiles: { resend: profile },
        toolProfileMap: { send_email: "resend" },
      },
    );
    const reply = await client.call("send_email", { to: "a@example.com", subject: "s", body: "b" });
    await finish();
    const [record] = ledgerRecords(ledgerPath);
    expect(record?.state).toBe("CONFIRMED");
    expect(record?.classification.source).toBe("profile");
    expect(record?.receipt?.value).toBe(structured(reply).id);
    expect(record?.receipt?.field).toBe("id");
    // The profile's key lifetime is recorded at the first send, and is not a checking deadline.
    const lifetimeMs =
      Date.parse(record?.keyLifetimeEnd ?? "") - Date.parse(record?.firstSentAt ?? "");
    expect(lifetimeMs).toBe(86_400_000);
    expect(record?.checkDeadline).toBeNull();
  });
});

describe("lost replies", () => {
  it("commit-then-drop gives the uncertain answer, and a re-issue with no id never reaches the server", async () => {
    const dir = tempDir();
    const stateFile = join(dir, "effects.jsonl");
    const server = fakeServer(dir, {
      stateFile,
      requireMeta: true,
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "commit-then-drop" } }],
    });
    const { client, finish, ledgerPath } = await startReady(server, {
      dir,
      callTimeoutMs: TIMEOUT,
    });

    const first = await client.call("create_charge", CHARGE);
    expect(first.result?.isError).toBe(true);
    const detail = answer(first);
    expect(detail.code).toBe("retrysafe.uncertain");
    expect(typeof detail.operation_id).toBe("string");
    expect(Array.isArray(detail.next_actions)).toBe(true);
    expect(textOf(first)).toContain("may or may not have happened");
    expect(textOf(first)).toContain("stopped the action from running again");
    expect(textOf(first)).toContain("retrysafe ops resolve");
    expect(FakeProvider.readEffects(stateFile)).toHaveLength(1);

    // The agent tries again, with no operation id. Call 2 would commit if it got through.
    const second = await client.call("create_charge", CHARGE);
    expect(second.result?.isError).toBe(true);
    expect(answer(second).code).toBe("retrysafe.uncertain");
    expect(answer(second).operation_id).toBe(detail.operation_id);

    // And again, naming the operation.
    const third = await client.call("create_charge", CHARGE, detail.operation_id as string);
    expect(answer(third).code).toBe("retrysafe.uncertain");

    expect(FakeProvider.readEffects(stateFile)).toHaveLength(1);
    await finish();
    const records = ledgerRecords(ledgerPath);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ state: "UNCERTAIN", attempt: 1 });
  });

  it("a tool error from the server is uncertain, not a retry", async () => {
    const dir = tempDir();
    const stateFile = join(dir, "effects.jsonl");
    const server = fakeServer(dir, {
      stateFile,
      requireMeta: true,
      faults: [{ tool: "create_charge", call: 1, fault: { kind: "reject-before-commit" } }],
    });
    const { client, finish, ledgerPath } = await startReady(server, { dir });

    const first = await client.call("create_charge", CHARGE);
    expect(answer(first).code).toBe("retrysafe.uncertain");
    // Had the proxy retried, call 2 would have committed.
    const second = await client.call("create_charge", CHARGE);
    expect(answer(second).code).toBe("retrysafe.uncertain");
    expect(FakeProvider.readEffects(stateFile)).toHaveLength(0);
    await finish();
    expect(ledgerRecords(ledgerPath)[0]?.state).toBe("UNCERTAIN");
  });

  it("a JSON-RPC internal error from the server is uncertain too", async () => {
    const dir = tempDir();
    const log = join(dir, "server.log");
    const { client, finish, ledgerPath } = await startReady(mockServerCommand(log), { dir });
    const reply = await client.call("act", { mode: "server-error" });
    expect(answer(reply).code).toBe("retrysafe.uncertain");
    await finish();
    expect(ledgerRecords(ledgerPath)[0]?.state).toBe("UNCERTAIN");
  });

  it("the server dying mid-call is uncertain, and the proxy shuts down cleanly", async () => {
    const dir = tempDir();
    const log = join(dir, "server.log");
    const { client, proxy, ledgerPath } = await startReady(mockServerCommand(log), { dir });
    const reply = await client.call("act", { mode: "exit" });
    expect(answer(reply).code).toBe("retrysafe.uncertain");
    const exit = await proxy.done;
    expect(exit.exitCode).toBe(3);
    expect(existsSync(lockPathFor(ledgerPath))).toBe(false);
    expect(ledgerRecords(ledgerPath)[0]?.state).toBe("UNCERTAIN");
  });
});

describe("safe failures", () => {
  it("passes the server's invalid-params error through and records a safe failure", async () => {
    const dir = tempDir();
    const stateFile = join(dir, "effects.jsonl");
    const { client, finish, ledgerPath } = await startReady(
      fakeServer(dir, { stateFile, requireMeta: true }),
      { dir },
    );
    const reply = await client.call("create_charge", { amount: "five", currency: "usd" });
    expect(reply.id).toBe(2);
    expect(reply.error?.code).toBe(-32602);
    expect(reply.error?.message).toContain("amount must be a number");
    expect(reply.result).toBeUndefined();
    expect(FakeProvider.readEffects(stateFile)).toHaveLength(0);
    await finish();
    expect(ledgerRecords(ledgerPath)[0]?.state).toBe("FAILED_SAFE");
  });

  it("a call that cannot be sent is a safe failure", async () => {
    const dir = tempDir();
    const log = join(dir, "server.log");
    const { client, finish, ledgerPath } = await startProxy(mockServerCommand(log, ["--deaf"]), {
      dir,
      shutdownGraceMs: 200,
    });
    // The server closes its input, then tells us. From here on a write to it fails.
    void client.request("initialize", { _meta: {} });
    await client.when((m) => m.method === "notifications/deaf");

    const reply = await client.call("act", { mode: "ok" });
    expect(reply.error?.code).toBe(-32603);
    expect(reply.error?.data).toMatchObject({ code: "retrysafe.not_sent" });
    await finish();
    expect(ledgerRecords(ledgerPath).map((r) => r.state)).toEqual(["FAILED_SAFE"]);
  });
});

describe("one runtime per ledger", () => {
  it("a second proxy on the same ledger refuses to start, and the first is unharmed", async () => {
    const dir = tempDir();
    const first = await startReady(fakeServer(dir, { requireMeta: true }), { dir });
    const refused = startStdioProxy({
      ...fakeServer(dir, {}),
      ledgerPath: first.ledgerPath,
      serverId: "test-server",
      input: first.client.input,
      output: first.client.output,
    });
    await expect(refused).rejects.toBeInstanceOf(LedgerLockedError);
    await expect(refused).rejects.toThrow(/in use by process/);
    const pong = await first.client.request("ping", { _meta: {} });
    expect(pong.result).toEqual({});
    await first.finish();
    expect(existsSync(lockPathFor(first.ledgerPath))).toBe(false);
  });

  it("reclaims a lock left by a process that is gone", async () => {
    const dir = tempDir();
    const ledgerPath = join(dir, "ledger.db");
    const dead = spawnSync(process.execPath, ["-e", ""]);
    expect(dead.pid).toBeGreaterThan(0);
    writeFileSync(lockPathFor(ledgerPath), `${dead.pid}\n`);

    const started = await startReady(fakeServer(dir, { requireMeta: true }), { dir, ledgerPath });
    expect(readFileSync(lockPathFor(ledgerPath), "utf8").split("\n")[0]).toBe(String(process.pid));
    await started.finish();
    expect(existsSync(lockPathFor(ledgerPath))).toBe(false);
  });

  it("does not reclaim a lock it cannot read", async () => {
    const dir = tempDir();
    const ledgerPath = join(dir, "ledger.db");
    writeFileSync(lockPathFor(ledgerPath), "garbage");
    await expect(
      startStdioProxy({
        ...fakeServer(dir, {}),
        ledgerPath,
        serverId: "test-server",
        input: new (await import("node:stream")).PassThrough(),
        output: new (await import("node:stream")).PassThrough(),
      }),
    ).rejects.toBeInstanceOf(LedgerLockedError);
  });

  it("marks calls cut off by an earlier crash as uncertain when it starts", async () => {
    const dir = tempDir();
    const ledgerPath = join(dir, "ledger.db");
    const ledger = openLedger(ledgerPath);
    const id = newOperationId();
    // The runtime freezes a tool's identity rule before its first operation.
    ledger.freezeIdentityRule("test-server", "create_charge", { kind: "none" }, "first_call");
    const planned = ledger.plan({
      operationId: id,
      serverId: "test-server",
      toolName: "create_charge",
      argumentHash: "h",
      classification: {
        mutating: true,
        effectClass: "irreversible",
        policy: "fail_closed",
        carrier: "none",
        source: "default",
        trustLevel: "UNKNOWN",
      },
      checkDeadline: null,
    });
    ledger.apply(
      transition({
        operationId: id,
        from: planned.record.state,
        fromOutcome: null,
        to: "DISPATCHED",
        attempt: 0,
        reason: "test",
        at: new Date().toISOString(),
      }),
    );
    ledger.close();

    const started = await startReady(fakeServer(dir, {}), { dir, ledgerPath });
    expect(started.proxy.recovered).toEqual([id]);
    await started.finish();
    expect(ledgerRecords(ledgerPath)[0]?.state).toBe("UNCERTAIN");
  });
});

describe("the call time limit options", () => {
  it("callMaxMs must be a number above zero, and a bad one fails before the ledger is touched", async () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const dir = tempDir();
      const ledgerPath = join(dir, "ledger.db");
      await expect(
        startProxy(fakeServer(dir, {}), { dir, ledgerPath, callMaxMs: bad }),
      ).rejects.toThrow(RangeError);
      expect(existsSync(ledgerPath)).toBe(false);
    }
  });
});
