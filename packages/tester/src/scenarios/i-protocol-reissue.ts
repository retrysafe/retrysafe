import { lostThenRetry } from "./common.ts";
import type { Scenario } from "./types.ts";

/**
 * I: the stream breaks under a call (protocol 2026-07-28). The client has to send the request
 * again as a new request. It only carries the key in `_meta`, which is all a protocol layer
 * knows about, not in a tool argument.
 */
export const scenarioI: Scenario = {
  id: "I",
  name: "Protocol re-issue",
  mustProve: "Re-issue of a mutating call is intercepted, not forwarded blind",
  run: (context) =>
    lostThenRetry(context, {
      fault: "break-stream",
      placement: "meta-only",
      lostWhat:
        "The stream broke after the server acted, and the key was only in the request metadata",
    }),
};
