/**
 * The profile checks without the file system or run-time code building, so a Cloudflare Worker
 * (the site) can run them. It checks against the same schema and the same rules as
 * `retrysafe profile validate`: the schema is the compiled copy (standalone-schema.generated.js,
 * kept in step by a test) and the rules are rules.ts, shared with validate.ts.
 */
import { parseProfileWith } from "./parse.js";
import { validateWith } from "./rules.js";
import checkSchema from "./standalone-schema.generated.js";
import type { Profile, ValidationError } from "./types.js";

export type { Profile, ValidationError } from "./types.js";

export function validateProfilePortable(obj: unknown): ValidationError[] {
  return validateWith((value) => (checkSchema(value) ? null : (checkSchema.errors ?? [])), obj);
}

export function parseProfilePortable(
  text: string,
): { ok: true; profile: Profile } | { ok: false; errors: ValidationError[] } {
  return parseProfileWith(text, validateProfilePortable);
}
