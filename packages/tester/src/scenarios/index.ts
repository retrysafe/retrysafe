import { scenarioA } from "./a-fail-before-dispatch.ts";
import { scenarioB } from "./b-lost-response.ts";
import { scenarioC } from "./c-concurrent-duplicate.ts";
import { scenarioD } from "./d-sequential-retry.ts";
import { scenarioE } from "./e-distinct-operations.ts";
import { scenarioF } from "./f-restart-recovery.ts";
import { scenarioG } from "./g-timeout-after-commit.ts";
import { scenarioH } from "./h-compensation.ts";
import { scenarioI } from "./i-protocol-reissue.ts";
import { scenarioJ } from "./j-annotation-trust.ts";
import type { Scenario } from "./types.ts";

export * from "./common.ts";
export * from "./types.ts";
export {
  scenarioA,
  scenarioB,
  scenarioC,
  scenarioD,
  scenarioE,
  scenarioF,
  scenarioG,
  scenarioH,
  scenarioI,
  scenarioJ,
};

/** Scenarios A to J, in the order docs/report-format.md lists them. */
export const ALL_SCENARIOS: readonly Scenario[] = [
  scenarioA,
  scenarioB,
  scenarioC,
  scenarioD,
  scenarioE,
  scenarioF,
  scenarioG,
  scenarioH,
  scenarioI,
  scenarioJ,
];
