/**
 * Fake downstream provider. Records every committed mutation so tests can count real-world
 * effects, and models the idempotency behaviour of Stripe and Resend as their public
 * documentation describes it.
 *
 * Effects can be mirrored to an append-only JSON-lines state file (fsynced on every write) so
 * a parent process can observe effects committed by a child that is later killed.
 */
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";

/** `none`: every call is a new effect. `keyed`: provider-native idempotency keys. */
export type IdempotencyMode = "none" | "keyed";

/** Which provider's error vocabulary to mirror. */
export type ErrorStyle = "stripe" | "resend";

export interface OperationConfig {
  readonly idempotency?: IdempotencyMode;
  readonly errorStyle?: ErrorStyle;
  /** Prefix for generated object ids; defaults to the operation name. */
  readonly idPrefix?: string;
  /**
   * How long a key is remembered, in milliseconds, counted from the commit it created and
   * measured with the provider's clock. After that a request with the same key is brand new,
   * as on Stripe and Resend after 24 hours. Default: keys never expire.
   */
  readonly keyTtlMs?: number;
}

export interface FakeProviderConfig {
  readonly operations?: Readonly<Record<string, OperationConfig>>;
  /** Key lifetime for every operation that does not set its own `keyTtlMs`. */
  readonly keyTtlMs?: number;
  /** Used for any operation not listed in `operations`. Default: no idempotency. */
  readonly defaultOperation?: OperationConfig;
  /** Append-only JSON-lines file mirroring every committed effect. Omit for in-memory only. */
  readonly stateFile?: string;
  /** Epoch milliseconds. Injectable so timestamps are deterministic. */
  readonly clock?: () => number;
}

export interface ProviderObject {
  readonly id: string;
  /** The operation that created it. */
  readonly object: string;
  /** Epoch milliseconds of commit. */
  readonly created: number;
  readonly [field: string]: unknown;
}

/** One committed mutation. */
export interface ProviderEffect {
  readonly id: string;
  readonly operation: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly idempotencyKey: string | null;
  /** Whether the provider honours a repeat key for this operation (its `keyed` mode). */
  readonly honoursKey?: boolean;
  /** ISO 8601. */
  readonly committedAt: string;
  readonly committedAtMs: number;
  /** What the provider returned for this effect. */
  readonly object: ProviderObject;
}

export interface ProviderError {
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

export type ProviderResult =
  | { readonly ok: true; readonly object: ProviderObject; readonly replayed: boolean }
  | { readonly ok: false; readonly error: ProviderError };

export interface ExecuteOptions {
  readonly idempotencyKey?: string | null;
  /** Runs after the call is registered (in flight) and before the effect commits. */
  readonly beforeCommit?: () => void | Promise<void>;
  /** Runs after the effect is committed and persisted, before `execute` returns. */
  readonly afterCommit?: (effect: ProviderEffect) => void | Promise<void>;
}

export interface EffectFilter {
  readonly operation?: string;
  readonly idempotencyKey?: string | null;
  readonly where?: (effect: ProviderEffect) => boolean;
}

export interface CreatedWindow {
  /** Inclusive lower bound, epoch ms. */
  readonly createdAfter?: number;
  /** Inclusive upper bound, epoch ms. */
  readonly createdBefore?: number;
}

/** Error codes mirrored from the real providers. */
export const PROVIDER_ERRORS = {
  stripe: {
    mismatch: { status: 400, code: "idempotency_error" },
    inProgress: { status: 409, code: "lock_timeout" },
  },
  resend: {
    mismatch: { status: 409, code: "invalid_idempotent_request" },
    inProgress: { status: 409, code: "concurrent_idempotent_requests" },
  },
} as const;

export type ProviderErrorKind = "key_mismatch" | "key_in_progress" | "other";

/** Classify a provider error code as a key mismatch, a key in progress, or something else. */
export function classifyProviderErrorCode(code: string): ProviderErrorKind {
  for (const style of Object.values(PROVIDER_ERRORS)) {
    if (style.mismatch.code === code) return "key_mismatch";
    if (style.inProgress.code === code) return "key_in_progress";
  }
  return "other";
}

/** Stable JSON: object keys sorted, so equal arguments compare equal. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`).join(",")}}`;
}

/** Strictly increasing wall clock; only used when no clock is injected. */
function monotonicClock(): () => number {
  let last = 0;
  return () => {
    last = Math.max(last + 1, Date.now());
    return last;
  };
}

function flightKey(operation: string, key: string): string {
  return `${operation}\u0000${key}`;
}

interface StateLine {
  readonly type: "effect";
  readonly effect: ProviderEffect;
}

export class FakeProvider {
  readonly #operations: Readonly<Record<string, OperationConfig>>;
  readonly #defaults: OperationConfig;
  readonly #stateFile: string | undefined;
  readonly #clock: () => number;
  readonly #keyTtlMs: number | undefined;
  #effects: ProviderEffect[] = [];
  /** flight key -> argument hash of a call that has registered but not yet committed. */
  readonly #inFlight = new Map<string, string>();

  constructor(config: FakeProviderConfig = {}) {
    this.#operations = config.operations ?? {};
    this.#defaults = config.defaultOperation ?? {};
    this.#stateFile = config.stateFile;
    this.#clock = config.clock ?? monotonicClock();
    this.#keyTtlMs = config.keyTtlMs;
    this.#reload();
  }

  /** Read every effect from a state file, e.g. from the parent of a killed child process. */
  static readEffects(stateFile: string): ProviderEffect[] {
    if (!existsSync(stateFile)) return [];
    const effects: ProviderEffect[] = [];
    for (const line of readFileSync(stateFile, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      try {
        const parsed = JSON.parse(line) as StateLine;
        if (parsed.type === "effect") effects.push(parsed.effect);
      } catch {
        // A line cut short by a kill is ignored.
      }
    }
    return effects;
  }

  /** Perform one mutation. Never throws for provider-level failures; they come back as errors. */
  async execute(
    operation: string,
    args: Readonly<Record<string, unknown>>,
    options: ExecuteOptions = {},
  ): Promise<ProviderResult> {
    this.#reload();
    const config = this.#configFor(operation);
    const key = options.idempotencyKey ?? null;
    const argsHash = stableStringify(args);
    const keyed = config.idempotency === "keyed" && key !== null;
    const flight = keyed ? flightKey(operation, key) : null;

    if (keyed && flight !== null) {
      const style = PROVIDER_ERRORS[config.errorStyle ?? "stripe"];
      // The newest effect for this key that the provider still remembers. An expired key is
      // forgotten: the request below is then treated as brand new.
      const ttl = config.keyTtlMs ?? this.#keyTtlMs;
      const now = this.#clock();
      const prior = this.#effects.findLast(
        (e) =>
          e.operation === operation &&
          e.idempotencyKey === key &&
          (ttl === undefined || now - e.committedAtMs < ttl),
      );
      if (prior !== undefined) {
        if (stableStringify(prior.args) !== argsHash) {
          return this.#error(
            style.mismatch,
            "Keys for idempotent requests can only be used with the same parameters.",
          );
        }
        return { ok: true, object: prior.object, replayed: true };
      }
      const running = this.#inFlight.get(flight);
      if (running !== undefined) {
        if (running !== argsHash) {
          return this.#error(
            style.mismatch,
            "Keys for idempotent requests can only be used with the same parameters.",
          );
        }
        return this.#error(
          style.inProgress,
          "Another request with this idempotency key is still in progress.",
        );
      }
      this.#inFlight.set(flight, argsHash);
    }

    try {
      await options.beforeCommit?.();
      this.#reload();
      const effect = this.#commit(operation, args, key, config);
      await options.afterCommit?.(effect);
      return { ok: true, object: effect.object, replayed: false };
    } finally {
      if (flight !== null) this.#inFlight.delete(flight);
    }
  }

  /** Read one object by id. */
  get(id: string): ProviderObject | undefined {
    this.#reload();
    return this.#effects.find((e) => e.object.id === id)?.object;
  }

  /** List objects created by an operation, oldest first, within an optional created window. */
  list(operation: string, window: CreatedWindow = {}): ProviderObject[] {
    this.#reload();
    return this.#effects
      .filter((e) => e.operation === operation)
      .filter((e) => window.createdAfter === undefined || e.committedAtMs >= window.createdAfter)
      .filter((e) => window.createdBefore === undefined || e.committedAtMs <= window.createdBefore)
      .map((e) => e.object);
  }

  /** Every committed effect, oldest first, optionally filtered. */
  effects(filter: EffectFilter = {}): ProviderEffect[] {
    this.#reload();
    return this.#effects.filter(
      (e) =>
        (filter.operation === undefined || e.operation === filter.operation) &&
        (filter.idempotencyKey === undefined || e.idempotencyKey === filter.idempotencyKey) &&
        (filter.where === undefined || filter.where(e)),
    );
  }

  /** Number of committed effects, for one operation or in total. */
  count(operation?: string): number {
    return this.effects(operation === undefined ? {} : { operation }).length;
  }

  #configFor(operation: string): OperationConfig {
    return { ...this.#defaults, ...this.#operations[operation] };
  }

  #error(
    shape: { readonly status: number; readonly code: string },
    message: string,
  ): ProviderResult {
    return { ok: false, error: { status: shape.status, code: shape.code, message } };
  }

  #commit(
    operation: string,
    args: Readonly<Record<string, unknown>>,
    key: string | null,
    config: OperationConfig,
  ): ProviderEffect {
    const committedAtMs = this.#clock();
    const sequence = this.#effects.length + 1;
    const id = `${config.idPrefix ?? operation}_${String(sequence).padStart(6, "0")}`;
    const recordedArgs = structuredClone(args) as Record<string, unknown>;
    const object: ProviderObject = {
      ...structuredClone(recordedArgs),
      id,
      object: operation,
      created: committedAtMs,
    };
    const effect: ProviderEffect = {
      id,
      operation,
      args: recordedArgs,
      idempotencyKey: key,
      honoursKey: config.idempotency === "keyed",
      committedAt: new Date(committedAtMs).toISOString(),
      committedAtMs,
      object,
    };
    this.#persist(effect);
    this.#effects.push(effect);
    return effect;
  }

  #persist(effect: ProviderEffect): void {
    if (this.#stateFile === undefined) return;
    const line: StateLine = { type: "effect", effect };
    const fd = openSync(this.#stateFile, "a");
    try {
      writeSync(fd, `${JSON.stringify(line)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  /** With a state file the file is the source of truth, so other processes' effects show up. */
  #reload(): void {
    if (this.#stateFile === undefined) return;
    this.#effects = FakeProvider.readEffects(this.#stateFile);
  }
}
