/**
 * A small MCP server over stdio for protocols 2026-07-28 and 2025-11-25: initialize, ping, tools/list and
 * tools/call, with newline-delimited JSON-RPC. No MCP SDK is used.
 *
 * What it does on purpose:
 * - Reads `_meta` from every request and hands it to the tool, so a caller's operation key
 *   (`com.retrysafe/operation`, `idempotencyKey`) reaches the tool handler.
 * - For a tool that takes an operation ID (`operationIdArgument`), reads it with core's one reader
 *   (`readOperationId`) before anything else, and refuses an ID that is not text, two different
 *   IDs, or a badly formed one with core's words, as a JSON-RPC "invalid params" error.
 * - Checks tool arguments against the tool's input schema. A bad call is a JSON-RPC
 *   "invalid params" error (-32602), which tells a RetrySafe proxy the tool never ran.
 * - Handles requests concurrently, so two calls with the same operation key really do overlap.
 * - Turns a handler that throws into a tool error that says the action may have happened.
 * - Tells a tool when its reply will not reach the client: a `notifications/cancelled` for the
 *   request (while it runs, or after it answered, since the client then ignores the answer), the
 *   client going away while it runs, or a failed write. A hardened tool records that, so the
 *   client's identical re-issue gets the original answer instead of running again. It also
 *   tells a tool when its reply was written, so a repeat answer can be marked delivered.
 * - Keeps that tracking per client connection (`connect`): request ids and cancels of one
 *   client never touch another client's calls.
 */
import {
  ANSWER_META_KEY,
  type LedgerRef,
  operationIdRefusalData,
  operationIdRefusalText,
  opsListCommand,
  readOperationId,
  TOOL_FAILURE_TEXT,
  type ToolAnnotations,
} from "@retrysafe/core";

/**
 * The MCP protocol versions a hardened server speaks, newest first (the official TypeScript
 * client 1.32.1 knows versions up to 2025-11-25). The first entry is the
 * version a server answers with when a client asks for one it does not know, except that a
 * client asking for an older date than the last entry gets the last entry
 * (`negotiateProtocolVersion`).
 *
 * Nothing in the kit differs between the two versions. It never required `_meta` (2026-07-28
 * does; 2025-11-25 does not), and it reads the operation ID the same way under both: the tool
 * argument, `_meta["com.retrysafe/operation"]`, `_meta.idempotencyKey`.
 */
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = ["2026-07-28", "2025-11-25"] as const;

export type McpProtocolVersion = (typeof SUPPORTED_MCP_PROTOCOL_VERSIONS)[number];

/** The newest version a hardened server supports. */
export const MCP_PROTOCOL_VERSION: McpProtocolVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS[0];

/** The oldest version a hardened server speaks (the last entry of the list above). */
const OLDEST_MCP_PROTOCOL_VERSION: McpProtocolVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS[1];

/**
 * The MCP lifecycle rule for `initialize`: if the client asked for a version this server
 * supports, answer with that version; otherwise answer with another version it supports.
 *
 * Which one, for a version it does not support: a client that asks for a dated version older
 * than the oldest one spoken here (some gateways built on older MCP libraries ask for
 * 2025-06-18) gets the oldest supported version, 2025-11-25, which such a client can accept.
 * Answering with the newest would make it drop the connection. Any other unknown version (a
 * newer date, no date, something that is not a date) gets the newest, 2026-07-28.
 */
export function negotiateProtocolVersion(requested: unknown): McpProtocolVersion {
  const known = SUPPORTED_MCP_PROTOCOL_VERSIONS.find((version) => version === requested);
  if (known !== undefined) return known;
  if (
    typeof requested === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(requested) &&
    requested < OLDEST_MCP_PROTOCOL_VERSION
  ) {
    return OLDEST_MCP_PROTOCOL_VERSION;
  }
  return MCP_PROTOCOL_VERSION;
}

export type JsonObject = Record<string, unknown>;

/** The slice of JSON Schema the argument check understands. */
export interface JsonSchema {
  readonly type?: "string" | "number" | "integer" | "boolean" | "object" | "array";
  readonly description?: string;
  readonly enum?: readonly (string | number | boolean)[];
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly items?: JsonSchema;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly format?: string;
  /** Any one of these must match. */
  readonly anyOf?: readonly JsonSchema[];
  readonly additionalProperties?: boolean;
}

export interface ToolResult {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly structuredContent?: JsonObject;
  readonly isError?: boolean;
  /**
   * Result-level metadata. A repeat answer carries its RetrySafe marker here, never in
   * `structuredContent`; RetrySafe's own answers carry their payload here under
   * `com.retrysafe/answer`.
   */
  readonly _meta?: JsonObject;
}

export interface ToolCallContext {
  /** `params._meta` of the request. An empty object when the caller sent none. */
  readonly meta: Readonly<JsonObject>;
  /**
   * For a tool with `operationIdArgument`: the caller's operation ID, read by core's reader from
   * that argument and `_meta`, or undefined when none was given. A call whose ID was refused
   * never reaches the handler. Always undefined for other tools.
   */
  readonly operationId: string | undefined;
  readonly requestId: string | number;
  /**
   * True when this tool declares an `outputSchema`. The kit knows it exactly, so a tool never has
   * to pass it on by hand. RetrySafe's own answers (see `answerResult`) leave out
   * `structuredContent` for such a tool.
   */
  readonly declaresOutputSchema: boolean;
  /**
   * Aborted when the client will not read this call's reply: it sent `notifications/cancelled`
   * for this request, or it went away while the call was running.
   */
  readonly replySignal: AbortSignal;
  /**
   * Registers a function to run if, after the tool answered, its reply did not reach the client:
   * a cancel for this request arrived afterwards, or the reply could not be written.
   */
  onReplyLost(listener: () => void): void;
  /**
   * Registers a function to run once the transport has written this call's reply, unless a
   * cancel for the request arrived first (the client then ignores the reply).
   */
  onReplyDelivered(listener: () => void): void;
}

export interface ToolDefinition {
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  readonly inputSchema: JsonSchema & { readonly type: "object" };
  /**
   * The shape of the tool's `structuredContent`, if it promises one. Listed in tools/list as is.
   * A repeat answer keeps `structuredContent` exactly as the original, so it still fits.
   */
  readonly outputSchema?: JsonSchema & { readonly type: "object" };
  readonly annotations?: ToolAnnotations;
  /**
   * The argument that carries this tool's operation ID, if it takes one. The ID is then read
   * from it and from `_meta` before the arguments are checked, and handed to the handler as
   * `context.operationId`.
   */
  readonly operationIdArgument?: string;
  readonly handler: (args: JsonObject, context: ToolCallContext) => Promise<ToolResult>;
}

export interface McpServerOptions {
  readonly name: string;
  readonly version: string;
  readonly instructions?: string;
  readonly tools: readonly ToolDefinition[];
  /**
   * The server's own record, named in the `retrysafe ops list` command an operation-ID refusal
   * prints. Without it the command names no record.
   */
  readonly ledgerRef?: LedgerRef;
}

/** One client's view of the server: its own request ids, cancels and reply tracking. */
export interface McpConnection {
  /**
   * Answers one JSON-RPC message. Resolves to nothing for a notification. A
   * `notifications/cancelled` is applied to this connection's tool call it names (see
   * ToolCallContext).
   */
  handle(message: unknown): Promise<JsonObject | undefined>;
  /** The transport could not deliver the reply to this request. */
  replyLost(requestId: string | number): void;
  /** The transport wrote the reply to this request. */
  replyDelivered(requestId: string | number): void;
  /** The client went away: no call of this connection still running can deliver its reply. */
  clientGone(): void;
}

/**
 * The server. Its own `handle`, `replyLost`, `replyDelivered` and `clientGone` act on one
 * default connection; a transport that may serve more than one client calls `connect` for each.
 */
export interface McpServer extends McpConnection {
  /** A new client connection, with tracking separate from every other connection. */
  connect(): McpConnection;
}

export function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function textResult(
  text: string,
  structuredContent?: JsonObject,
  isError = false,
): ToolResult {
  return {
    content: [{ type: "text", text }],
    ...(structuredContent === undefined ? {} : { structuredContent }),
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * One of RetrySafe's own answers (uncertain, did not run, a conflict, an internal error) as a tool
 * result marked as an error. The machine-readable payload is always in
 * `_meta["com.retrysafe/answer"]`. It is also the `structuredContent` only when the tool declares
 * no `outputSchema`: a client checks any structured content it gets against the tool's schema,
 * even on an error, and the payload does not fit one.
 */
export function answerResult(
  text: string,
  payload: JsonObject,
  declaresOutputSchema: boolean,
): ToolResult {
  return {
    isError: true,
    content: [{ type: "text", text }],
    ...(declaresOutputSchema ? {} : { structuredContent: payload }),
    _meta: { [ANSWER_META_KEY]: payload },
  };
}

/** Plain-language problems with `value`, or an empty list when it fits `schema`. */
export function validateAgainstSchema(
  schema: JsonSchema,
  value: unknown,
  path = "arguments",
): string[] {
  const problems: string[] = [];
  if (schema.anyOf !== undefined) {
    const options = schema.anyOf.map((option) => validateAgainstSchema(option, value, path));
    if (!options.some((found) => found.length === 0)) {
      problems.push(
        `${path} must match one of the allowed shapes: ${options.map((o) => o.join("; ")).join(" | ")}`,
      );
    }
    return problems;
  }
  switch (schema.type) {
    case "string": {
      if (typeof value !== "string") return [`${path} must be a string`];
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        problems.push(`${path} must be at least ${schema.minLength} characters`);
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        problems.push(`${path} must be at most ${schema.maxLength} characters`);
      }
      if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
        problems.push(`${path} has an unexpected format`);
      }
      break;
    }
    case "number":
    case "integer": {
      if (typeof value !== "number" || !Number.isFinite(value)) return [`${path} must be a number`];
      if (schema.type === "integer" && !Number.isInteger(value)) {
        problems.push(`${path} must be a whole number`);
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        problems.push(`${path} must be at least ${schema.minimum}`);
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        problems.push(`${path} must be at most ${schema.maximum}`);
      }
      break;
    }
    case "boolean":
      if (typeof value !== "boolean") return [`${path} must be true or false`];
      break;
    case "array": {
      if (!Array.isArray(value)) return [`${path} must be a list`];
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        problems.push(`${path} must have at least ${schema.minItems} item(s)`);
      }
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        problems.push(`${path} must have at most ${schema.maxItems} item(s)`);
      }
      if (schema.items !== undefined) {
        const items = schema.items;
        value.forEach((item, index) => {
          problems.push(...validateAgainstSchema(items, item, `${path}[${index}]`));
        });
      }
      break;
    }
    case "object": {
      if (!isRecord(value)) return [`${path} must be an object`];
      for (const name of schema.required ?? []) {
        if (value[name] === undefined) problems.push(`${path}.${name} is required`);
      }
      for (const [name, propertySchema] of Object.entries(schema.properties ?? {})) {
        const field = value[name];
        if (field !== undefined) {
          problems.push(...validateAgainstSchema(propertySchema, field, `${path}.${name}`));
        }
      }
      if (schema.additionalProperties === false) {
        const known = new Set(Object.keys(schema.properties ?? {}));
        for (const name of Object.keys(value)) {
          if (!known.has(name)) problems.push(`${path}.${name} is not a known argument`);
        }
      }
      break;
    }
    case undefined:
      break;
  }
  if (schema.enum !== undefined && !schema.enum.some((allowed) => allowed === value)) {
    problems.push(`${path} must be one of: ${schema.enum.join(", ")}`);
  }
  return problems;
}

const RPC_PARSE_ERROR = -32700;
const RPC_INVALID_REQUEST = -32600;
const RPC_METHOD_NOT_FOUND = -32601;
const RPC_INVALID_PARAMS = -32602;

function rpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: JsonObject,
): JsonObject {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

/**
 * The `_meta` key under which a hardened server declares, in tools/list, how it receives an
 * operation ID: the value `arg:<name>` means the tool takes it as the argument `<name>`. A
 * RetrySafe runtime in front of the server treats this as the server's own word about itself,
 * which is untrusted: it uses it only to read the agent's operation ID from that argument, never
 * to send a call again. Sending again needs the operator's own carrier setting. The runtime reads
 * the same key (see `CARRIER_META_KEY` in @retrysafe/proxy).
 */
export const CARRIER_META_KEY = "com.retrysafe/carrier";

function toolListing(tool: ToolDefinition): JsonObject {
  return {
    name: tool.name,
    ...(tool.title === undefined ? {} : { title: tool.title }),
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
    ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
    ...(tool.operationIdArgument === undefined
      ? {}
      : { _meta: { [CARRIER_META_KEY]: `arg:${tool.operationIdArgument}` } }),
  };
}

const UNEXPECTED_FAILURE_TEXT = TOOL_FAILURE_TEXT;

/** A map key that keeps the number 1 and the string "1" apart. */
function idKey(id: string | number): string {
  return `${typeof id}:${id}`;
}

/** How many answered tool calls are remembered for a late cancel or a failed write. */
const MAX_ANSWERED = 1_000;

function runAll(listeners: readonly (() => void)[]): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // A failing listener must not stop the others or the server.
    }
  }
}

/** An answered tool call whose reply may still turn out lost, or be reported written. */
interface Answered {
  readonly controller: AbortController;
  readonly lost: Array<() => void>;
  readonly delivered: Array<() => void>;
}

export function createMcpServer(options: McpServerOptions): McpServer {
  const tools = new Map(options.tools.map((tool) => [tool.name, tool]));

  function connect(): McpConnection {
    /** This connection's tool calls still running, by request id. */
    const running = new Map<string, Set<AbortController>>();
    /** This connection's answered tool calls, by request id. */
    const answered = new Map<string, Answered>();

    function runLost(key: string): void {
      const entry = answered.get(key);
      if (entry === undefined) return;
      answered.delete(key);
      entry.controller.abort();
      runAll(entry.lost);
    }

    function cancelled(message: JsonObject): void {
      const params = message.params;
      if (!isRecord(params)) return;
      const id = params.requestId;
      if (typeof id !== "string" && typeof id !== "number") return;
      const key = idKey(id);
      for (const controller of running.get(key) ?? []) controller.abort();
      runLost(key);
    }

    async function callTool(
      id: string | number,
      params: JsonObject,
      meta: JsonObject,
    ): Promise<JsonObject> {
      const name = params.name;
      if (typeof name !== "string")
        return rpcError(id, RPC_INVALID_PARAMS, "tools/call needs a name");
      const tool = tools.get(name);
      if (tool === undefined) return rpcError(id, RPC_INVALID_PARAMS, `Unknown tool: ${name}`);
      const args = params.arguments === undefined ? {} : params.arguments;
      let operationId: string | undefined;
      if (tool.operationIdArgument !== undefined) {
        // Before the argument check: its "must be a string" would read as "send this number as
        // text", which can make the action run twice. Core's words say which ID to send.
        const reading = readOperationId({
          argument: {
            name: tool.operationIdArgument,
            value: isRecord(args) ? args[tool.operationIdArgument] : undefined,
          },
          meta,
        });
        if (reading.kind === "refused") {
          return rpcError(
            id,
            RPC_INVALID_PARAMS,
            operationIdRefusalText(reading.reason, opsListCommand(options.ledgerRef)),
            { ...operationIdRefusalData(reading) },
          );
        }
        operationId = reading.kind === "id" ? reading.operationId : undefined;
      }
      const problems = validateAgainstSchema(tool.inputSchema, args);
      if (problems.length > 0 || !isRecord(args)) {
        return rpcError(
          id,
          RPC_INVALID_PARAMS,
          `Invalid arguments for ${name}: ${problems.join("; ")}`,
        );
      }
      const key = idKey(id);
      answered.delete(key);
      const controller = new AbortController();
      let mine = running.get(key);
      if (mine === undefined) {
        mine = new Set();
        running.set(key, mine);
      }
      mine.add(controller);
      const lostListeners: Array<() => void> = [];
      const deliveredListeners: Array<() => void> = [];
      let result: ToolResult;
      try {
        result = await tool.handler(args, {
          meta,
          operationId,
          requestId: id,
          declaresOutputSchema: tool.outputSchema !== undefined,
          replySignal: controller.signal,
          onReplyLost: (listener) => {
            lostListeners.push(listener);
          },
          onReplyDelivered: (listener) => {
            deliveredListeners.push(listener);
          },
        });
      } catch {
        // Never echo the error: it can carry request details. The handler did not decide, so the
        // action may have happened.
        result = answerResult(
          UNEXPECTED_FAILURE_TEXT,
          { code: "internal_error", message: UNEXPECTED_FAILURE_TEXT },
          tool.outputSchema !== undefined,
        );
      } finally {
        mine.delete(controller);
        if (mine.size === 0) running.delete(key);
      }
      if (lostListeners.length > 0 || deliveredListeners.length > 0) {
        answered.set(key, { controller, lost: lostListeners, delivered: deliveredListeners });
        if (answered.size > MAX_ANSWERED) {
          const oldest = answered.keys().next();
          if (!oldest.done) answered.delete(oldest.value);
        }
      }
      return { jsonrpc: "2.0", id, result };
    }

    return {
      async handle(message) {
        if (!isRecord(message) || typeof message.method !== "string") {
          // A reply to something we never asked, or garbage.
          if (isRecord(message) && message.method === undefined && "id" in message)
            return undefined;
          return rpcError(null, RPC_INVALID_REQUEST, "Not a JSON-RPC request");
        }
        const id = message.id;
        const isRequest = typeof id === "string" || typeof id === "number";
        if (!isRequest) {
          if (message.method === "notifications/cancelled") cancelled(message);
          return undefined; // notifications get no reply
        }
        const params = isRecord(message.params) ? message.params : {};
        const meta = isRecord(params._meta) ? params._meta : {};
        switch (message.method) {
          case "initialize":
            return {
              jsonrpc: "2.0",
              id,
              result: {
                protocolVersion: negotiateProtocolVersion(params.protocolVersion),
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: options.name, version: options.version },
                ...(options.instructions === undefined
                  ? {}
                  : { instructions: options.instructions }),
              },
            };
          case "ping":
            return { jsonrpc: "2.0", id, result: {} };
          case "tools/list":
            return { jsonrpc: "2.0", id, result: { tools: options.tools.map(toolListing) } };
          case "tools/call":
            return callTool(id, params, meta);
          default:
            return rpcError(id, RPC_METHOD_NOT_FOUND, `Method not found: ${message.method}`);
        }
      },
      replyLost(requestId) {
        runLost(idKey(requestId));
      },
      replyDelivered(requestId) {
        const entry = answered.get(idKey(requestId));
        // A cancel that came first means the client ignores this reply: nothing to report.
        if (entry === undefined || entry.controller.signal.aborted) return;
        // Kept for a cancel that arrives later; each delivered listener runs once.
        runAll(entry.delivered.splice(0));
      },
      clientGone() {
        for (const set of running.values()) for (const controller of set) controller.abort();
      },
    };
  }

  const defaultConnection = connect();
  return {
    handle: (message) => defaultConnection.handle(message),
    replyLost: (requestId) => defaultConnection.replyLost(requestId),
    replyDelivered: (requestId) => defaultConnection.replyDelivered(requestId),
    clientGone: () => defaultConnection.clientGone(),
    connect,
  };
}

export interface StdioStreams {
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
}

/**
 * Serves `server` over newline-delimited JSON-RPC until the input ends and every call that was
 * already running has answered. Each call to serveStdio is its own client connection.
 */
export async function serveStdio(server: McpServer, streams: StdioStreams): Promise<void> {
  const { input, output } = streams;
  const connection = server.connect();
  const running = new Set<Promise<void>>();
  let buffer = "";

  const send = (message: JsonObject): void => {
    const id = message.id;
    const isId = typeof id === "string" || typeof id === "number";
    const lost = () => {
      if (isId) connection.replyLost(id);
    };
    try {
      output.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) lost();
        else if (isId) connection.replyDelivered(id);
      });
    } catch {
      lost();
    }
  };

  const dispatchLine = (text: string): void => {
    if (text.trim() === "") return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      send(rpcError(null, RPC_PARSE_ERROR, "Parse error"));
      return;
    }
    const work = connection
      .handle(message)
      .then((reply) => {
        if (reply !== undefined) send(reply);
      })
      .catch(() => {
        const id =
          isRecord(message) && (typeof message.id === "string" || typeof message.id === "number")
            ? message.id
            : null;
        send(rpcError(id, -32603, TOOL_FAILURE_TEXT));
      })
      .finally(() => {
        running.delete(work);
      });
    running.add(work);
  };

  await new Promise<void>((resolve, reject) => {
    input.setEncoding("utf8");
    input.on("data", (chunk: string | Buffer) => {
      buffer += String(chunk);
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        dispatchLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    });
    input.on("end", () => resolve());
    input.on("error", reject);
  });
  dispatchLine(buffer);
  // The client closed its side: calls still running cannot deliver their replies.
  connection.clientGone();
  while (running.size > 0) await Promise.allSettled([...running]);
}
