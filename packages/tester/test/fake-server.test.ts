import { describe, expect, it } from "vitest";
import {
  createFakeServer,
  FakeProvider,
  isJsonRpcFailure,
  MCP_PROTOCOL_VERSION,
  OPERATION_META_KEY,
} from "../src/index.ts";
import { CHARGE, EMAIL, resultOf, rpc } from "./helpers.ts";

describe("FakeServer protocol", () => {
  it("answers initialize for 2026-07-28 with no session", async () => {
    const server = createFakeServer({ name: "fake", version: "9.9.9" });
    const result = resultOf(
      await rpc(server, "initialize", { protocolVersion: "2026-07-28", _meta: {} }),
    );
    expect(result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    expect(MCP_PROTOCOL_VERSION).toBe("2026-07-28");
    expect(result.serverInfo).toEqual({ name: "fake", version: "9.9.9" });
    expect(result).not.toHaveProperty("sessionId");
  });

  it("negotiates the version: 2025-11-25 is echoed, an older date gets 2025-11-25, any other unknown version gets 2026-07-28", async () => {
    const server = createFakeServer();
    const asked = async (protocolVersion: string) =>
      resultOf(await rpc(server, "initialize", { protocolVersion, _meta: {} })).protocolVersion;
    expect(await asked("2025-11-25")).toBe("2025-11-25");
    expect(await asked("2026-07-28")).toBe("2026-07-28");
    expect(await asked("2099-01-01")).toBe("2026-07-28");
    expect(await asked("2025-06-18")).toBe("2025-11-25");
  });

  it("lists one read tool and two mutating tools with default annotations", async () => {
    const server = createFakeServer();
    const { tools } = resultOf(await rpc(server, "tools/list", { _meta: {} })) as {
      tools: Array<{
        name: string;
        annotations?: Record<string, boolean>;
        inputSchema: { properties: object };
      }>;
    };
    expect(tools.map((t) => t.name)).toEqual(["get_charge", "create_charge", "send_email"]);
    expect(tools[0]?.annotations).toEqual({ readOnlyHint: true });
    // Un-annotated mutating tools advertise nothing (spec: treated as mutating, non-idempotent).
    expect(tools[1]).not.toHaveProperty("annotations");
    expect(tools[2]).not.toHaveProperty("annotations");
    expect(tools[1]?.inputSchema.properties).toHaveProperty("idempotency_key");
  });

  it("advertises configured annotations, including a false idempotentHint (EG-033)", async () => {
    const server = createFakeServer({
      tools: {
        create_charge: { annotations: { idempotentHint: true, destructiveHint: false } },
        get_charge: { annotations: null },
      },
    });
    const { tools } = resultOf(await rpc(server, "tools/list")) as {
      tools: Array<{ name: string; annotations?: Record<string, boolean> }>;
    };
    expect(tools.find((t) => t.name === "create_charge")?.annotations).toEqual({
      idempotentHint: true,
      destructiveHint: false,
    });
    expect(tools.find((t) => t.name === "get_charge")).not.toHaveProperty("annotations");
  });

  it("returns JSON-RPC errors for unknown methods, unknown tools and bad params", async () => {
    const server = createFakeServer();
    const method = await rpc(server, "nope");
    expect(isJsonRpcFailure(method) && method.error.code).toBe(-32601);
    const tool = await rpc(server, "tools/call", { name: "nope", arguments: {}, _meta: {} });
    expect(isJsonRpcFailure(tool) && tool.error.code).toBe(-32602);
    const params = await rpc(server, "tools/call", {
      name: "create_charge",
      arguments: { currency: "usd" },
      _meta: {},
    });
    expect(isJsonRpcFailure(params) && params.error.code).toBe(-32602);
  });

  it("requires _meta when configured, as 2026-07-28 does", async () => {
    const server = createFakeServer({ requireMeta: true });
    const missing = await rpc(server, "tools/list");
    expect(isJsonRpcFailure(missing)).toBe(true);
    expect(isJsonRpcFailure(await rpc(server, "tools/list", { _meta: {} }))).toBe(false);
  });

  it("treats a message without an id as a notification with no response", async () => {
    const server = createFakeServer();
    expect(
      await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }),
    ).toBeNull();
    const bad = await server.handleMessage({ nope: true });
    expect(bad && isJsonRpcFailure(bad)).toBe(true);
  });
});

describe("FakeServer tools", () => {
  it("creates a charge, reads it back, and reports a missing one", async () => {
    const server = createFakeServer();
    const created = resultOf(
      await rpc(server, "tools/call", { name: "create_charge", arguments: CHARGE, _meta: {} }),
    );
    const object = created.structuredContent as { id: string; amount: number };
    expect(created.isError).toBe(false);
    expect(object.amount).toBe(500);
    expect(server.provider.count("create_charge")).toBe(1);

    const read = resultOf(
      await rpc(server, "tools/call", {
        name: "get_charge",
        arguments: { id: object.id },
        _meta: {},
      }),
    );
    expect(read.structuredContent).toEqual(object);

    const missing = resultOf(
      await rpc(server, "tools/call", { name: "get_charge", arguments: { id: "x" }, _meta: {} }),
    );
    expect(missing.isError).toBe(true);
    expect(server.provider.count()).toBe(1);
  });

  it("sends email through the provider and keeps it separate from charges", async () => {
    const server = createFakeServer();
    await rpc(server, "tools/call", { name: "send_email", arguments: EMAIL, _meta: {} });
    expect(server.provider.count("send_email")).toBe(1);
    expect(server.provider.count("create_charge")).toBe(0);
  });

  it("records the received _meta, arguments and call numbers per call", async () => {
    const server = createFakeServer();
    const meta = {
      "com.retrysafe/operation": { id: "01ABC", attempt: 2 },
      idempotencyKey: "01ABC",
    };
    await rpc(server, "tools/call", { name: "create_charge", arguments: CHARGE, _meta: meta });
    await rpc(server, "tools/call", { name: "create_charge", arguments: CHARGE });
    const [first, second] = server.callsFor("create_charge");
    expect(first?.callNumber).toBe(1);
    expect(first?.meta?.idempotencyKey).toBe("01ABC");
    expect(first?.meta?.[OPERATION_META_KEY]).toEqual({ id: "01ABC", attempt: 2 });
    expect(first?.arguments).toEqual(CHARGE);
    expect(second?.callNumber).toBe(2);
    expect(second?.meta).toBeUndefined();
    expect(server.calls).toHaveLength(2);
  });
});

describe("FakeServer key carriers", () => {
  const keyedProvider = () => new FakeProvider({ defaultOperation: { idempotency: "keyed" } });

  async function chargeTwice(
    server: ReturnType<typeof createFakeServer>,
    args: Record<string, unknown>,
    meta: Record<string, unknown>,
  ) {
    await rpc(server, "tools/call", { name: "create_charge", arguments: args, _meta: meta });
    await rpc(server, "tools/call", { name: "create_charge", arguments: args, _meta: meta });
  }

  it("passes the idempotency_key argument to the provider by default", async () => {
    const server = createFakeServer({ provider: keyedProvider() });
    await chargeTwice(server, { ...CHARGE, idempotency_key: "k" }, {});
    expect(server.provider.count("create_charge")).toBe(1);
    expect(server.provider.effects()[0]?.idempotencyKey).toBe("k");
    // The key is not part of the provider arguments.
    expect(server.provider.effects()[0]?.args).toEqual(CHARGE);
    expect(server.calls[0]).toMatchObject({ idempotencyKey: "k", keySource: "argument" });
  });

  it("ignores the argument when the server does not honor it", async () => {
    const server = createFakeServer({ provider: keyedProvider(), honorArgumentKey: false });
    await chargeTwice(server, { ...CHARGE, idempotency_key: "k" }, {});
    expect(server.provider.count("create_charge")).toBe(2);
    expect(server.calls[0]).toMatchObject({ idempotencyKey: null, keySource: null });
  });

  it("reads _meta.idempotencyKey only when configured", async () => {
    const off = createFakeServer({ provider: keyedProvider() });
    await chargeTwice(off, CHARGE, { idempotencyKey: "m" });
    expect(off.provider.count()).toBe(2);

    const on = createFakeServer({ provider: keyedProvider(), honorMetaKey: true });
    await chargeTwice(on, CHARGE, { idempotencyKey: "m" });
    expect(on.provider.count()).toBe(1);
    expect(on.calls[0]).toMatchObject({ idempotencyKey: "m", keySource: "meta" });
  });

  it("lets a per-tool setting override the server default", async () => {
    const server = createFakeServer({
      provider: keyedProvider(),
      honorArgumentKey: false,
      tools: { send_email: { honorArgumentKey: true } },
    });
    await rpc(server, "tools/call", {
      name: "send_email",
      arguments: { ...EMAIL, idempotency_key: "k" },
      _meta: {},
    });
    await rpc(server, "tools/call", {
      name: "send_email",
      arguments: { ...EMAIL, idempotency_key: "k" },
      _meta: {},
    });
    await chargeTwice(server, { ...CHARGE, idempotency_key: "k" }, {});
    expect(server.provider.count("send_email")).toBe(1);
    expect(server.provider.count("create_charge")).toBe(2);
  });
});
