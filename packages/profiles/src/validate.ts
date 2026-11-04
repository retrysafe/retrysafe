import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ErrorObject } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { Profile, ValidationError } from "./types.js";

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

/** "/idempotency/scope/0" -> "$.idempotency.scope[0]". */
export function pointerToPath(pointer: string): string {
  let path = "$";
  for (const raw of pointer.split("/").slice(1)) {
    const part = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    path += /^[0-9]+$/.test(part) ? `[${part}]` : `.${part}`;
  }
  return path;
}

function describe(error: ErrorObject): ValidationError {
  const base = pointerToPath(error.instancePath);
  switch (error.keyword) {
    case "required":
      return {
        path: `${base}.${String(error.params.missingProperty)}`,
        message: "is required",
      };
    case "additionalProperties":
      return {
        path: `${base}.${String(error.params.additionalProperty)}`,
        message: "is not a known field",
      };
    case "enum":
      return {
        path: base,
        message: `must be one of ${JSON.stringify(error.params.allowedValues)}`,
      };
    case "const":
      return { path: base, message: `must be ${JSON.stringify(error.params.allowedValue)}` };
    default:
      return { path: base, message: error.message ?? `failed ${error.keyword}` };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True for a real calendar date written YYYY-MM-DD. */
export function isIsoDate(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(value);
  if (match === null) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/** Rules the schema cannot express. Runs only on a profile that already passed the schema. */
function semanticErrors(profile: Profile): ValidationError[] {
  const errors: ValidationError[] = [];
  const add = (path: string, message: string) => errors.push({ path, message });
  const { idempotency, reconciliation, evidence } = profile;

  if (profile.trust_level === "VERIFIED" && !(evidence.fault_tested && evidence.fault_test_run)) {
    add(
      "$.trust_level",
      "VERIFIED requires evidence.fault_tested true and a non-null evidence.fault_test_run",
    );
  }
  if (evidence.fault_tested && evidence.fault_test_run === null) {
    add("$.evidence.fault_test_run", "fault_tested true requires a fault_test_run");
  }
  if (!evidence.fault_tested && evidence.fault_test_run !== null) {
    add("$.evidence.fault_tested", "a fault_test_run is recorded, so fault_tested must be true");
  }
  if (!isIsoDate(evidence.last_verified)) {
    add("$.evidence.last_verified", "must be a real ISO date, YYYY-MM-DD");
  }
  if (idempotency.carrier === "none" && idempotency.supported) {
    add("$.idempotency.supported", 'carrier "none" requires supported false');
  }
  if (idempotency.supported && idempotency.field === null) {
    add("$.idempotency.field", "supported true requires the field that carries the key");
  }
  const primary = reconciliation.primary;
  if (primary?.strategy === "replay_same_key") {
    if (!idempotency.supported) {
      add(
        "$.reconciliation.primary.strategy",
        "replay_same_key requires idempotency.supported true",
      );
    }
    if (idempotency.ttl === null) {
      add(
        "$.reconciliation.primary.strategy",
        "replay_same_key requires a non-null idempotency.ttl: replaying after the key expires can repeat the effect",
      );
    }
  }
  if (primary?.deadline === "ttl" && idempotency.ttl === null) {
    add("$.reconciliation.primary.deadline", 'deadline "ttl" requires a non-null idempotency.ttl');
  }
  return errors;
}

/**
 * Validates a parsed profile (schema, then semantic rules). Returns every problem found, each
 * with a JSON path. An empty array means the profile is valid.
 */
export function validateProfile(obj: unknown): ValidationError[] {
  const validate = schemaValidator();
  if (!validate(obj)) return (validate.errors ?? []).map(describe);
  // The schema guarantees the shape, so the narrowing here is safe.
  if (!isRecord(obj)) return [{ path: "$", message: "must be an object" }];
  return semanticErrors(obj as unknown as Profile);
}
