import { lostThenRetry, notApplicable } from "./common.ts";
import type { Scenario } from "./types.ts";

/**
 * J: the server says its tool is idempotent. That claim is untrusted. A client that believed
 * it would repeat the call blind, with no key. If that duplicates, the claim was false.
 */
export const scenarioJ: Scenario = {
  id: "J",
  name: "Annotation trust",
  mustProve: "idempotentHint: true from an untrusted server does not unlock retry",
  async run(context) {
    if (context.tool.annotations?.idempotentHint !== true) {
      return notApplicable(
        "The tool does not claim to be idempotent, so there is no claim to test.",
      );
    }
    return lostThenRetry(context, {
      fault: "drop-response",
      placement: "none",
      lostWhat:
        "The tool claims to be idempotent and its reply was lost, so the client repeated the call with no key",
    });
  },
};
