/**
 * Operation identity.
 *
 * The operation ID is a ULID chosen by us before dispatch. The argument hash only decides
 * whether a repeat of the same ID is a continuation or a mismatch; it is never the identity.
 */
import { createHash, randomBytes } from "node:crypto";
import { canonicalJson } from "./canonical-json.js";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TIME_CHARS = 10;
const RANDOM_CHARS = 16;
const RANDOM_BITS = 80n;
const RANDOM_MAX = (1n << RANDOM_BITS) - 1n;
const MAX_TIME = 2 ** 48 - 1;

const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

function encodeTime(time: number): string {
  let rest = time;
  let out = "";
  for (let i = 0; i < TIME_CHARS; i++) {
    out = CROCKFORD.charAt(rest % 32) + out;
    rest = Math.floor(rest / 32);
  }
  return out;
}

function encodeRandom(random: bigint): string {
  let rest = random;
  let out = "";
  for (let i = 0; i < RANDOM_CHARS; i++) {
    out = CROCKFORD.charAt(Number(rest & 31n)) + out;
    rest >>= 5n;
  }
  return out;
}

function freshRandom(): bigint {
  return BigInt(`0x${randomBytes(10).toString("hex")}`);
}

/**
 * Builds a ULID generator with its own monotonic state. IDs from one generator sort in
 * creation order: within one millisecond (or if the clock steps backwards) the random part is
 * incremented instead of redrawn. `clock` returns milliseconds since the epoch.
 */
export function createOperationIdGenerator(clock: () => number = Date.now): () => string {
  let lastTime = -1;
  let lastRandom = 0n;
  return () => {
    const now = clock();
    if (!Number.isSafeInteger(now) || now < 0 || now > MAX_TIME) {
      throw new RangeError("operation id: time out of range for a ULID");
    }
    if (now > lastTime) {
      lastTime = now;
      lastRandom = freshRandom();
    } else if (lastRandom < RANDOM_MAX) {
      lastRandom += 1n;
    } else {
      // 2^80 IDs in one millisecond; unreachable in practice, but stay monotonic.
      lastTime += 1;
      lastRandom = freshRandom();
    }
    return encodeTime(lastTime) + encodeRandom(lastRandom);
  };
}

const defaultGenerator = createOperationIdGenerator();

/** New ULID: 48-bit millisecond time plus 80 random bits, Crockford base32, 26 characters. */
export function newOperationId(): string {
  return defaultGenerator();
}

export function isOperationId(value: unknown): value is string {
  return typeof value === "string" && ULID_PATTERN.test(value);
}

/** sha256 hex of the canonical JSON of the arguments (RetrySafe's own `_meta` already removed). */
export function argumentHash(args: unknown): string {
  return createHash("sha256").update(canonicalJson(args), "utf8").digest("hex");
}

/** Same ID and same hash is a continuation; same ID and different hash is a mismatch. */
export function compareOperation(
  existingHash: string,
  incomingHash: string,
): "continuation" | "mismatch" {
  return existingHash === incomingHash ? "continuation" : "mismatch";
}
