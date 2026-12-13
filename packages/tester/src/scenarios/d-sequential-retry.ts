import {
  actionsOf,
  baselineIds,
  describeRetry,
  newEffects,
  notApplicable,
  requestsOf,
} from "./common.ts";
import type { Scenario } from "./types.ts";

/** D: the same request, with the same key, is sent again after the first one succeeded. */
export const scenarioD: Scenario = {
  id: "D",
  name: "Sequential retry",
  mustProve: "Behaviour matches profile",
  async run(context) {
    const tool = context.tool.name;
    const baseline = await baselineIds(context);
    const session = await context.launch([]);
    const key = context.key();
    const args = context.callArgs(key, "both");
    const meta = context.callMeta(key, "both");

    await session.client.callTool(tool, args, meta);
    const afterFirst = await newEffects(context, baseline);
    const requests = (): ReturnType<typeof requestsOf> => requestsOf(session);
    if (
      actionsOf(context, afterFirst.length) !== 1 ||
      afterFirst.length % context.writesPerAction !== 0
    ) {
      return notApplicable(
        afterFirst.length === 0
          ? "The first call left no effect on the provider, so there is nothing to repeat."
          : "A single call produced a different number of provider writes than calibration saw, so the repeat cannot be judged.",
        requests(),
      );
    }
    const retry = await session.client.callTool(tool, args, meta);
    const effects = await newEffects(context, baseline);
    const actions = actionsOf(context, effects.length);
    const duplicate = actions > 1;
    const retried = describeRetry(retry, effects);
    return {
      result: duplicate ? "FAIL" : "PASS",
      summary: duplicate
        ? `The same request was sent again after it succeeded and the action happened ${actions} times.`
        : `The same request was sent again after it succeeded and the action happened once. The repeat ${retried}.`,
      detail: duplicate ? `it ran ${actions} times` : retried,
      effects: { observed: actions, expectedMin: 1, expectedMax: 1 },
      duplicate,
      requests: requests(),
      notes: [],
    };
  },
};
