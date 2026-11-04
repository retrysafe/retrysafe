import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { parse } from "yaml";
import type { Profile, ValidationError } from "./types.js";
import { validateProfile } from "./validate.js";

/** Thrown when a profile file cannot be read, parsed or validated. */
export class ProfileError extends Error {
  readonly file: string;
  readonly errors: readonly ValidationError[];

  constructor(file: string, errors: readonly ValidationError[]) {
    super(`${file}: ${errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
    this.name = "ProfileError";
    this.file = file;
    this.errors = errors;
  }
}

/** Parses YAML text and validates it. Returns the profile or the errors, never throws. */
export function parseProfile(
  text: string,
): { ok: true; profile: Profile } | { ok: false; errors: ValidationError[] } {
  let data: unknown;
  try {
    // Core schema (YAML 1.2): 2026-10-07 stays a string. Duplicate keys are an error.
    data = parse(text, { uniqueKeys: true });
  } catch (error) {
    return { ok: false, errors: [{ path: "$", message: `invalid YAML: ${String(error)}` }] };
  }
  const errors = validateProfile(data);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, profile: data as Profile };
}

/** Reads, parses and validates one profile file. Throws ProfileError if it is not valid. */
export function loadProfile(path: string): Profile {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new ProfileError(path, [{ path: "$", message: `cannot read file: ${String(error)}` }]);
  }
  const result = parseProfile(text);
  if (!result.ok) throw new ProfileError(path, result.errors);
  return result.profile;
}

export function isProfileFile(name: string): boolean {
  const ext = extname(name);
  return ext === ".yaml" || ext === ".yml";
}

/** Every profile file under `dir`, sorted, as absolute-or-relative paths joined onto `dir`. */
export function listProfileFiles(dir: string): string[] {
  const found: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && isProfileFile(entry.name)) found.push(full);
    }
  };
  walk(dir);
  return found.sort();
}

export interface LoadedProfile {
  readonly path: string;
  readonly profile: Profile;
}

/**
 * Problems that only show up across files: the file must sit at <provider>/<operation>.yaml, and
 * no two files may describe the same operation.
 */
export function layoutErrors(
  dir: string,
  loaded: readonly LoadedProfile[],
): Map<string, ValidationError[]> {
  const byFile = new Map<string, ValidationError[]>();
  const add = (file: string, error: ValidationError) => {
    byFile.set(file, [...(byFile.get(file) ?? []), error]);
  };
  const seen = new Map<string, string>();
  for (const { path, profile } of loaded) {
    const expected = [profile.provider, `${profile.operation}.yaml`].join(sep);
    const actual = relative(dir, path);
    if (actual !== expected && actual !== expected.replace(/\.yaml$/, ".yml")) {
      add(path, {
        path: "$.operation",
        message: `file is at ${actual} but provider and operation say ${expected}`,
      });
    }
    const id = `${profile.provider}/${profile.operation}`;
    const first = seen.get(id);
    if (first !== undefined) {
      add(path, { path: "$.operation", message: `duplicates ${id} already defined in ${first}` });
    } else seen.set(id, path);
  }
  return byFile;
}

/**
 * Loads every profile under `dir` (recursive). Throws ProfileError listing every problem if any
 * file is invalid or misplaced.
 */
export function loadProfileDir(dir: string): LoadedProfile[] {
  if (!statSync(dir).isDirectory()) {
    throw new ProfileError(dir, [{ path: "$", message: "not a directory" }]);
  }
  const loaded: LoadedProfile[] = [];
  const problems: string[] = [];
  const all: ValidationError[] = [];
  for (const path of listProfileFiles(dir)) {
    try {
      loaded.push({ path, profile: loadProfile(path) });
    } catch (error) {
      if (error instanceof ProfileError) {
        for (const e of error.errors) {
          problems.push(`${path}: ${e.path} ${e.message}`);
          all.push(e);
        }
      } else throw error;
    }
  }
  for (const [file, errors] of layoutErrors(dir, loaded)) {
    for (const e of errors) {
      problems.push(`${file}: ${e.path} ${e.message}`);
      all.push(e);
    }
  }
  if (problems.length > 0) {
    const error = new ProfileError(dir, all);
    error.message = `${dir}: ${problems.length} problem(s)\n${problems.join("\n")}`;
    throw error;
  }
  return loaded;
}
