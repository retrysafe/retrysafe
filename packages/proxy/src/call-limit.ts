/**
 * The time limits of a guarded call, shared by the stdio and HTTP runtimes: an idle timer that a
 * question to the client pauses, and an overall cap that nothing pauses.
 */
import { type ChildReply, isResponse, type JsonRpcId } from "./wire.js";

/**
 * A guarded call's timeouts. The idle timeout fires after `ms` with no message from the upstream,
 * and is paused while a request the upstream sent to the client is waiting for the client's
 * answer. The overall limit fires at `capAt` (a `performance.now()` time) whatever else is going
 * on, paused or not.
 */
export class IdleTimer {
  readonly #ms: number;
  readonly #fire: () => void;
  readonly #capAt: number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #capTimer: ReturnType<typeof setTimeout> | undefined;
  #deadline: number | undefined;
  #paused = 0;
  #stopped = false;

  constructor(ms: number, fire: () => void, capAt: number, fireCap: () => void) {
    this.#ms = ms;
    this.#fire = fire;
    this.#capAt = capAt;
    this.#capTimer = setTimeout(fireCap, Math.max(0, capAt - performance.now()));
    this.#arm();
  }

  /** How long until the call is ended: the sooner of the idle limit (never while paused) and the cap. */
  remainingMs(): number {
    const now = performance.now();
    const cap = this.#capAt - now;
    const idle = this.#deadline === undefined ? Number.POSITIVE_INFINITY : this.#deadline - now;
    return Math.max(0, Math.min(cap, idle));
  }

  #arm(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#deadline = undefined;
    if (this.#stopped) {
      clearTimeout(this.#capTimer);
      this.#capTimer = undefined;
      return;
    }
    if (this.#paused > 0) return;
    this.#deadline = performance.now() + this.#ms;
    this.#timer = setTimeout(this.#fire, this.#ms);
  }

  /** A message arrived: start counting again. */
  touch(): void {
    if (this.#paused === 0) this.#arm();
  }

  /** The client owes the upstream an answer: stop counting until it comes. */
  pause(): void {
    this.#paused += 1;
    this.#arm();
  }

  /** One owed answer came (or can no longer come): count again once none is owed. */
  resume(): void {
    if (this.#paused > 0) this.#paused -= 1;
    if (this.#paused === 0) this.#arm();
  }

  stop(): void {
    this.#stopped = true;
    this.#arm();
  }
}

/**
 * What a send gets when the overall limit has already passed: nothing is sent, and the attempt is
 * recorded as not sent. (A re-send after the call's first send ran out the clock would otherwise
 * go out with no time left, be given up at once, and make the server ask the user a second time.)
 * The call then ends as the guard ends any unsettled call: still uncertain.
 */
export function pastCapReply(capAt: number, callMaxMs: number): ChildReply | undefined {
  if (performance.now() < capAt) return undefined;
  return { kind: "not_sent", error: `the call ran past the ${callMaxMs} ms overall limit` };
}

/** The ids of the JSON-RPC responses in a client's POST body: its answers to server requests. */
export function responseIds(message: unknown): JsonRpcId[] {
  const messages = Array.isArray(message) ? message : [message];
  const ids: JsonRpcId[] = [];
  for (const one of messages) {
    if (isResponse(one) && one.id !== null) ids.push(one.id);
  }
  return ids;
}
