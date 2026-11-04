import { lostThenRetry } from "./common.ts";
import type { Scenario } from "./types.ts";

/** B: the provider commits and the reply never arrives; the client repeats the request. */
export const scenarioB: Scenario = {
  id: "B",
  name: "Lost response",
  mustProve: "Reconcile or UNCERTAIN; never silent repeat",
  run: (context) =>
    lostThenRetry(context, {
      fault: "drop-response",
      placement: "both",
      lostWhat: "The server acted but its reply was lost",
    }),
};
