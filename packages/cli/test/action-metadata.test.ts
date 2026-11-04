import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * GitHub reads every "${{ ... }}" in action.yml as an expression, even inside an input's
 * description, and refuses to load the action when one names a context an action may not use.
 * On October 20 an example in the team-key description named the secrets context, so every run
 * that used the action failed before it started. This pins the contexts the file may name.
 */
const ACTION_YML = fileURLToPath(new URL("../../../action/action.yml", import.meta.url));

// The contexts GitHub allows in a composite action's metadata. "secrets" is not one of them.
const ALLOWED = new Set([
  "inputs",
  "steps",
  "github",
  "env",
  "runner",
  "job",
  "strategy",
  "matrix",
]);

describe("ACTION-METADATA-1: action.yml names only contexts an action may use", () => {
  it("every expression starts with an allowed context, and none names secrets", () => {
    const text = readFileSync(ACTION_YML, "utf8");
    const expressions = [...text.matchAll(/\$\{\{([^}]*)\}\}/g)].map((m) => (m[1] ?? "").trim());
    expect(expressions.length).toBeGreaterThan(0);
    for (const expression of expressions) {
      const context = expression.match(/^[!(\s]*([A-Za-z_]+)/)?.[1] ?? "";
      expect(ALLOWED.has(context), `"${expression}" in action.yml`).toBe(true);
    }
    expect(text).not.toMatch(/\bsecrets\./);
  });
});
