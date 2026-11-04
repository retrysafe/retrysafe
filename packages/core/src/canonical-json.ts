/**
 * Canonical JSON, RFC 8785 style: object keys sorted by UTF-16 code units,
 * no whitespace, numbers in ECMAScript form, strings escaped as JSON.stringify does.
 *
 * Anything JSON cannot represent faithfully is rejected rather than silently dropped,
 * because a dropped value would give two different requests the same argument hash.
 */

function fail(path: string, what: string): never {
  throw new TypeError(`canonicalJson: cannot serialise ${what} at ${path}`);
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function write(value: unknown, path: string, stack: object[]): string {
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) fail(path, `non-finite number (${String(value)})`);
      // ECMAScript Number::toString; also turns -0 into "0" as RFC 8785 requires.
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "bigint":
      return fail(path, "bigint");
    case "undefined":
      return fail(path, "undefined");
    case "function":
      return fail(path, "function");
    case "symbol":
      return fail(path, "symbol");
    case "object":
      break;
  }
  if (value === null) return "null";
  const obj = value as object;
  if (stack.includes(obj)) fail(path, "circular reference");
  stack.push(obj);
  try {
    if (Array.isArray(obj)) {
      const parts: string[] = [];
      for (let i = 0; i < obj.length; i++) {
        if (!(i in obj)) fail(`${path}[${i}]`, "sparse array hole");
        parts.push(write(obj[i], `${path}[${i}]`, stack));
      }
      return `[${parts.join(",")}]`;
    }
    if (!isPlainObject(obj)) fail(path, "non-plain object");
    const record = obj as Record<string, unknown>;
    // Default sort compares UTF-16 code units, which is what RFC 8785 specifies.
    const keys = Object.keys(record).sort();
    const parts = keys.map(
      (key) => `${JSON.stringify(key)}:${write(record[key], `${path}.${key}`, stack)}`,
    );
    return `{${parts.join(",")}}`;
  } finally {
    stack.pop();
  }
}

export function canonicalJson(value: unknown): string {
  return write(value, "$", []);
}
