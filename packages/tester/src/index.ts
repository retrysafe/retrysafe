/** Fault-injection harness, scenarios, reporter and badge. */
export const PACKAGE_NAME = "@retrysafe/tester";

export * from "./fake-client.ts";
export * from "./fake-provider.ts";
export * from "./fake-server.ts";
export * from "./fake-server-stdio.ts";
export * from "./faults.ts";
export * from "./key-names.ts";
export * from "./providers/http-fake.ts";
export * from "./providers/more-profiles.ts";
export * from "./repeat-shape.ts";
export * from "./reporter.ts";
export * from "./rescore.ts";
export type {
  HarnessOptions,
  HarnessResult,
  JudgedEndpoint,
  ListedTool,
  NoSecondRequest,
  ObservationCheck,
  RepairRequest,
  RepeatEvidence,
  RepeatedRequest,
  ScenarioRun,
  SkippedTool,
  SortedWrites,
  ToolRun,
} from "./runner.ts";
// runner.ts is listed by name: TrafficBook is exported there for the tests only, not public API.
export {
  DEFAULT_MAX_REPAIRS,
  DEFAULT_MAX_TOOL_CALLS,
  DEFAULT_MAX_TOOLS,
  detectKeyCarrier,
  groupRequests,
  MAX_READ_TOOL_CALLS,
  mergeEvidence,
  NO_SECOND_EFFECT_SUMMARY,
  READ_TOOL_WAIT_MS,
  ROLE_CHANGED_SUMMARY,
  readAnnotations,
  runHarness,
  SAME_KEY_REPEAT_SUMMARY,
  SET_ASIDE_SUMMARY,
  sameKeyRepeats,
  sampleArgs,
  THIN_REPEAT_SUMMARY,
} from "./runner.ts";
export * from "./scenarios/index.ts";
export * from "./server-env.ts";
export * from "./session.ts";
export * from "./target.ts";
export * from "./traffic.ts";
export * from "./transport.ts";
