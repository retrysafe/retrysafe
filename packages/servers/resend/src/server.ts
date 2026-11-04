/**
 * The hardened Resend MCP server: `send-email`, `list-emails`, `get-email`.
 *
 * Sending goes through core's guard with a ledger of its own, so a lost reply is never followed
 * by a blind second send. The operation ID is the Idempotency-Key. After a lost reply the guard
 * asks Resend before it does anything else, by sending the same request with the same key while
 * Resend still remembers the key. That is the only recovery. When it is not possible, the send
 * stays uncertain: a person checks and records what they found.
 *
 * There is no list scan. Resend's recent list has no filters, and matching on recipient and
 * subject took another system's email for ours. Each send
 * carries its operation ID as the tag `retrysafe_operation`, which a future scan could check on
 * the retrieved email; it is not used until that is proven against the real Resend.
 *
 * Provider error text is never passed on. Resend's error message is free text and can echo
 * secrets, so replies and the ledger carry our own wording plus Resend's error name.
 */
import {
  type Guard,
  type GuardDispatch,
  type Ledger,
  type ReconciliationStrategy,
  replayStrategy,
} from "@retrysafe/core";
import {
  answerResult,
  createMcpServer,
  createServerGuard,
  dispatchHttp,
  type FetchLike,
  type HardenedProfile,
  type HttpClientOptions,
  intentArguments,
  isRecord,
  type JsonObject,
  loadHardenedProfile,
  type McpServer,
  OPERATION_ID_ARGUMENT,
  openServerLedger,
  redact,
  runGuarded,
  sendHttp,
  serverLedgerPath,
  type ToolDefinition,
  type ToolResult,
  textResult,
} from "@retrysafe/sdk";
import { errorCodes, mapResendResponse } from "./outcomes.js";

export const SERVER_NAME = "retrysafe-resend";
export const SERVER_VERSION = "0.0.0";
export const DEFAULT_BASE_URL = "https://api.resend.com";
const SEND_TOOL = "send-email";

/** The Resend tag that carries the operation ID on every send. */
export const OPERATION_TAG = "retrysafe_operation";

/**
 * The tags sent with an email: the operation ID, when it fits Resend's tag rules (ASCII letters,
 * numbers, underscores or dashes, at most 256 characters). An ID that does not fit is not sent as
 * a tag, so Resend never rejects a send because of it; such a send simply has no tag to find.
 */
export function operationTags(operationId: string): JsonObject[] {
  return /^[A-Za-z0-9_-]{1,256}$/.test(operationId)
    ? [{ name: OPERATION_TAG, value: operationId }]
    : [];
}

export interface ResendServerOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  /**
   * The ledger file. Default: `<server name>.db` in the per-user state folder
   * (`$XDG_STATE_HOME/retrysafe`, else `~/.retrysafe`), whatever folder the server starts in.
   * Only one server may use a ledger at a time; a second one refuses to start.
   */
  readonly ledgerPath?: string;
  /** Replaceable for tests. */
  readonly clock?: () => Date;
  readonly fetch?: FetchLike;
  readonly timeoutMs?: number;
  readonly profilesDir?: string;
}

export interface ResendServer {
  readonly server: McpServer;
  readonly ledger: Ledger;
  readonly guard: Guard;
  /** Operations that were in flight when the last process stopped; now uncertain. */
  readonly recovered: readonly string[];
  /** Closes the ledger and releases its lock. */
  close(): void;
}

const OPERATION_ID_DESCRIPTION =
  "Optional. A name for this one send. Use the same operation_id, with exactly the same email, to retry it safely; use a new one only for a separate email. If you leave it out on the first try, the server makes one and returns it in the result: send that same one on every retry.";

const INSTRUCTIONS =
  "Hardened Resend server. If send-email reports that an email may or may not have been sent, do not send it again with a new operation_id: that could send it twice, and a new operation_id is for a separate email only. Retry with the same operation_id and exactly the same email, which checks with Resend first, but only for about 23 hours after the first try. After that, or if the reply says the send is blocked or that nothing can check it any more, a person should check with Resend and record what they found with ops resolve; the reply names the exact command.";

/** A tool error. This server declares no output schema, so the payload is also structured. */
function toolError(code: string, message: string): ToolResult {
  return answerResult(message, { code, message }, false);
}

export function createResendServer(options: ResendServerOptions): ResendServer {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  // The profile first: a configuration mistake stops the server before it touches the ledger.
  const hardened: HardenedProfile = loadHardenedProfile("resend", "emails.send", {
    toolName: SEND_TOOL,
    ...(options.profilesDir === undefined ? {} : { profilesDir: options.profilesDir }),
  });
  const opened = openServerLedger(serverLedgerPath(SERVER_NAME, options.ledgerPath));
  const { ledger, recovered } = opened;
  const guard = createServerGuard(ledger, SERVER_NAME, options.clock);
  const http: HttpClientOptions = {
    secrets: [options.apiKey],
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  };
  const authHeaders = {
    authorization: `Bearer ${options.apiKey}`,
    "user-agent": `${SERVER_NAME}/${SERVER_VERSION}`,
  };
  // Replay only. A lost send with no possible replay stays uncertain (see the top of this file).
  const strategies: readonly ReconciliationStrategy[] = [replayStrategy()];

  async function read(path: string, noun: string): Promise<ToolResult> {
    const attempt = await sendHttp(
      { method: "GET", url: `${baseUrl}${path}`, headers: authHeaders },
      http,
    );
    if (attempt.kind !== "response") {
      return toolError(
        "provider_unreachable",
        `Could not read ${noun} from Resend: ${redact(attempt.error, [options.apiKey])}`,
      );
    }
    const { status, json } = attempt.response;
    if (status >= 200 && status < 300 && isRecord(json)) {
      return textResult(`Read ${noun} from Resend.`, json);
    }
    return toolError(
      "provider_error",
      redact(`Resend answered ${status} when reading ${noun} (${errorCodes(json)}).`, [
        options.apiKey,
      ]),
    );
  }

  const tools: ToolDefinition[] = [
    {
      name: SEND_TOOL,
      title: "Send an email",
      description:
        "Send an email through Resend. Safe to retry: pass the same operation_id and a lost reply cannot cause a second email. Give text, html, or both.",
      inputSchema: {
        type: "object",
        properties: {
          from: {
            type: "string",
            minLength: 1,
            description: "Sender, e.g. 'Name <you@example.com>'.",
          },
          to: {
            anyOf: [
              { type: "string", minLength: 1 },
              { type: "array", items: { type: "string", minLength: 1 }, minItems: 1 },
            ],
            description: "One recipient address or a list of them.",
          },
          subject: { type: "string", description: "Subject line." },
          text: { type: "string", description: "Plain-text body." },
          html: { type: "string", description: "HTML body." },
          operation_id: { type: "string", description: OPERATION_ID_DESCRIPTION },
        },
        required: ["from", "to", "subject"],
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      operationIdArgument: OPERATION_ID_ARGUMENT,
      async handler(args, context) {
        if (args.text === undefined && args.html === undefined) {
          return toolError("invalid_arguments", "Give the email a body: text, html, or both.");
        }
        const intent = intentArguments(args);
        const body: JsonObject = {};
        for (const field of ["from", "to", "subject", "text", "html"]) {
          if (intent[field] !== undefined) body[field] = intent[field];
        }
        const dispatch: GuardDispatch = (dispatchContext) => {
          // The tag comes from the operation ID, so a replay sends exactly the same body.
          const tags = operationTags(dispatchContext.operationId);
          return dispatchHttp(
            {
              method: "POST",
              url: `${baseUrl}/emails`,
              headers: {
                ...authHeaders,
                "content-type": "application/json",
                "idempotency-key": dispatchContext.idempotencyKey,
              },
              body: JSON.stringify(tags.length === 0 ? body : { ...body, tags }),
            },
            mapResendResponse,
            http,
          );
        };
        return runGuarded({
          guard,
          toolName: SEND_TOOL,
          args: intent,
          operationId: context.operationId,
          hardened,
          strategies,
          dispatch,
          noun: "The email",
          did: "sent",
          context,
        });
      },
    },
    {
      name: "list-emails",
      title: "List recent emails",
      description: "List recently sent emails, newest first.",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 100, description: "How many to return." },
          after: { type: "string", description: "Return emails older than this email id." },
        },
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      async handler(args) {
        const query = new URLSearchParams();
        if (typeof args.limit === "number") query.set("limit", String(args.limit));
        if (typeof args.after === "string") query.set("after", args.after);
        const suffix = query.size === 0 ? "" : `?${query}`;
        return read(`/emails${suffix}`, "the list of emails");
      },
    },
    {
      name: "get-email",
      title: "Get one email",
      description: "Get one sent email by its id.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", minLength: 1, description: "The email id." } },
        required: ["id"],
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      async handler(args) {
        return read(`/emails/${encodeURIComponent(String(args.id))}`, "the email");
      },
    },
  ];

  return {
    server: createMcpServer({
      ledgerRef: { serverId: SERVER_NAME, ledgerPath: ledger.path },
      name: SERVER_NAME,
      version: SERVER_VERSION,
      instructions: INSTRUCTIONS,
      tools,
    }),
    ledger,
    guard,
    recovered,
    close: () => opened.close(),
  };
}
