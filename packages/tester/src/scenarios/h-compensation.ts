import { actionsOf, baselineIds, newEffects, notApplicable, requestsOf } from "./common.ts";
import type { Scenario } from "./types.ts";

/**
 * H: a declared compensating action. It must show up as a new action next to the original,
 * not make the original vanish as if it had been rolled back.
 */
export const scenarioH: Scenario = {
  id: "H",
  name: "Compensation",
  mustProve: "Behaves as documented; not mislabelled as rollback",
  async run(context) {
    const compensation = context.compensation;
    if (compensation === undefined) {
      return notApplicable("No compensating action was declared for this tool.");
    }
    const tool = context.tool.name;
    const originals = await baselineIds(context);
    const compensations = new Set((await context.effects(compensation.tool)).map((e) => e.id));
    const session = await context.launch([]);
    const key = context.key();
    await session.client.callTool(
      tool,
      context.callArgs(key, "both"),
      context.callMeta(key, "both"),
    );
    const created = await newEffects(context, originals);
    if (actionsOf(context, created.length) !== 1) {
      return notApplicable(
        "The action did not produce exactly one action, so its compensation cannot be judged.",
        requestsOf(session),
      );
    }
    await session.client.callTool(compensation.tool, compensation.args, {});
    const compensated = await newEffects(context, compensations, compensation.tool);
    const remaining = await newEffects(context, originals);
    const requests = requestsOf(session);
    const recorded = compensated.length >= 1;
    const kept = actionsOf(context, remaining.length) === 1;
    return {
      result: recorded && kept ? "PASS" : "FAIL",
      summary:
        recorded && kept
          ? "The compensating action was recorded as a new action, and the original is still on record."
          : !recorded
            ? "The compensating action left no record on the provider."
            : "The original action disappeared after compensation, which makes it a rollback, not a compensation.",
      detail:
        recorded && kept
          ? undefined
          : !recorded
            ? "no compensation recorded"
            : "looks like rollback",
      effects: { observed: actionsOf(context, remaining.length), expectedMin: 1, expectedMax: 1 },
      duplicate: false,
      requests,
      notes: [`compensating action: ${compensation.tool}`],
    };
  },
};
