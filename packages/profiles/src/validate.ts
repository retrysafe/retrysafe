import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import { validateWith } from "./rules.js";
import type { ValidationError } from "./types.js";

/** Location of the JSON Schema file. Same relative depth from `src/` and from `dist/`. */
export const SCHEMA_PATH = fileURLToPath(
  new URL("../schema/effect-profile.v0.2.schema.json", import.meta.url),
);

let compiled: ReturnType<Ajv2020["compile"]> | undefined;

function schemaValidator(): ReturnType<Ajv2020["compile"]> {
  if (compiled === undefined) {
    const schema: object = JSON.parse(readFileSync(SCHEMA_PATH, "utf8"));
    const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
    compiled = ajv.compile(schema);
  }
  return compiled;
}

export { isIsoDate, pointerToPath } from "./rules.js";

/**
 * Validates a parsed profile (schema, then semantic rules). Returns every problem found, each
 * with a JSON path. An empty array means the profile is valid.
 */
export function validateProfile(obj: unknown): ValidationError[] {
  const validate = schemaValidator();
  return validateWith((value) => (validate(value) ? null : (validate.errors ?? [])), obj);
}
