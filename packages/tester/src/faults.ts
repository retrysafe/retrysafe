/**
 * Deterministic fault hooks for the fake MCP server.
 *
 * A fault is attached to a tool and a call number (1-based, counted per tool over every
 * attempt, including attempts that never reach the server). No fault uses a real timer: a
 * test releases a latch or a late response explicitly.
 */
import { closeSync, fsyncSync, openSync, writeSync } from "node:fs";

/** Raised by `FakeServer.handle` when the transport fails instead of a response arriving. */
export type TransportFailureKind = "not_sent" | "dropped";

export class FakeTransportError extends Error {
  readonly kind: TransportFailureKind;

  constructor(kind: TransportFailureKind, message: string) {
    super(message);
    this.name = "FakeTransportError";
    this.kind = kind;
  }
}

/** A gate a test opens by hand. Counts how many callers are waiting at it. */
export class Latch {
  #released = false;
  #waiting = 0;
  readonly #gate: Promise<void>;
  #open!: () => void;
  readonly #arrivals: Array<{ readonly count: number; readonly resolve: () => void }> = [];

  constructor() {
    this.#gate = new Promise<void>((resolve) => {
      this.#open = resolve;
    });
  }

  get released(): boolean {
    return this.#released;
  }

  /** Callers that have reached the latch so far. */
  get waiting(): number {
    return this.#waiting;
  }

  /** Called by the fault: wait here until `release()`. */
  wait(): Promise<void> {
    this.#waiting += 1;
    for (const arrival of this.#arrivals) {
      if (this.#waiting >= arrival.count) arrival.resolve();
    }
    return this.#gate;
  }

  /** Resolves once `count` callers have reached the latch. Use to know calls truly overlap. */
  whenWaiting(count: number): Promise<void> {
    if (this.#waiting >= count) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.#arrivals.push({ count, resolve });
    });
  }

  release(): void {
    this.#released = true;
    this.#open();
  }
}

/** What the process-kill hook reports. `effectId` is null for tools that commit nothing. */
export interface CommitInfo {
  readonly tool: string;
  readonly callNumber: number;
  readonly effectId: string | null;
  readonly committedAt: string | null;
}

export type FaultSpec =
  /** Nothing reaches the server or the provider. `handle` rejects with kind `not_sent`. */
  | { readonly kind: "fail-before-dispatch" }
  /** The provider commits and the response never arrives. `handle` rejects with kind `dropped`. */
  | { readonly kind: "commit-then-drop" }
  /**
   * The provider commits and the response arrives only after the client gave up. `handle`
   * stays pending until `releaseLateResponses()`; it signals the client through `onWithheld`.
   */
  | { readonly kind: "timeout-after-commit" }
  /** The server refuses with positive evidence nothing committed. */
  | {
      readonly kind: "reject-before-commit";
      readonly status?: number;
      readonly code?: string;
      readonly message?: string;
    }
  /**
   * After the effect commits: write `markerFile` (fsynced) and/or call `onCommitted`, so a test
   * can SIGKILL at exactly this point. Then, unless `hang` is false, the response never comes.
   */
  | {
      readonly kind: "process-kill";
      readonly markerFile?: string;
      readonly onCommitted?: (info: CommitInfo) => void | Promise<void>;
      readonly hang?: boolean;
    }
  /** The call parks on the latch after registering and before committing. */
  | { readonly kind: "hold-before-commit"; readonly latch: Latch };

export type FaultKind = FaultSpec["kind"];

export interface FaultRule {
  readonly tool: string;
  /** 1-based call number for this tool, a list of them, or every call. */
  readonly call: number | readonly number[] | "all";
  readonly fault: FaultSpec;
}

export function ruleMatches(rule: FaultRule, tool: string, callNumber: number): boolean {
  if (rule.tool !== tool) return false;
  if (rule.call === "all") return true;
  if (typeof rule.call === "number") return rule.call === callNumber;
  return rule.call.includes(callNumber);
}

/** Write a marker file and fsync it, so another process can see it even if this one dies. */
export function writeMarker(path: string, info: CommitInfo): void {
  const fd = openSync(path, "w");
  try {
    writeSync(fd, `${JSON.stringify(info)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
