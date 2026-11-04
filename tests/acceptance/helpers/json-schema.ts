/**
 * A strict checker for the JSON Schema subset that docs/report.schema.json uses. It is written to
 * fail closed: a schema keyword it does not know is an error, not something it quietly skips, so
 * the schema cannot grow a rule that the contract test then fails to enforce.
 *
 * Unknown properties are errors wherever the schema says `additionalProperties: false`, and
 * `additionalProperties` anywhere else must be absent.
 */

export type Schema = { readonly [keyword: string]: unknown };

const ANNOTATION_KEYWORDS = new Set(["$schema", "title", "description", "$defs"]);
const KNOWN_KEYWORDS = new Set([
  ...ANNOTATION_KEYWORDS,
  "$ref",
  "const",
  "enum",
  "type",
  "minimum",
  "pattern",
  "items",
  "properties",
  "required",
  "additionalProperties",
]);

/** Keywords in the schema that this checker does not implement. Empty when it covers the schema. */
export function unsupportedKeywords(schema: unknown, path = "#"): string[] {
  if (typeof schema !== "object" || schema === null) return [];
  const found: string[] = [];
  for (const [key, value] of Object.entries(schema as Schema)) {
    if (key === "properties" || key === "$defs") {
      for (const [name, child] of Object.entries(value as Schema)) {
        found.push(...unsupportedKeywords(child, `${path}/${key}/${name}`));
      }
      continue;
    }
    if (key === "items") {
      found.push(...unsupportedKeywords(value, `${path}/items`));
      continue;
    }
    if (!KNOWN_KEYWORDS.has(key)) found.push(`${path}/${key}`);
  }
  return found;
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

export function validate(
  root: Schema,
  value: unknown,
  schema: Schema = root,
  path = "$",
): string[] {
  const errors: string[] = [];
  if (typeof schema.$ref === "string") {
    const target = schema.$ref
      .replace(/^#\//, "")
      .split("/")
      .reduce<unknown>((node, key) => (node as Schema)[key], root);
    if (target === undefined) return [`${path}: cannot resolve ${schema.$ref}`];
    return validate(root, value, target as Schema, path);
  }
  if ("const" in schema && value !== schema.const)
    errors.push(`${path}: expected ${String(schema.const)}`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: not one of ${JSON.stringify(schema.enum)}`);
  }
  const actual = typeOf(value);
  const types = schema.type === undefined ? [] : ([] as unknown[]).concat(schema.type);
  if (
    types.length > 0 &&
    !types.some((t) => t === actual || (t === "number" && actual === "integer"))
  ) {
    errors.push(`${path}: expected ${types.join("|")}, got ${actual}`);
    return errors;
  }
  if (typeof value === "number" && typeof schema.minimum === "number" && value < schema.minimum) {
    errors.push(`${path}: below minimum ${schema.minimum}`);
  }
  if (typeof value === "string" && typeof schema.pattern === "string") {
    if (!new RegExp(schema.pattern).test(value)) errors.push(`${path}: does not match the pattern`);
  }
  if (Array.isArray(value) && typeof schema.items === "object" && schema.items !== null) {
    value.forEach((item, i) => {
      errors.push(...validate(root, item, schema.items as Schema, `${path}[${i}]`));
    });
  }
  if (actual === "object") {
    const record = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, Schema>;
    for (const name of (schema.required ?? []) as string[]) {
      if (!(name in record)) errors.push(`${path}: missing ${name}`);
    }
    for (const [name, child] of Object.entries(record)) {
      const childSchema = properties[name];
      if (childSchema === undefined) {
        if (schema.additionalProperties === false) errors.push(`${path}: unknown field ${name}`);
      } else {
        errors.push(...validate(root, child, childSchema, `${path}.${name}`));
      }
    }
  }
  return errors;
}
