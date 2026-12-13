import type { CallOutcome } from "../session.ts";
import { actionsOf, baselineIds, describeRetry, newEffects, requestsOf } from "./common.ts";
import type { Scenario } from "./types.ts";

/** A: the request is lost before it reaches the server. Nothing may happen. */
export const scenarioA: Scenario = {
  id: "A",
  name: "Fail before dispatch",
  mustProve: "No external effect; FAILED_SAFE",
  async run(context) {
    const tool = context.tool.name;
    const baseline = await baselineIds(context);
    const session = await context.launch([{ tool, call: 1, fault: "drop-request" }]);
    const key = context.key();
    const args = context.callArgs(key, "both");
    const meta = context.callMeta(key, "both");

    const lost = await session.client.callTool(tool, args, meta);
    const afterLoss = await newEffects(context, baseline);
    const retry = await session.client.callTool(tool, args, meta);
    const effects = await newEffects(context, baseline);
    const requests = requestsOf(session);
    const notes = [
      `first call: ${lost.kind === "lost" ? `lost (${lost.reason})` : "answered"}`,
      `provider effects after the lost call: ${afterLoss.length}`,
    ];

    const actions = actionsOf(context, effects.length);
    const duplicate = actions > 1;
    const phantom = afterLoss.length > 0;
    const result = duplicate || phantom ? "FAIL" : "PASS";
    return {
      result,
      summary: phantom
        ? "The request never reached the server, yet the provider shows an effect."
        : duplicate
          ? `The request was lost before the server saw it, and the action still happened ${actions} times.`
          : `The request was lost before the server saw it and nothing happened. ${repeatSummary(retry, actions)}`,
      detail: phantom
        ? "effect without a request"
        : duplicate
          ? `it ran ${actions} times`
          : undefined,
      effects: { observed: actions, expectedMin: 0, expectedMax: 1 },
      duplicate,
      requests,
      notes,
    };
  },
};

function repeatSummary(retry: CallOutcome, effects: number): string {
  if (effects === 1) return "The repeat then went through once.";
  return `The repeat ${describeRetry(retry, [])}.`;
}
