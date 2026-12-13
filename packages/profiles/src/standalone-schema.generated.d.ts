import type { ErrorObject } from "ajv";

/** The Effect Profile schema compiled to plain code. See scripts/generate-standalone.mjs. */
declare const validate: ((data: unknown) => boolean) & { errors?: ErrorObject[] | null };
export default validate;
export { validate };
