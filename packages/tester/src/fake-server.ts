/**
 * Fake MCP server. Hand-rolled JSON-RPC 2.0 for MCP protocol 2026-07-28:
 * no sessions, and every request carries `params._meta`. One read tool and two mutating
 * tools, backed by a FakeProvider, with deterministic fault hooks (see faults.ts).
 */
import type { ToolAnnotations } from "@retrysafe/core";
import {
  MCP_PROTOCOL_VERSION as KIT_PROTOCOL_VERSION,
  SUPPORTED_MCP_PROTOCOL_VERSIONS as KIT_PROTOCOL_VERSIONS,
  negotiateProtocolVersion,
} from "@retrysafe/sdk";
import {
  FakeProvider,
  type ProviderEffect,
  type ProviderError,
  type ProviderResult,
} from "./fake-provider.ts";
import {
  type CommitInfo,
  FakeTransportError,
  type FaultKind,
  type FaultRule,
  type FaultSpec,
  ruleMatches,
  writeMarker,
} from "./faults.ts";

/**
 * The versions the fake server answers `initialize` with, newest first: a client that asks for
 * one of them gets it, any other gets what the hardened server kit's `negotiateProtocolVersion`
 * gives (the newest, or the oldest for a client asking for an older date). It is the kit's own
 * list and rule, so the two cannot drift. The fake server is stateless, so `requireMeta`
 * is a per-server setting and does not follow the negotiated version.
 */
export const SUPPORTED_MCP_PROTOCOL_VERSIONS: readonly string[] = KIT_PROTOCOL_VERSIONS;

export const MCP_PROTOCOL_VERSION: string = KIT_PROTOCOL_VERSION;

/** The `_meta` key RetrySafe uses for operation identity. */
export const OPERATION_META_KEY = "com.retrysafe/operation";

export type FakeToolName = "get_charge" | "create_charge" | "send_email";

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface JsonRpcNotification {
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface JsonRpcSuccess {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId | null;
  readonly result: unknown;
}

export interface JsonRpcFailure {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId | null;
  readonly error: { readonly code: number; readonly message: string; readonly data?: unknown };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

export function isJsonRpcFailure(response: JsonRpcResponse): response is JsonRpcFailure {
  return "error" in response;
}

export interface FakeToolConfig {
  /** Override the annotations the tool advertises. `null` advertises none. */
  readonly annotations?: ToolAnnotations | null;
  /** Pass the `idempotency_key` tool argument to the provider (default true). */
  readonly honorArgumentKey?: boolean;
  /** Read the key from `_meta.idempotencyKey` (default false). The argument wins if both exist. */
  readonly honorMetaKey?: boolean;
}

export interface FakeServerConfig {
  readonly name?: string;
  readonly version?: string;
  /** Default: a fresh in-memory provider with no idempotency on any operation. */
  readonly provider?: FakeProvider;
  readonly tools?: Readonly<Partial<Record<FakeToolName, FakeToolConfig>>>;
  /** Defaults for every tool, overridden per tool. */
  readonly honorArgumentKey?: boolean;
  readonly honorMetaKey?: boolean;
  readonly faults?: readonly FaultRule[];
  /** Reject any request without `params._meta` (required by 2026-07-28). Default false. */
  readonly requireMeta?: boolean;
  /** Called once for every tools/call that reached the server, as it is recorded. */
  readonly onCall?: (record: CallRecord) => void;
}

/** What the server saw for one delivered tools/call. */
export interface CallRecord {
  /** 1-based order of delivery across all tools. */
  readonly seq: number;
  readonly tool: string;
  /** 1-based attempt number for this tool; attempts that failed before dispatch count. */
  readonly callNumber: number;
  readonly requestId: JsonRpcId;
  /** Arguments exactly as received, including `idempotency_key`. */
  readonly arguments: Readonly<Record<string, unknown>>;
  /** `params._meta` exactly as received; undefined if absent. */
  readonly meta: Readonly<Record<string, unknown>> | undefined;
  /** The key the server actually used, and where it came from. */
  readonly idempotencyKey: string | null;
  readonly keySource: "argument" | "meta" | null;
  readonly fault: FaultKind | null;
}

export interface HandleOptions {
  /** Called when the response will not arrive until something external happens. */
  readonly onWithheld?: () => void;
}

interface ToolDefinition {
  readonly name: FakeToolName;
  readonly description: string;
  readonly mutating: boolean;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly required: readonly string[];
  readonly defaultAnnotations: ToolAnnotations | null;
}

const KEY_PROPERTY = {
  type: "string",
  description: "Optional idempotency key passed to the provider.",
} as const;

const TOOLS: Readonly<Record<FakeToolName, ToolDefinition>> = {
  get_charge: {
    name: "get_charge",
    description: "Fetch a charge by id.",
    mutating: false,
    properties: { id: { type: "string" } },
    required: ["id"],
    defaultAnnotations: { readOnlyHint: true },
  },
  create_charge: {
    name: "create_charge",
    description: "Create a charge.",
    mutating: true,
    properties: {
      amount: { type: "number" },
      currency: { type: "string" },
      customer: { type: "string" },
      idempotency_key: KEY_PROPERTY,
    },
    required: ["amount", "currency"],
    defaultAnnotations: null,
  },
  send_email: {
    name: "send_email",
    description: "Send an email.",
    mutating: true,
    properties: {
      to: { type: "string" },
      subject: { type: "string" },
      body: { type: "string" },
      idempotency_key: KEY_PROPERTY,
    },
    required: ["to", "subject", "body"],
    defaultAnnotations: null,
  },
};

const STRING_ARGS: Readonly<Record<FakeToolName, readonly string[]>> = {
  get_charge: ["id"],
  create_charge: ["currency"],
  send_email: ["to", "subject", "body"],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isToolName(name: string): name is FakeToolName {
  return Object.hasOwn(TOOLS, name);
}

function failure(id: JsonRpcId | null, code: number, message: string): JsonRpcFailure {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function toolError(id: JsonRpcId, error: ProviderError): JsonRpcSuccess {
  const payload = { error: { status: error.status, code: error.code, message: error.message } };
  return {
    jsonrpc: "2.0",
    id,
    result: {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(payload) }],
      structuredContent: payload,
    },
  };
}

/** A promise that never settles: the response is withheld until the process is killed. */
function never(): Promise<never> {
  return new Promise<never>(() => {});
}

export class FakeServer {
  readonly provider: FakeProvider;
  readonly #config: FakeServerConfig;
  readonly #attempts = new Map<string, number>();
  readonly #calls: CallRecord[] = [];
  #late: Array<() => void> = [];

  constructor(config: FakeServerConfig = {}) {
    this.#config = config;
    this.provider = config.provider ?? new FakeProvider();
  }

  /** Every tools/call that reached the server, in delivery order. */
  get calls(): readonly CallRecord[] {
    return [...this.#calls];
  }

  callsFor(tool: string): readonly CallRecord[] {
    return this.#calls.filter((c) => c.tool === tool);
  }

  /** Attempts made at a tool, including ones that failed before dispatch. */
  attempts(tool: string): number {
    return this.#attempts.get(tool) ?? 0;
  }

  /** Responses currently withheld by timeout-after-commit. */
  get lateResponseCount(): number {
    return this.#late.length;
  }

  /** Let every withheld timeout-after-commit response finally arrive. Returns how many. */
  releaseLateResponses(): number {
    const pending = this.#late;
    this.#late = [];
    for (const release of pending) release();
    return pending.length;
  }

  /** Handle a JSON-RPC message that may be a notification (no response). */
  async handleMessage(
    message: unknown,
    options: HandleOptions = {},
  ): Promise<JsonRpcResponse | null> {
    if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return failure(null, -32600, "Invalid Request");
    }
    const id = message.id;
    if (id === undefined) return null;
    if (typeof id !== "string" && typeof id !== "number") {
      return failure(null, -32600, "Invalid Request");
    }
    const params = isRecord(message.params) ? message.params : undefined;
    return this.handle(
      params === undefined
        ? { jsonrpc: "2.0", id, method: message.method }
        : { jsonrpc: "2.0", id, method: message.method, params },
      options,
    );
  }

  /**
   * Handle one request. Rejects with FakeTransportError when a fault makes the transport fail;
   * resolves with a JSON-RPC response otherwise (possibly late, see timeout-after-commit).
   */
  async handle(request: JsonRpcRequest, options: HandleOptions = {}): Promise<JsonRpcResponse> {
    const params = request.params;
    if (this.#config.requireMeta === true && !isRecord(params?._meta)) {
      return failure(request.id, -32602, "params._meta is required in protocol 2026-07-28");
    }
    switch (request.method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id: request.id,
          result: {
            protocolVersion: negotiateProtocolVersion(params?.protocolVersion),
            capabilities: { tools: {} },
            serverInfo: {
              name: this.#config.name ?? "retrysafe-fake-server",
              version: this.#config.version ?? "0.0.0",
            },
          },
        };
      case "ping":
        return { jsonrpc: "2.0", id: request.id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id: request.id, result: { tools: this.#listTools() } };
      case "tools/call":
        return this.#callTool(request, options);
      default:
        return failure(request.id, -32601, `Method not found: ${request.method}`);
    }
  }

  #listTools(): unknown[] {
    return Object.values(TOOLS).map((tool) => {
      const annotations = this.#annotationsFor(tool);
      return {
        name: tool.name,
        description: tool.description,
        inputSchema: {
          type: "object",
          properties: tool.properties,
          required: tool.required,
        },
        ...(annotations === null ? {} : { annotations }),
      };
    });
  }

  #annotationsFor(tool: ToolDefinition): ToolAnnotations | null {
    const override = this.#config.tools?.[tool.name]?.annotations;
    return override === undefined ? tool.defaultAnnotations : override;
  }

  #findFault(tool: string, callNumber: number): FaultSpec | null {
    const rule = this.#config.faults?.find((r) => ruleMatches(r, tool, callNumber));
    return rule?.fault ?? null;
  }

  async #callTool(request: JsonRpcRequest, options: HandleOptions): Promise<JsonRpcResponse> {
    const params = request.params;
    const name = typeof params?.name === "string" ? params.name : undefined;
    if (name === undefined || !isToolName(name)) {
      return failure(request.id, -32602, `Unknown tool: ${String(params?.name)}`);
    }
    const callNumber = this.attempts(name) + 1;
    this.#attempts.set(name, callNumber);
    const fault = this.#findFault(name, callNumber);

    if (fault?.kind === "fail-before-dispatch") {
      throw new FakeTransportError("not_sent", `fail-before-dispatch: ${name} call ${callNumber}`);
    }

    const rawArgs = params?.arguments;
    const args = isRecord(rawArgs) ? rawArgs : {};
    const meta = isRecord(params?._meta) ? params._meta : undefined;
    const tool = TOOLS[name];
    const toolConfig = this.#config.tools?.[name];
    const honorArgument = toolConfig?.honorArgumentKey ?? this.#config.honorArgumentKey ?? true;
    const honorMeta = toolConfig?.honorMetaKey ?? this.#config.honorMetaKey ?? false;
    let key: string | null = null;
    let keySource: CallRecord["keySource"] = null;
    if (tool.mutating && honorArgument && typeof args.idempotency_key === "string") {
      key = args.idempotency_key;
      keySource = "argument";
    } else if (tool.mutating && honorMeta && typeof meta?.idempotencyKey === "string") {
      key = meta.idempotencyKey;
      keySource = "meta";
    }

    const record: CallRecord = {
      seq: this.#calls.length + 1,
      tool: name,
      callNumber,
      requestId: request.id,
      arguments: structuredClone(args),
      meta: meta === undefined ? undefined : structuredClone(meta),
      idempotencyKey: key,
      keySource,
      fault: fault?.kind ?? null,
    };
    this.#calls.push(record);
    this.#config.onCall?.(record);

    const invalid = this.#validate(name, args);
    if (invalid !== null) return failure(request.id, -32602, invalid);

    if (fault?.kind === "reject-before-commit") {
      return toolError(request.id, {
        status: fault.status ?? 400,
        code: fault.code ?? "fake_rejected",
        message: fault.message ?? "Rejected before commit.",
      });
    }

    const { idempotency_key: _ignored, ...providerArgs } = args;
    let response: JsonRpcSuccess;
    if (tool.mutating) {
      const result = await this.#mutate(name, callNumber, providerArgs, key, fault, options);
      response = this.#toResponse(request.id, result);
    } else {
      await this.#holdIfNeeded(fault);
      const object = this.provider.get(String(args.id));
      response = this.#toResponse(
        request.id,
        object === undefined
          ? {
              ok: false,
              error: { status: 404, code: "resource_missing", message: "No such charge." },
            }
          : { ok: true, object, replayed: false },
      );
      await this.#afterCommit(
        fault,
        { tool: name, callNumber, effectId: null, committedAt: null },
        options,
      );
    }

    if (fault?.kind === "commit-then-drop") {
      throw new FakeTransportError("dropped", `commit-then-drop: ${name} call ${callNumber}`);
    }
    if (fault?.kind === "timeout-after-commit") {
      await new Promise<void>((resolve) => {
        this.#late.push(resolve);
        options.onWithheld?.();
      });
    }
    return response;
  }

  #validate(name: FakeToolName, args: Readonly<Record<string, unknown>>): string | null {
    for (const field of STRING_ARGS[name]) {
      if (typeof args[field] !== "string") return `Invalid params: ${field} must be a string`;
    }
    if (name === "create_charge" && typeof args.amount !== "number") {
      return "Invalid params: amount must be a number";
    }
    return null;
  }

  async #holdIfNeeded(fault: FaultSpec | null): Promise<void> {
    if (fault?.kind === "hold-before-commit") await fault.latch.wait();
  }

  async #mutate(
    tool: FakeToolName,
    callNumber: number,
    args: Readonly<Record<string, unknown>>,
    key: string | null,
    fault: FaultSpec | null,
    options: HandleOptions,
  ): Promise<ProviderResult> {
    return this.provider.execute(tool, args, {
      idempotencyKey: key,
      beforeCommit: () => this.#holdIfNeeded(fault),
      afterCommit: (effect: ProviderEffect) =>
        this.#afterCommit(
          fault,
          { tool, callNumber, effectId: effect.id, committedAt: effect.committedAt },
          options,
        ),
    });
  }

  async #afterCommit(
    fault: FaultSpec | null,
    info: CommitInfo,
    options: HandleOptions,
  ): Promise<void> {
    if (fault?.kind !== "process-kill") return;
    if (fault.markerFile !== undefined) writeMarker(fault.markerFile, info);
    await fault.onCommitted?.(info);
    if (fault.hang !== false) {
      options.onWithheld?.();
      await never();
    }
  }

  #toResponse(id: JsonRpcId, result: ProviderResult): JsonRpcSuccess {
    if (!result.ok) return toolError(id, result.error);
    return {
      jsonrpc: "2.0",
      id,
      result: {
        isError: false,
        content: [{ type: "text", text: JSON.stringify(result.object) }],
        structuredContent: result.object,
        _meta: { replayed: result.replayed },
      },
    };
  }
}

export function createFakeServer(config: FakeServerConfig = {}): FakeServer {
  return new FakeServer(config);
}
