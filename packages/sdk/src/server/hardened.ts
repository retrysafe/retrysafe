/**
 * What the hardened servers share: reading their Effect Profile, running a mutating call through core's guard, and turning the guard's answer
 * into an MCP tool result a person or an agent can act on.
 */
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireLedgerLock,
  type Classification,
  checkKeyTtlMs,
  classify,
  conflictRefusalText,
  createGuard,
  defaultLedgerPath,
  type Guard,
  type GuardDispatch,
  type GuardResult,
  inProgressText,
  type Ledger,
  type LedgerLock,
  openLedger,
  REPEAT_META_KEY,
  type ReconciliationStrategy,
  RetrySafeError,
  repeatMarker,
  repeatText,
  repeatWithoutResultText,
  SAME_ACTION_ADVICE,
} from "@retrysafe/core";
import {
  bundledProfilesDir,
  loadProfile,
  type Profile,
  parseDuration,
  toProfileFacts,
} from "@retrysafe/profiles";
import {
  answerResult,
  isRecord,
  type JsonObject,
  type ToolCallContext,
  type ToolResult,
  textResult,
} from "./mcp.js";

export interface HardenedProfile {
  readonly profile: Profile;
  readonly classification: Classification;
  /** How long the provider remembers a key, from the profile's idempotency ttl. */
  readonly keyTtlMs: number;
}

/**
 * Finds the `profiles` folder: RETRYSAFE_PROFILES_DIR when set, then the profiles shipped inside
 * the @retrysafe/profiles package (an npm install), otherwise the nearest one above this file
 * (the repository layout).
 */
export function findProfilesDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.RETRYSAFE_PROFILES_DIR;
  if (fromEnv !== undefined && fromEnv !== "") return resolve(fromEnv);
  const bundled = bundledProfilesDir();
  if (bundled !== undefined) return bundled;
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 10; depth++) {
    const candidate = join(dir, "profiles");
    // The `stripe` folder is what marks the profiles folder. A README does not: the profiles
    // package folder (packages/profiles) has one too.
    if (existsSync(join(candidate, "stripe"))) {
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    "Could not find the Effect Profiles folder. Set RETRYSAFE_PROFILES_DIR to the profiles folder.",
  );
}

/**
 * Loads `<provider>/<operation>.yaml` and classifies the tool for a hardened server, which
 * places the idempotency key itself. Throws if the profile has no usable key lifetime: without
 * one the guard could never replay safely, and a hardened server must not start half-configured.
 */
export function loadHardenedProfile(
  provider: string,
  operation: string,
  options: { readonly profilesDir?: string; readonly toolName: string },
): HardenedProfile {
  const dir = options.profilesDir ?? findProfilesDir();
  const profile = loadProfile(join(dir, provider, `${operation}.yaml`));
  const keyTtlMs = parseDuration(profile.idempotency.ttl);
  if (keyTtlMs === null) {
    throw new Error(`Profile ${provider}/${operation} has no usable idempotency ttl.`);
  }
  checkKeyTtlMs(keyTtlMs, `The idempotency ttl in profile ${provider}/${operation}`);
  const classification = classify({
    toolName: options.toolName,
    serverTrusted: false,
    profile: toProfileFacts(profile, { hardenedServer: true }),
  });
  if (!classification.mutating || classification.policy !== "reuse_key") {
    throw new Error(
      `Profile ${provider}/${operation} does not give a hardened server a key it controls (policy ${classification.policy}).`,
    );
  }
  return { profile, classification, keyTtlMs };
}

/**
 * Where a hardened server keeps its ledger: `ledgerPath` when given (RETRYSAFE_LEDGER), else
 * `<server name>.db` in the per-user state folder (`$XDG_STATE_HOME/retrysafe`, else
 * `~/.retrysafe`). It never depends on the folder the server was started from.
 */
export function serverLedgerPath(serverName: string, ledgerPath?: string): string {
  return ledgerPath === undefined ? defaultLedgerPath(serverName) : resolve(ledgerPath);
}

export interface ServerLedger {
  readonly ledger: Ledger;
  readonly recovered: string[];
  /** Closes the ledger, then releases the lock. Safe to call more than once. */
  close(): void;
}

/**
 * Takes the ledger's lock, opens (and creates the folder for) the ledger, and turns anything
 * left in flight into uncertain. A second server on the same ledger refuses to start with a
 * LedgerLockedError, before it opens the ledger or runs recovery, so it can never mark a live
 * call of the first one uncertain.
 */
export function openServerLedger(path: string): ServerLedger {
  const full = resolve(path);
  mkdirSync(dirname(full), { recursive: true });
  const lock: LedgerLock = acquireLedgerLock(full, {
    what: "RetrySafe server or runtime",
    otherLedger: "set RETRYSAFE_LEDGER to a different file",
  });
  let ledger: Ledger;
  let recovered: string[];
  try {
    ledger = openLedger(full);
    try {
      // Safe here: we hold the only lock, so no live call can be mistaken for a dead one.
      recovered = ledger.recover();
    } catch (error) {
      ledger.close();
      throw error;
    }
  } catch (error) {
    lock.release();
    throw error;
  }
  let closed = false;
  return {
    ledger,
    recovered,
    close() {
      if (closed) return;
      closed = true;
      try {
        ledger.close();
      } finally {
        lock.release();
      }
    },
  };
}

/**
 * The argument every hardened tool that changes something takes its operation ID in. The server
 * reads it, with `_meta`, through core's `readOperationId` only (see `ToolDefinition`'s
 * `operationIdArgument`): there is no other operation-ID parsing in the kit or the servers.
 */
export const OPERATION_ID_ARGUMENT = "operation_id";

/** Tool arguments without the fields that name the operation, for the ledger's argument hash. */
export function intentArguments(args: JsonObject): JsonObject {
  const rest: JsonObject = {};
  for (const [name, value] of Object.entries(args)) {
    if (name !== OPERATION_ID_ARGUMENT && value !== undefined) rest[name] = value;
  }
  return rest;
}

export interface GuardedCall {
  readonly guard: Guard;
  readonly toolName: string;
  readonly args: JsonObject;
  readonly operationId: string | undefined;
  readonly hardened: HardenedProfile;
  readonly strategies: readonly ReconciliationStrategy[];
  readonly dispatch: GuardDispatch;
  /** What to call the thing that was done, as the start of a sentence, e.g. "The refund". */
  readonly noun: string;
  /** What was done to it, in the past tense: "created" or "sent". Default "done". */
  readonly did?: string;
  /**
   * True when the tool declares an `outputSchema`. Taken from `context` when that is given (the
   * kit knows it exactly); set it only when there is no context. A repeat answer with no stored
   * result is then an error in words, and RetrySafe's own answers leave out `structuredContent`,
   * because RetrySafe cannot make a structured result that fits the schema.
   */
  readonly declaresOutputSchema?: boolean;
  /**
   * The tool call's context, for telling the guard when the reply does not reach the client. A
   * confirmed result whose reply is lost is recorded as not delivered, so the client's identical
   * re-issue with no operation ID gets it back instead of a second send (EG-034).
   * A repeat answer is marked delivered only once the transport reports it written.
   */
  readonly context?: Pick<
    ToolCallContext,
    "replySignal" | "onReplyLost" | "onReplyDelivered" | "declaresOutputSchema"
  >;
}

/** Runs one mutating call through the guard and returns the tool result for it. */
export async function runGuarded(call: GuardedCall): Promise<ToolResult> {
  const declaresOutputSchema =
    call.context?.declaresOutputSchema ?? call.declaresOutputSchema === true;
  // Set when the provider itself answers, during this call, that the key belongs to a request with
  // other details. Then the request was sent, and the reply must not say it was not.
  let providerRefusedKey = false;
  // Set when the provider itself says, in the answer to a send made during this call, that it did
  // the action for that request (no replay header). Then the action was done now, even when the
  // call was a re-send after a lost reply.
  let doneNow = false;
  const dispatch: GuardDispatch = async (ctx) => {
    const outcome = await call.dispatch(ctx);
    if (outcome.kind === "key_mismatch") providerRefusedKey = true;
    doneNow =
      outcome.kind === "success" &&
      isRecord(outcome.result) &&
      outcome.result.idempotent_replayed === false;
    return outcome;
  };
  try {
    const guarded = await call.guard.execute({
      ...(call.operationId === undefined ? {} : { operationId: call.operationId }),
      toolName: call.toolName,
      args: call.args,
      classification: call.hardened.classification,
      dispatch,
      strategies: call.strategies,
      keyTtlMs: call.hardened.keyTtlMs,
      ...(call.context === undefined ? {} : { replySignal: call.context.replySignal }),
    });
    // The guard calls a check that ended in a re-send a repeat. If the provider says that re-send
    // did the action, the answer is a fresh one and must not say it is an earlier request.
    const result: GuardResult =
      guarded.status === "confirmed" && guarded.deduplicated && doneNow
        ? { ...guarded, deduplicated: false }
        : guarded;
    if (result.status === "confirmed" && call.context !== undefined) {
      call.context.onReplyLost(() => {
        try {
          call.guard.markReplyUndelivered(result.operationId, result.result);
        } catch {
          // The ledger is closing; the operation keeps its confirmed state either way.
        }
      });
      if (result.deduplicated) {
        // The flag set by a lost reply is cleared only once this repeat answer was written.
        call.context.onReplyDelivered(() => {
          try {
            call.guard.markReplyDelivered(result.operationId);
          } catch {
            // The ledger is closing. The flag stays: the next identical call gets this marked
            // answer again, which is safe and never silent.
          }
        });
      }
    }
    return guardResultToToolResult(
      result,
      call.noun,
      call.operationId !== undefined,
      call.did,
      declaresOutputSchema,
    );
  } catch (error) {
    return errorToToolResult(error, providerRefusedKey, declaresOutputSchema);
  }
}

/** The provider's own object, if the guard handed one back in `result.object`. */
function providerObject(result: unknown): JsonObject {
  if (isRecord(result) && isRecord(result.object)) return result.object;
  return {};
}

/**
 * The tool result for a guard answer. A repeat answer (`deduplicated`) starts with a plain
 * sentence saying RetrySafe did not run it again, and carries its marker in the result's `_meta`
 * under `com.retrysafe/repeat` (`{ operation_id, repeat_of_earlier_call: true, receipt }`), the same
 * as the runtimes (a repeat is never silent). `structuredContent` is never given an
 * extra key, so a client that checks it against the tool's output schema accepts it.
 * `callerSentOperationId` picks the wording.
 *
 * `declaresOutputSchema` says the tool promises a fixed result shape. A repeat with no stored
 * result then has nothing to fill it with, so it is answered as an error with no structured
 * content, in words that say the action succeeded. RetrySafe's own error answers (did not run,
 * uncertain) carry their payload in `_meta["com.retrysafe/answer"]`, and in `structuredContent`
 * only for a tool that declares no output schema: the reference client checks structured content
 * against the schema even on an error.
 */
export function guardResultToToolResult(
  result: GuardResult,
  noun: string,
  callerSentOperationId = true,
  did = "done",
  declaresOutputSchema = false,
): ToolResult {
  switch (result.status) {
    case "confirmed": {
      const fromProvider = providerObject(result.result);
      const extras: JsonObject = {};
      if (isRecord(result.result) && typeof result.result.idempotent_replayed === "boolean") {
        extras.idempotent_replayed = result.result.idempotent_replayed;
      }
      const id = result.receipt?.value ?? fromProvider.id;
      const structured: JsonObject = {
        ...fromProvider,
        ...extras,
        ...(id === undefined ? {} : { id }),
        operation_id: result.operationId,
      };
      const idText = id === undefined ? "" : ` (id ${String(id)})`;
      if (result.deduplicated) {
        const marker: JsonObject = {
          [REPEAT_META_KEY]: repeatMarker(result.operationId, result.receipt),
        };
        if (declaresOutputSchema && result.result === undefined) {
          return {
            isError: true,
            content: [
              { type: "text", text: repeatText(callerSentOperationId) },
              {
                type: "text",
                text: repeatWithoutResultText(result.operationId, result.receipt, true),
              },
            ],
            _meta: marker,
          };
        }
        return {
          content: [
            { type: "text", text: repeatText(callerSentOperationId) },
            {
              type: "text",
              text: `${noun} was already ${did}${idText}. Operation ID: ${result.operationId}.`,
            },
          ],
          structuredContent: structured,
          _meta: marker,
        };
      }
      return textResult(
        `${noun} was ${did}${idText}. Operation ID: ${result.operationId}.`,
        structured,
      );
    }
    case "failed_safe": {
      const message = `${noun} was not ${did}. ${result.error}`;
      return answerResult(
        message,
        { code: "retrysafe.failed_safe", operation_id: result.operationId, message },
        declaresOutputSchema,
      );
    }
    case "uncertain": {
      // The one plain-words refusal from core: it names the exact resolve command and the
      // new-operation-ID option. The details of why stay in `next_actions`.
      return answerResult(
        result.message,
        {
          code: result.code,
          operation_id: result.operationId,
          message: result.message,
          next_actions: result.nextActions,
        },
        declaresOutputSchema,
      );
    }
  }
}

/** The provider answered that the operation ID was used for different details. */
export const PROVIDER_REFUSED_KEY_TEXT = `This operation ID was already used for a request with different details. The request reached the provider and it refused it, so nothing new was done. ${SAME_ACTION_ADVICE}`;

/**
 * `providerRefusedKey` is true when this call sent the request and the provider answered that
 * the key belongs to a request with other details. The request did reach the provider then, so
 * the words must not say nothing was sent. Otherwise RetrySafe's own record refused the call
 * before anything was sent, as another tool or as other details.
 */
export function errorToToolResult(
  error: unknown,
  providerRefusedKey = false,
  declaresOutputSchema = false,
): ToolResult {
  if (error instanceof RetrySafeError) {
    if (error.code === "idempotency_key_conflict") {
      const message = providerRefusedKey
        ? PROVIDER_REFUSED_KEY_TEXT
        : conflictRefusalText(error.message, error.operationId);
      return answerResult(
        message,
        { code: error.code, operation_id: error.operationId, message },
        declaresOutputSchema,
      );
    }
    if (error.code === "idempotency_key_in_progress") {
      const message = inProgressText(error.operationId);
      return answerResult(
        message,
        { code: error.code, operation_id: error.operationId, message },
        declaresOutputSchema,
      );
    }
  }
  // Anything else is a fault inside this server, so the action may or may not have happened.
  throw error;
}

/** The guard for a server: one ledger, one server id. */
export function createServerGuard(ledger: Ledger, serverId: string, clock?: () => Date): Guard {
  return createGuard({ ledger, serverId, ...(clock === undefined ? {} : { clock }) });
}
