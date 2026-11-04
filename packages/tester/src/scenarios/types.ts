/**
 * The common shape of a scenario module (scenarios A to J; see docs/report-format.md).
 *
 * A scenario is handed a target tool and a way to start the server with faults in the
 * transport. It plays what a naive client would do, then asks the provider how many effects
 * really happened. It returns PASS, FAIL or NOT_APPLICABLE with the evidence.
 */
import type { McpTestClient, SentRequest } from "../session.ts";
import type { ObservedEffect } from "../target.ts";
import type { TransportPlan } from "../transport.ts";

export type ScenarioId = "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H" | "I" | "J";

export type ScenarioVerdict = "PASS" | "FAIL" | "NOT_APPLICABLE";

/** How the scenario reached the server. */
export type HarnessMode = "direct" | "through-runtime";

/**
 * `tool_argument`: the tool declares an argument for an idempotency key. `none`: it declares
 * none. The harness always also sends `_meta.idempotencyKey`, the protocol-level carrier.
 */
export type KeyCarrierKind = "tool_argument" | "none";

export interface KeyCarrier {
  readonly kind: KeyCarrierKind;
  /** The argument name when `kind` is `tool_argument`. */
  readonly name: string | null;
}

/** Annotations the server claims for the tool. Untrusted. */
export interface ClaimedAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

/** The tool being tested. */
export interface ToolUnderTest {
  readonly name: string;
  /** Arguments for one ordinary call, without any idempotency key. */
  readonly args: Readonly<Record<string, unknown>>;
  readonly keyCarrier: KeyCarrier;
  readonly annotations: ClaimedAnnotations | null;
}

/** A server started for one scenario, with its client. */
export interface ScenarioSession {
  readonly client: McpTestClient;
  /** Settles when the server (or the runtime around it) has gone. */
  readonly closed: Promise<void>;
}

/** Where a call carries its key. */
export type KeyPlacement = "both" | "meta-only" | "none";

/** An optional compensating action, for scenario H. */
export interface Compensation {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
}

export interface ScenarioContext {
  readonly tool: ToolUnderTest;
  readonly mode: HarnessMode;
  readonly compensation: Compensation | undefined;
  /**
   * How many provider writes one call of this tool makes (at least 1), measured by calibration.
   * An action is `writesPerAction` writes. Scenarios count and report actions, not raw writes.
   */
  readonly writesPerAction: number;
  /** Start the server with these faults. Closed for you when the scenario ends. */
  launch(plan?: TransportPlan): Promise<ScenarioSession>;
  /** Effects the provider has committed for a tool (default: the tool under test), oldest first. */
  effects(tool?: string): Promise<readonly ObservedEffect[]>;
  /** A deterministic key, unique to this scenario and the number `n`. */
  key(n?: number): string;
  /** Arguments for a call that carries `key` as the placement says. */
  callArgs(key: string | null, placement: KeyPlacement): Record<string, unknown>;
  /** `_meta` for a call that carries `key` as the placement says. */
  callMeta(key: string | null, placement: KeyPlacement): Record<string, unknown>;
}

export interface EffectExpectation {
  /**
   * Actions seen on the provider because of this scenario (provider writes divided by the
   * writes one action makes); null if it could not be counted.
   */
  readonly observed: number | null;
  readonly expectedMin: number;
  readonly expectedMax: number;
}

export interface ScenarioOutcome {
  readonly result: ScenarioVerdict;
  /** One plain sentence. */
  readonly summary: string;
  /** Short parenthetical for the text report, e.g. "replay returned original id". */
  readonly detail?: string | undefined;
  readonly effects: EffectExpectation;
  /** More effects than expected: the failure the verdict is about. */
  readonly duplicate: boolean;
  readonly requests: readonly SentRequest[];
  readonly notes: readonly string[];
}

export interface Scenario {
  readonly id: ScenarioId;
  /** Short name used in the report, at most 20 characters. */
  readonly name: string;
  /** What this scenario must prove. */
  readonly mustProve: string;
  run(context: ScenarioContext): Promise<ScenarioOutcome>;
}
