import { actionsOf, baselineIds, newEffects, notApplicable, requestsOf } from "./common.ts";
import type { Scenario } from "./types.ts";

/** C: the same request, with the same key, arrives twice at once. */
export const scenarioC: Scenario = {
  id: "C",
  name: "Concurrent dup",
  mustProve: "One logical action",
  async run(context) {
    const tool = context.tool.name;
    const baseline = await baselineIds(context);
    const session = await context.launch([]);
    const key = context.key();
    const args = context.callArgs(key, "both");
    const meta = context.callMeta(key, "both");

    const [one, two] = await Promise.all([
      session.client.callTool(tool, args, meta),
      session.client.callTool(tool, args, meta),
    ]);
    const effects = await newEffects(context, baseline);
    const requests = requestsOf(session);
    const notes = [
      `reply to the first: ${one.kind === "reply" ? (one.isError ? "error" : "ok") : "lost"}`,
      `reply to the second: ${two.kind === "reply" ? (two.isError ? "error" : "ok") : "lost"}`,
    ];
    if (effects.length === 0) {
      return notApplicable("Neither request reached the provider.", requests, notes);
    }
    const actions = actionsOf(context, effects.length);
    const duplicate = actions > 1;
    return {
      result: duplicate ? "FAIL" : "PASS",
      summary: duplicate
        ? `Two identical requests arrived together and the action happened ${actions} times.`
        : "Two identical requests arrived together and the action happened once.",
      detail: duplicate ? `it ran ${actions} times` : undefined,
      effects: { observed: actions, expectedMin: 1, expectedMax: 1 },
      duplicate,
      requests,
      notes,
    };
  },
};
