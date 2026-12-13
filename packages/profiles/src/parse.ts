import { parse } from "yaml";
import type { Profile, ValidationError } from "./types.js";

/**
 * Parses YAML text and validates it with the validator you give it. Returns the profile or the
 * errors, never throws. The site and the command line both come through here, so a profile is
 * read the same way everywhere.
 */
export function parseProfileWith(
  text: string,
  validate: (data: unknown) => ValidationError[],
): { ok: true; profile: Profile } | { ok: false; errors: ValidationError[] } {
  let data: unknown;
  try {
    // Core schema (YAML 1.2): 2026-10-07 stays a string. Duplicate keys are an error.
    data = parse(text, { uniqueKeys: true });
  } catch (error) {
    return { ok: false, errors: [{ path: "$", message: `invalid YAML: ${String(error)}` }] };
  }
  const errors = validate(data);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, profile: data as Profile };
}
