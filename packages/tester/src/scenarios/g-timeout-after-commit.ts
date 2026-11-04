import { lostThenRetry } from "./common.ts";
import type { Scenario } from "./types.ts";

/**
 * G: the call times out while the request may or may not have taken effect. The client repeats
 * it; the original then arrives late.
 */
export const scenarioG: Scenario = {
  id: "G",
  name: "Timeout after commit",
  mustProve: "Reconciliation-first",
  run: (context) =>
    lostThenRetry(context, {
      fault: "hold-request",
      placement: "both",
      release: true,
      describeRepeat: false,
      lostWhat: "The call timed out and the original request only arrived after the repeat",
    }),
};
