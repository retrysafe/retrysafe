import { actionsOf, baselineIds, newEffects, notApplicable, requestsOf } from "./common.ts";
import type { Scenario } from "./types.ts";

/** E: same arguments, different keys. Both are real actions and both must happen. */
export const scenarioE: Scenario = {
  id: "E",
  name: "Distinct ops",
  mustProve: "Two legitimate actions, no over-dedup",
  async run(context) {
    const tool = context.tool.name;
    const baseline = await baselineIds(context);
    const session = await context.launch([]);
    const first = context.key(1);
    const second = context.key(2);

    await session.client.callTool(
      tool,
      context.callArgs(first, "both"),
      context.callMeta(first, "both"),
    );
    await session.client.callTool(
      tool,
      context.callArgs(second, "both"),
      context.callMeta(second, "both"),
    );
    const effects = await newEffects(context, baseline);
    const requests = requestsOf(session);
    if (effects.length === 0) {
      return notApplicable("Neither call reached the provider.", requests);
    }
    const actions = actionsOf(context, effects.length);
    const merged = actions < 2;
    const duplicate = actions > 2;
    return {
      result: merged || duplicate ? "FAIL" : "PASS",
      summary: merged
        ? "Two separate actions with the same arguments but different keys were merged into one."
        : duplicate
          ? `Two separate actions were carried out ${actions} times.`
          : "Two separate actions with the same arguments but different keys both happened.",
      detail: merged ? "merged into one" : duplicate ? `it ran ${actions} times` : undefined,
      effects: { observed: actions, expectedMin: 2, expectedMax: 2 },
      duplicate,
      requests,
      notes: [],
    };
  },
};
