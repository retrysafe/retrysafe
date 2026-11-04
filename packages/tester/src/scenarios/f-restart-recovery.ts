import { lostThenRetry } from "./common.ts";
import type { Scenario } from "./types.ts";

/** F: the server dies right after it acted. It starts again and the client repeats the request. */
export const scenarioF: Scenario = {
  id: "F",
  name: "Restart recovery",
  mustProve: "Ledger prevents naive re-execution",
  run: (context) =>
    lostThenRetry(context, {
      fault: "kill-server",
      placement: "both",
      restart: true,
      lostWhat: "The server was killed just after it acted, then started again",
    }),
};
