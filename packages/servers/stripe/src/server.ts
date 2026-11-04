/**
 * The hardened Stripe MCP server: `create-refund`, `create-payment-intent`,
 * `create-customer`, `get-refund`, `list-events`.
 *
 * Writes go through core's guard with a ledger of their own. The operation ID is the
 * Idempotency-Key. After a lost reply the guard asks Stripe before anything else, by sending the
 * same request with the same key while Stripe still remembers it (24 hours). That is the only
 * recovery. When it is not possible, the action stays uncertain: a person checks and records what
 * they found with `retrysafe ops resolve`.
 *
 * There is no Events check. Stripe records the key on the event for an action, and the profiles
 * keep that as a documented capability, but two ways of matching an event to a call were tried and
 * rejected: an event with the same key could belong to another request, and a match on the charge
 * and amount could not tell a full refund from a partial one. A wrong "uncertain" costs a person
 * a look; an unsent refund reported as done costs money. `list-events` stays as a read-only tool.
 *
 * Provider error text is never passed on. Stripe's error message is free text and can echo
 * secrets, so replies and the ledger carry our own wording plus Stripe's error type and code.
 */
import {
  type Guard,
  type GuardDispatch,
  type Ledger,
  opsListCommand,
  type ReconciliationStrategy,
  readAnswerPayload,
  refundOperationIdRequiredText,
  replayStrategy,
  SAME_ACTION_ADVICE,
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
  type ToolCallContext,
  type ToolDefinition,
  type ToolResult,
  textResult,
} from "@retrysafe/sdk";
import { mapStripeResponse, stripeErrorCodes } from "./outcomes.js";

export const SERVER_NAME = "retrysafe-stripe";
export const SERVER_VERSION = "0.0.0";
export const DEFAULT_BASE_URL = "https://api.stripe.com";

/**
 * Thrown when the server is given a key that is not a Stripe test key. It never carries the key.
 * The name is kept from when only live prefixes were refused.
 */
export class LiveKeyError extends Error {
  constructor() {
    super(
      "Refusing to start: this Stripe key does not begin with sk_test_ or rk_test_, so it may be a live Stripe key. This server is for test mode only. Use a test key (sk_test_... or rk_test_...).",
    );
    this.name = "LiveKeyError";
  }
}

/** The only key beginnings the server starts with. Compared case-sensitively. */
export const TEST_KEY_PREFIXES: readonly string[] = ["sk_test_", "rk_test_"];

/**
 * An allow list, not a deny list: only a key that begins with a test prefix, exactly as Stripe
 * writes it, is accepted. Upper case, a live prefix, or any prefix this server does not know is
 * refused. Surrounding spaces are ignored.
 */
export function isTestKey(key: string): boolean {
  const trimmed = key.trim();
  return TEST_KEY_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

export interface StripeServerOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  /**
   * The ledger file. Default: `<server name>.db` in the per-user state folder
   * (`$XDG_STATE_HOME/retrysafe`, else `~/.retrysafe`), whatever folder the server starts in.
   * Only one server may use a ledger at a time; a second one refuses to start.
   */
  readonly ledgerPath?: string;
  readonly clock?: () => Date;
  readonly fetch?: FetchLike;
  readonly timeoutMs?: number;
  readonly profilesDir?: string;
}

export interface StripeServer {
  readonly server: McpServer;
  readonly ledger: Ledger;
  readonly guard: Guard;
  readonly recovered: readonly string[];
  /** Closes the ledger and releases its lock. */
  close(): void;
}

const OPERATION_ID_DESCRIPTION_OPTIONAL =
  "Optional. A name for this one action. Use the same operation_id, with exactly the same details, to retry it safely; use a new one only for a separate action. If you leave it out on the first try, the server makes one and returns it in the result: send that same one on every retry.";

const INSTRUCTIONS =
  "Hardened Stripe server (test mode only). If a write reports that the action may or may not have happened, do not repeat it with a new operation_id: that could do it twice, and a new operation_id is for a separate action only. Retry with the same operation_id and exactly the same details, which checks with Stripe first, but only for about 23 hours after the first try. After that, or if the reply says the action is blocked or that nothing can check it any more, a person should check with Stripe and record what they found with ops resolve; the reply names the exact command.";

/** A tool error. This server declares no output schema, so the payload is also structured. */
function toolError(code: string, message: string): ToolResult {
  return answerResult(message, { code, message }, false);
}

function formBody(fields: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) {
    if (value !== undefined) params.append(name, String(value));
  }
  return params.toString();
}

export function createStripeServer(options: StripeServerOptions): StripeServer {
  if (!isTestKey(options.apiKey)) throw new LiveKeyError();
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const profileOptions =
    options.profilesDir === undefined ? {} : { profilesDir: options.profilesDir };
  const refundProfile: HardenedProfile = loadHardenedProfile("stripe", "refunds.create", {
    toolName: "create-refund",
    ...profileOptions,
  });
  const intentProfile: HardenedProfile = loadHardenedProfile("stripe", "payment_intents.create", {
    toolName: "create-payment-intent",
    ...profileOptions,
  });
  // Customers have no profile of their own. Stripe's key rules are the same for every POST, so
  // customer creation is classified with the payment-intent profile (an additive create).
  const customerProfile: HardenedProfile = loadHardenedProfile("stripe", "payment_intents.create", {
    toolName: "create-customer",
    ...profileOptions,
  });
  // Profiles first: a configuration mistake stops the server before it touches the ledger.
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

  // Replay only. A lost write with no possible replay stays uncertain (see the top of this file).
  const strategies: readonly ReconciliationStrategy[] = [replayStrategy()];

  async function write(input: {
    readonly toolName: string;
    readonly path: string;
    readonly noun: string;
    readonly did: string;
    readonly hardened: HardenedProfile;
    readonly args: JsonObject;
    readonly operationId: string | undefined;
    readonly form: Record<string, string | number | undefined>;
    readonly context: ToolCallContext;
  }): Promise<ToolResult> {
    const body = formBody(input.form);
    // Set when Stripe says, during this call, that the key belongs to a different request.
    const seen: { conflict: { operationId: string; error: string } | null } = { conflict: null };
    const dispatch: GuardDispatch = async (dispatchContext) => {
      const outcome = await dispatchHttp(
        {
          method: "POST",
          url: `${baseUrl}${input.path}`,
          headers: {
            ...authHeaders,
            "content-type": "application/x-www-form-urlencoded",
            "idempotency-key": dispatchContext.idempotencyKey,
          },
          body,
        },
        mapStripeResponse,
        http,
      );
      if (outcome.kind === "key_mismatch") {
        seen.conflict = { operationId: dispatchContext.idempotencyKey, error: outcome.error };
      }
      return outcome;
    };
    const result = await runGuarded({
      guard,
      toolName: input.toolName,
      args: input.args,
      operationId: input.operationId,
      hardened: input.hardened,
      strategies,
      dispatch,
      noun: input.noun,
      did: input.did,
      context: input.context,
    });
    // A key-mismatch answer from Stripe is final. During the first send the guard already
    // reports it as a conflict. During a replay the check ends inconclusive, so it is reported
    // here as the same conflict rather than as plain uncertainty. The words are ours: Stripe's own
    // message text is never repeated.
    const conflict = seen.conflict;
    if (
      conflict !== null &&
      result.isError === true &&
      readAnswerPayload(result)?.code !== "idempotency_key_conflict"
    ) {
      const message = `${conflict.error} Operation ID: ${conflict.operationId}. ${SAME_ACTION_ADVICE}`;
      return answerResult(
        message,
        {
          code: "idempotency_key_conflict",
          operation_id: conflict.operationId,
          message,
        },
        input.context.declaresOutputSchema,
      );
    }
    return result;
  }

  async function read(path: string, noun: string): Promise<ToolResult> {
    const attempt = await sendHttp(
      { method: "GET", url: `${baseUrl}${path}`, headers: authHeaders },
      http,
    );
    if (attempt.kind !== "response") {
      return toolError(
        "provider_unreachable",
        `Could not read ${noun} from Stripe: ${redact(attempt.error, [options.apiKey])}`,
      );
    }
    const { status, json } = attempt.response;
    if (status >= 200 && status < 300 && isRecord(json)) {
      return textResult(`Read ${noun} from Stripe.`, json);
    }
    return toolError(
      "provider_error",
      redact(`Stripe answered ${status} when reading ${noun} (${stripeErrorCodes(json)}).`, [
        options.apiKey,
      ]),
    );
  }

  const tools: ToolDefinition[] = [
    {
      name: "create-refund",
      title: "Refund a charge or payment",
      description:
        "Refund a charge or a payment intent in Stripe test mode. operation_id is required: it names this one refund, and retrying with the same operation_id can never make a second refund, even if the reply was lost. A refund without an operation_id is refused. The server sends operation_id to Stripe as the Idempotency-Key. A retry with the same operation_id and exactly the same details returns the original refund; the same operation_id with different details is refused.",
      inputSchema: {
        type: "object",
        properties: {
          charge: { type: "string", minLength: 1, description: "The charge to refund (ch_...)." },
          payment_intent: {
            type: "string",
            minLength: 1,
            description: "The payment intent to refund (pi_...). Give this or charge, not both.",
          },
          amount: {
            type: "integer",
            minimum: 1,
            description: "Amount in the smallest currency unit. Leave out to refund everything.",
          },
          reason: {
            type: "string",
            enum: ["duplicate", "fraudulent", "requested_by_customer"],
            description: "Why the refund is made.",
          },
          operation_id: {
            type: "string",
            description:
              "Required. A name for this one refund. Same operation_id to retry; a new one for a different refund.",
          },
        },
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      operationIdArgument: OPERATION_ID_ARGUMENT,
      async handler(args, context) {
        if (context.operationId === undefined) {
          // The refusal names this server's own record, so the person (or agent) can list the
          // earlier refunds and find the ID that was used.
          return toolError(
            "operation_id_required",
            refundOperationIdRequiredText(
              opsListCommand({ serverId: SERVER_NAME, ledgerPath: ledger.path }),
            ),
          );
        }
        if ((args.charge === undefined) === (args.payment_intent === undefined)) {
          return toolError(
            "invalid_arguments",
            "Give either charge or payment_intent to refund, not both and not neither.",
          );
        }
        return write({
          toolName: "create-refund",
          path: "/v1/refunds",
          noun: "The refund",
          did: "created",
          hardened: refundProfile,
          args: intentArguments(args),
          operationId: context.operationId,
          form: {
            charge: args.charge as string | undefined,
            payment_intent: args.payment_intent as string | undefined,
            amount: args.amount as number | undefined,
            reason: args.reason as string | undefined,
          },
          context,
        });
      },
    },
    {
      name: "create-payment-intent",
      title: "Create a payment intent",
      description:
        "Create a payment intent in Stripe test mode. Retrying with the same operation_id never creates a second one.",
      inputSchema: {
        type: "object",
        properties: {
          amount: {
            type: "integer",
            minimum: 1,
            description: "Amount in the smallest currency unit.",
          },
          currency: {
            type: "string",
            minLength: 3,
            maxLength: 3,
            description: "Three-letter currency code, e.g. usd.",
          },
          customer: { type: "string", description: "Customer id (cus_...), optional." },
          operation_id: { type: "string", description: OPERATION_ID_DESCRIPTION_OPTIONAL },
        },
        required: ["amount", "currency"],
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      operationIdArgument: OPERATION_ID_ARGUMENT,
      async handler(args, context) {
        return write({
          toolName: "create-payment-intent",
          path: "/v1/payment_intents",
          noun: "The payment intent",
          did: "created",
          hardened: intentProfile,
          args: intentArguments(args),
          operationId: context.operationId,
          form: {
            amount: args.amount as number,
            currency: args.currency as string,
            customer: args.customer as string | undefined,
          },
          context,
        });
      },
    },
    {
      name: "create-customer",
      title: "Create a customer",
      description:
        "Create a customer in Stripe test mode. Retrying with the same operation_id never creates a second one.",
      inputSchema: {
        type: "object",
        properties: {
          email: { type: "string", minLength: 1, format: "email", description: "Customer email." },
          name: { type: "string", minLength: 1, description: "Customer name." },
          operation_id: { type: "string", description: OPERATION_ID_DESCRIPTION_OPTIONAL },
        },
        required: ["email", "name"],
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      operationIdArgument: OPERATION_ID_ARGUMENT,
      async handler(args, context) {
        return write({
          toolName: "create-customer",
          path: "/v1/customers",
          noun: "The customer",
          did: "created",
          hardened: customerProfile,
          args: intentArguments(args),
          operationId: context.operationId,
          form: { email: args.email as string, name: args.name as string },
          context,
        });
      },
    },
    {
      name: "get-refund",
      title: "Get one refund",
      description: "Get one refund by its id (re_...).",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", minLength: 1, description: "The refund id." } },
        required: ["id"],
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      async handler(args) {
        return read(`/v1/refunds/${encodeURIComponent(String(args.id))}`, "the refund");
      },
    },
    {
      name: "list-events",
      title: "List recent events",
      description: "List recent Stripe events, newest first, optionally of one type.",
      inputSchema: {
        type: "object",
        properties: {
          type: { type: "string", description: "Only events of this type, e.g. refund.created." },
          created_gte: {
            type: "integer",
            minimum: 0,
            description: "Only events created at or after this Unix time (seconds).",
          },
          limit: { type: "integer", minimum: 1, maximum: 100, description: "How many to return." },
          starting_after: {
            type: "string",
            description: "Return events older than this event id.",
          },
        },
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      async handler(args) {
        const query = new URLSearchParams();
        if (typeof args.type === "string") query.set("type", args.type);
        if (typeof args.created_gte === "number")
          query.set("created[gte]", String(args.created_gte));
        if (typeof args.limit === "number") query.set("limit", String(args.limit));
        if (typeof args.starting_after === "string")
          query.set("starting_after", args.starting_after);
        const suffix = query.size === 0 ? "" : `?${query}`;
        return read(`/v1/events${suffix}`, "the events");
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
