/**
 * Transparent stdio proxy for an MCP server.
 *
 *   client <-> proxy <-> child server
 *
 * Newline-delimited JSON-RPC is relayed both ways untouched, requests, replies and
 * notifications alike, including requests the server sends to the client. The one thing the
 * proxy takes over is a client `tools/call` for a mutating tool: that goes through the core
 * guard, which writes the operation to the ledger before anything reaches the server and
 * refuses to send it twice when the outcome is unknown.
 *
 * A confirmed reply that never reached the client is recorded as not delivered, so the client's
 * identical re-issue gets the original result instead of a second send: a `notifications/cancelled`
 * for the call's request id (during the call, or after the reply went out, since the client then
 * ignores it), the client closing its input while the call runs, or a failed write. A stdio
 * runtime has exactly one client, so a request id names one call without doubt.
 *
 * Every answer that hands back an earlier result is marked as a repeat (see wire.ts). The flag
 * is cleared only once that answer was written to the client, as the write callback reports,
 * and not if a cancel for that request arrived first.
 *
 * A server's "URL elicitation required" answer (JSON-RPC error -32042) is taken as proof that it
 * ran nothing: the attempt is recorded as not sent, and the error goes to the client unchanged
 * apart from the request id. On a re-send of an uncertain call it proves nothing about the
 * earlier attempt, so the call stays blocked, and the error is still passed on (wire.ts).
 *
 * Only one proxy may use a ledger at a time (see core's lock).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import {
  createGuard,
  type GuardDispatch,
  type GuardResult,
  type Ledger,
  newOperationId,
  openLedger,
} from "@retrysafe/core";
import type { Profile } from "@retrysafe/profiles";
import { IdleTimer, pastCapReply, responseIds } from "./call-limit.js";
import {
  cancelledRequestId,
  checkRulesKnown,
  defaultLedgerPath,
  errorReply,
  forwardedParams,
  type GuardClockOptions,
  guardClockOptions,
  guardRequestFrom,
  idRefusalReply,
  ledgerIdentityRules,
  type McpKeyCarrier,
  ReplyTracker,
  readBeforeRuleChange,
  ToolPolicy,
} from "./common.js";
import { acquireLedgerLock, type LedgerLock } from "./lock.js";
import {
  type ChildReply,
  guardResultToReply,
  idKey,
  isRecord,
  isRequest,
  isResponse,
  type JsonRpcId,
  line,
  PROXY_ID_PREFIX,
  parseLine,
  type ReplyCapture,
  type RequestMessage,
  rpcError,
  toDispatchOutcome,
} from "./wire.js";

export interface StdioProxyOptions extends GuardClockOptions {
  /** The server to run, e.g. `node` with `args: ["server.js"]`. */
  readonly command: string;
  readonly args?: readonly string[];
  /**
   * Default: `<serverId>.db` in the per-user state folder (`$XDG_STATE_HOME/retrysafe`, else
   * `~/.retrysafe`), whatever `cwd` is. A relative path is resolved against `cwd`. The folder is
   * created.
   */
  readonly ledgerPath?: string;
  /** Names this server in the ledger. Use the same value every run. */
  readonly serverId: string;
  /** Effect Profiles by name. */
  readonly profiles?: Readonly<Record<string, Profile>>;
  /** Tool name to the name of a profile in `profiles`. */
  readonly toolProfileMap?: Readonly<Record<string, string>>;
  /**
   * Tool name to how the server receives the idempotency key. With it, a lost reply for a tool
   * whose profile allows it is recovered by sending the same request again with the same key
   * (see `ToolPolicy`). Without it nothing is ever re-sent: a lost reply stays uncertain, even if
   * the server declares an argument of its own in tools/list (that is used only to read the
   * agent's operation ID). `{ kind: "none" }` makes the runtime ignore that declaration.
   */
  readonly keyCarriers?: Readonly<Record<string, McpKeyCarrier>>;
  /**
   * Where plain warnings about key carriers go (see `ToolPolicyOptions.warn`): the start-up
   * warning for a meta carrier, and the refusal of an argument the tool's input does not list.
   */
  readonly warn?: (message: string) => void;
  /** Believe the server's own tool annotations (e.g. readOnlyHint). Default false. */
  readonly trustServerAnnotations?: boolean;
  /**
   * How long a guarded call may go without a message from the server before it is treated as
   * lost. Default 30000. It is an idle timeout, as in the HTTP runtime: it starts when the call is
   * sent, starts again at every message the server sends that relates to the call (a request to
   * the client, a log message, or a progress message carrying the call's own progress token), and
   * is paused while a request the server sent to the client during the call (elicitation,
   * sampling, roots) is waiting for the client's answer.
   */
  readonly callTimeoutMs?: number;
  /**
   * The most one guarded call may take in all, from the moment the runtime starts it. Default
   * 600000 (10 minutes). Unlike `callTimeoutMs` it also counts while a question to the client is
   * waiting, so a call cannot hang forever. A call that reaches it ends as uncertain if it may
   * have run, exactly as an idle timeout does.
   */
  readonly callMaxMs?: number;
  readonly input: Readable;
  readonly output: Writable;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Where the server's stderr goes. Default "inherit". */
  readonly childStderr?: "inherit" | "ignore";
  /** How long after the client goes away the server gets to exit before it is stopped. Default 5000. */
  readonly shutdownGraceMs?: number;
}

export interface StdioProxyExit {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface StdioProxy {
  readonly ledgerPath: string;
  /** Operations a previous run left mid-call, now marked uncertain. */
  readonly recovered: readonly string[];
  /** Settles when the server has exited, the ledger is closed and the lock is released. */
  readonly done: Promise<StdioProxyExit>;
  /** Same as the client closing its input: let the server finish, then shut down. */
  stop(): void;
}

const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const DEFAULT_CALL_MAX_MS = 600_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;
const KILL_GRACE_MS = 2_000;

interface Pending {
  settle(reply: ChildReply): void;
}

export async function startStdioProxy(options: StdioProxyOptions): Promise<StdioProxy> {
  const cwd = options.cwd ?? process.cwd();
  const ledgerPath =
    options.ledgerPath === undefined
      ? defaultLedgerPath(options.serverId)
      : resolve(cwd, options.ledgerPath);
  const callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const callMaxMs = options.callMaxMs ?? DEFAULT_CALL_MAX_MS;
  if (!Number.isFinite(callMaxMs) || callMaxMs <= 0) {
    throw new RangeError(`callMaxMs must be a number above zero, got ${callMaxMs}`);
  }
  const graceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;

  // Fail on a bad configuration before touching the ledger.
  const policy = new ToolPolicy(options);

  mkdirSync(dirname(ledgerPath), { recursive: true });
  const lock: LedgerLock = acquireLedgerLock(ledgerPath);
  let ledger: Ledger;
  let recovered: string[];
  let opened: Ledger | undefined;
  try {
    ledger = openLedger(ledgerPath);
    opened = ledger;
    // A file upgraded by an earlier development build may lack the rule of an unsettled call.
    // Checked before anything is written.
    checkRulesKnown(ledger, options.serverId);
    // Safe to recover here: we hold the only lock, so no live call can be mistaken for a dead one.
    recovered = ledger.recover();
    // Each tool's identity rule lives in the ledger, so a restart reads calls exactly as before.
    policy.useIdentityRules(ledgerIdentityRules(ledger, options.serverId));
  } catch (error) {
    opened?.close();
    lock.release();
    throw error;
  }

  let child: ChildProcess;
  try {
    child = spawn(options.command, [...(options.args ?? [])], {
      cwd,
      ...(options.env === undefined ? {} : { env: options.env }),
      stdio: ["pipe", "pipe", options.childStderr ?? "inherit"],
    });
    await new Promise<void>((ok, fail) => {
      child.once("spawn", ok);
      child.once("error", fail);
    });
  } catch (error) {
    ledger.close();
    lock.release();
    throw new Error(
      `Could not start the server command "${options.command}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const maybeIn = child.stdin;
  const maybeOut = child.stdout;
  if (maybeIn === null || maybeOut === null) {
    child.kill("SIGKILL");
    ledger.close();
    lock.release();
    throw new Error("Could not open the server's input and output");
  }
  const childIn: Writable = maybeIn;
  const childOut: Readable = maybeOut;
  // A dead peer makes writes fail with EPIPE; those are reported through write callbacks.
  childIn.on("error", () => {});
  options.output.on("error", () => {});

  const guard = createGuard({ ledger, serverId: options.serverId, ...guardClockOptions(options) });
  const ledgerRef = { serverId: options.serverId, ledgerPath: ledger.path };
  const replies = new ReplyTracker((operationId, result) => {
    try {
      guard.markReplyUndelivered(operationId, result);
    } catch {
      // The ledger is closing; the operation keeps its confirmed state either way.
    }
  });
  const markDelivered = (operationId: string): void => {
    try {
      guard.markReplyDelivered(operationId);
    } catch {
      // The ledger is closing. The flag stays, so the next identical call gets the marked
      // stored answer again: safe, and never silent.
    }
  };
  const pending = new Map<string, Pending>();
  const listRequests = new Set<string>();
  const inFlight = new Set<Promise<void>>();
  let childRunning = true;
  let stopping = false;

  const toClient = (message: unknown): void => {
    if (options.output.destroyed || options.output.writableEnded) return;
    options.output.write(line(message));
  };

  /** Like toClient, but reports whether the reply was written. */
  const replyToClient = (message: unknown, onLost: () => void, onWritten: () => void): void => {
    if (options.output.destroyed || options.output.writableEnded) {
      onLost();
      return;
    }
    try {
      options.output.write(line(message), (error) => {
        if (error) onLost();
        else onWritten();
      });
    } catch {
      onLost();
    }
  };

  const rawToClient = (text: string): void => {
    if (options.output.destroyed || options.output.writableEnded) return;
    options.output.write(`${text}\n`);
  };

  /** Relay one client line to the server exactly as received. */
  const rawToChild = (text: string, request: RequestMessage | undefined): void => {
    if (childRunning && childIn.writable) {
      childIn.write(`${text}\n`, () => {});
      return;
    }
    if (request !== undefined) {
      toClient(rpcError(request.id, -32603, "The server process is not running"));
    }
  };

  /**
   * The guarded calls waiting on the server, and what the server has asked the client that is
   * still unanswered (by request id, each with the timer that forgets it after `callMaxMs`). While
   * any question is unanswered every waiting call's idle timer is paused: the server's questions
   * carry no sign of which call asked, and the client's answer carries only the question's id.
   * With no call waiting there is nothing to pause, so a question is not recorded then, and the
   * list is dropped when the last waiting call ends.
   */
  const waiting = new Map<IdleTimer, { held: boolean; readonly progressToken: unknown }>();
  const questions = new Map<string, ReturnType<typeof setTimeout>>();

  function syncHolds(): void {
    const hold = questions.size > 0;
    for (const [timer, entry] of waiting) {
      if (hold && !entry.held) {
        entry.held = true;
        timer.pause();
      } else if (!hold && entry.held) {
        entry.held = false;
        timer.resume();
      }
    }
  }

  function forgetQuestions(): void {
    for (const forget of questions.values()) clearTimeout(forget);
    questions.clear();
    syncHolds();
  }

  /** The server sent a request to the client while a guarded call was waiting. */
  function serverAsked(id: JsonRpcId): void {
    if (stopping || waiting.size === 0) return;
    const key = idKey(id);
    if (!questions.has(key)) {
      // A question nobody answers stops holding calls after the overall limit.
      const forget = setTimeout(() => {
        questions.delete(key);
        syncHolds();
      }, callMaxMs);
      forget.unref();
      questions.set(key, forget);
    }
    syncHolds();
  }

  /** The client answered the server's questions with these ids. */
  function clientAnswered(ids: readonly JsonRpcId[]): void {
    for (const id of ids) {
      const key = idKey(id);
      const forget = questions.get(key);
      if (forget === undefined) continue;
      clearTimeout(forget);
      questions.delete(key);
    }
    syncHolds();
  }

  /**
   * A message from the server that relates to a waiting call starts its idle window again: a
   * request to the client, a log message, or a progress message with the call's own token.
   */
  function serverSpoke(message: unknown): void {
    if (waiting.size === 0 || !isRecord(message) || typeof message.method !== "string") return;
    if (message.method === "notifications/progress") {
      const params = message.params;
      const token = isRecord(params) ? params.progressToken : undefined;
      if (token === undefined || token === null) return;
      for (const [timer, entry] of waiting) if (entry.progressToken === token) timer.touch();
      return;
    }
    if (isRequest(message) || message.method === "notifications/message") {
      for (const timer of waiting.keys()) timer.touch();
    }
  }

  /**
   * Send one proxy-owned request to the server and wait for its reply. `capAt` is when the call
   * must end whatever else is going on (a `performance.now()` time); `progressToken` is the
   * client's own, which the server sees too.
   */
  function callChild(
    id: string,
    message: unknown,
    capAt: number,
    progressToken: unknown,
  ): Promise<ChildReply> {
    if (!childRunning || !childIn.writable) {
      return Promise.resolve({ kind: "not_sent", error: "the server process is not running" });
    }
    return new Promise<ChildReply>((done) => {
      let settled = false;
      const timer = new IdleTimer(
        callTimeoutMs,
        () => settle({ kind: "timeout", limit: "idle", afterMs: callTimeoutMs }),
        capAt,
        () => settle({ kind: "timeout", limit: "cap", afterMs: callMaxMs }),
      );
      function settle(reply: ChildReply): void {
        if (settled) return;
        settled = true;
        timer.stop();
        waiting.delete(timer);
        if (waiting.size === 0) forgetQuestions();
        pending.delete(id);
        done(reply);
      }
      // Questions already open (from a call still waiting) hold this call at once.
      waiting.set(timer, { held: false, progressToken });
      syncHolds();
      pending.set(id, { settle });
      try {
        childIn.write(line(message), (error) => {
          // The request line never made it into the pipe: the server cannot have seen it.
          if (error) settle({ kind: "not_sent", error: error.message });
        });
      } catch (error) {
        settle({ kind: "not_sent", error: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  async function interceptToolCall(
    request: RequestMessage,
    params: Record<string, unknown>,
    tool: string,
    original: string,
  ): Promise<void> {
    const plan = policy.plan(params, tool);
    if (plan === undefined) {
      rawToChild(original, request);
      return;
    }
    if (plan.refusal !== null) {
      // Two different operation IDs, or one that cannot be used. Nothing is sent.
      toClient(idRefusalReply(request.id, plan.refusal, ledgerRef));
      return;
    }
    const capture: ReplyCapture = {};

    // The overall limit counts from here, over every send this call makes.
    const capAt = performance.now() + callMaxMs;
    const dispatch: GuardDispatch = async (ctx) => {
      const proxyId = `${PROXY_ID_PREFIX}${newOperationId()}`;
      const forwarded = {
        jsonrpc: "2.0",
        id: proxyId,
        method: "tools/call",
        params: forwardedParams(params, plan, ctx),
      };
      // A re-send after the overall limit has passed sends nothing.
      const reply =
        pastCapReply(capAt, callMaxMs) ??
        (await callChild(proxyId, forwarded, capAt, plan.clientMeta.progressToken));
      return toDispatchOutcome(reply, plan.receiptField, capture);
    };

    const call = replies.start(request.id);
    const guardRequest = guardRequestFrom(plan, tool, dispatch, call.signal);
    // No rule change for this tool until this call is over, its reply delivery included: a reply
    // that fails to reach the client makes the operation unsettled again.
    const callOver = policy.beginCall(tool);

    let result: GuardResult;
    try {
      result = await guard.execute(guardRequest);
    } catch (error) {
      call.end();
      callOver();
      toClient(errorReply(request.id, error, readBeforeRuleChange(ledger, options.serverId, tool)));
      return;
    }
    call.end();
    let reply: unknown;
    try {
      reply = guardResultToReply(
        request.id,
        result,
        capture,
        plan.operationId !== undefined,
        ledgerRef,
        policy.outputSchemaKnowledge(tool),
      );
    } catch (error) {
      callOver();
      throw error;
    }
    if (result.status !== "confirmed") {
      callOver();
      toClient(reply);
      return;
    }
    const confirmed = result;
    call.finish(confirmed.operationId, confirmed.result);
    replyToClient(
      reply,
      () => {
        replies.lost(confirmed.operationId, confirmed.result);
        callOver();
      },
      () => {
        // A repeat answer reached the client: a later identical call is a new action again.
        // Not if a cancel for this request came first: the client then ignores this answer.
        if (confirmed.deduplicated && !call.signal.aborted) markDelivered(confirmed.operationId);
        callOver();
      },
    );
  }

  /** Keep a guarded call in `inFlight`. If it fails unexpectedly the client still gets an answer. */
  function track(id: JsonRpcId, work: Promise<void>): void {
    const tracked = work
      .catch((error: unknown) => toClient(errorReply(id, error)))
      .finally(() => inFlight.delete(tracked));
    inFlight.add(tracked);
  }

  function onClientLine(text: string): void {
    if (text.trim() === "") return;
    const message = parseLine(text);

    // Batching is not part of MCP. A batch could hide a tool call from the guard, so one that
    // contains a tool call is refused; any other batch is relayed untouched.
    if (Array.isArray(message)) {
      const hasToolCall = message.some((m) => isRecord(m) && m.method === "tools/call");
      if (!hasToolCall) {
        rawToChild(text, undefined);
        return;
      }
      toClient({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "RetrySafe does not accept batched tool calls" },
      });
      return;
    }

    // The client's answers to the server's questions end the pause they caused.
    const answeredIds = responseIds(message);
    if (answeredIds.length > 0) clientAnswered(answeredIds);

    // A cancel names the client's request id. The server knows a guarded call only under the
    // proxy's own id, so relaying it changes nothing there; here it means the client will not
    // read that call's reply.
    const cancelled = cancelledRequestId(message);
    if (cancelled !== undefined) replies.cancelled(cancelled);

    if (isRequest(message)) {
      if (typeof message.id === "string" && message.id.startsWith(PROXY_ID_PREFIX)) {
        toClient(
          rpcError(message.id, -32600, `Request ids starting with ${PROXY_ID_PREFIX} are reserved`),
        );
        return;
      }
      if (message.method === "tools/call" && isRecord(message.params)) {
        const name = message.params.name;
        if (typeof name === "string") {
          track(message.id, interceptToolCall(message, message.params, name, text));
          return;
        }
      }
      if (message.method === "tools/list") listRequests.add(idKey(message.id));
      rawToChild(text, message);
      return;
    }
    rawToChild(text, undefined);
  }

  function onChildLine(text: string): void {
    if (text.trim() === "") return;
    const message = parseLine(text);
    if (isRequest(message)) serverAsked(message.id);
    serverSpoke(message);
    if (isResponse(message) && message.id !== null) {
      if (typeof message.id === "string" && message.id.startsWith(PROXY_ID_PREFIX)) {
        // Ours. A late reply to a call we gave up on is dropped: that call is already uncertain.
        pending.get(message.id)?.settle({ kind: "response", message });
        return;
      }
      if (listRequests.delete(idKey(message.id))) policy.cacheTools(message.result);
    }
    rawToClient(text);
  }

  const clientLines = createInterface({
    input: options.input,
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  const childLines = createInterface({ input: childOut, crlfDelay: Number.POSITIVE_INFINITY });
  clientLines.on("line", onClientLine);
  childLines.on("line", onChildLine);

  // The server's output is finished once its stdout closes; nothing more can answer a pending call.
  const childOutputClosed = new Promise<void>((ok) => childLines.once("close", () => ok()));
  const exited = new Promise<StdioProxyExit>((ok) => {
    child.once("close", (exitCode, signal) => ok({ exitCode, signal }));
  });
  child.once("exit", () => {
    childRunning = false;
  });

  let graceTimer: NodeJS.Timeout | undefined;
  let killTimer: NodeJS.Timeout | undefined;

  function stop(): void {
    if (stopping) return;
    stopping = true;
    // The client closed its side: no call still running can deliver its reply.
    replies.clientGone();
    // A client that is gone cannot answer: its pending questions no longer pause anything.
    forgetQuestions();
    clientLines.close();
    if (!childRunning) return;
    if (childIn.writable) childIn.end();
    graceTimer = setTimeout(() => {
      if (childRunning) child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        if (childRunning) child.kill("SIGKILL");
      }, KILL_GRACE_MS);
      killTimer.unref();
    }, graceMs);
    graceTimer.unref();
  }

  clientLines.once("close", () => stop());
  options.input.once("error", () => stop());

  const done = (async (): Promise<StdioProxyExit> => {
    const exit = await exited;
    await childOutputClosed;
    childRunning = false;
    clearTimeout(graceTimer);
    clearTimeout(killTimer);
    // Stop taking calls, then let the ones already running record how they ended. A call still
    // waiting on the dead server settles as ambiguous, so the ledger ends up uncertain, not stuck.
    stopping = true;
    clientLines.close();
    try {
      for (const entry of [...pending.values()]) {
        entry.settle({
          kind: "closed",
          reason: "the server exited or closed its output before replying",
        });
      }
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
      ledger.close();
    } finally {
      lock.release();
    }
    return exit;
  })();

  return { ledgerPath, recovered, done, stop };
}
