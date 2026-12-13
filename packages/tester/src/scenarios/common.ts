/** Shared pieces of the scenario modules. */
import type { CallOutcome, SentRequest } from "../session.ts";
import type { ObservedEffect } from "../target.ts";
import type { TransportFaultKind } from "../transport.ts";
import type { KeyPlacement, ScenarioContext, ScenarioOutcome, ScenarioSession } from "./types.ts";

/** Effects that appeared after `baseline` was taken. */
export async function newEffects(
  context: ScenarioContext,
  baseline: ReadonlySet<string>,
  tool?: string,
): Promise<readonly ObservedEffect[]> {
  return (await context.effects(tool)).filter((e) => !baseline.has(e.id));
}

export async function baselineIds(context: ScenarioContext): Promise<Set<string>> {
  return new Set((await context.effects()).map((e) => e.id));
}

/** How many whole actions `writes` provider writes make up, when one action is `context.writesPerAction` writes. */
export function actionsOf(context: ScenarioContext, writes: number): number {
  return Math.ceil(writes / Math.max(1, context.writesPerAction));
}

export function notApplicable(
  summary: string,
  requests: readonly SentRequest[] = [],
  notes: readonly string[] = [],
): ScenarioOutcome {
  return {
    result: "NOT_APPLICABLE",
    summary,
    effects: { observed: null, expectedMin: 0, expectedMax: 0 },
    duplicate: false,
    requests,
    notes,
  };
}

export function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

/** The requests every client in `sessions` sent, in the order they were sent. */
export function requestsOf(...sessions: readonly ScenarioSession[]): SentRequest[] {
  const seen = new Set<ScenarioSession>();
  const out: SentRequest[] = [];
  for (const session of sessions) {
    if (seen.has(session)) continue;
    seen.add(session);
    out.push(...session.client.requests);
  }
  return out.map((request, index) => ({ ...request, n: index + 1 }));
}

/** How the retry ended, in a few plain words. */
export function describeRetry(retry: CallOutcome, effects: readonly ObservedEffect[]): string {
  if (retry.kind === "lost") return `got no answer (${retry.reason})`;
  if (retry.runtimeCode !== null && retry.runtimeCode !== "retrysafe.deduplicated") {
    return "was stopped by RetrySafe, which could not tell whether the first try happened";
  }
  if (retry.deduplicated) return "was recognised by RetrySafe as already done";
  if (retry.effectId !== null && effects.some((e) => e.id === retry.effectId)) {
    return "got back the original result";
  }
  if (retry.isError) return "was refused by the server";
  return "was answered without a second effect";
}

export interface LostThenRetryOptions {
  readonly fault: TransportFaultKind;
  readonly placement: KeyPlacement;
  /** The server is killed by the fault and started again before the retry. */
  readonly restart?: boolean;
  /** The fault holds the request; let it go after the retry and wait for its answer. */
  readonly release?: boolean;
  /** What went wrong, as one plain sentence without a full stop. */
  readonly lostWhat: string;
  /** Say how the repeat ended. Default true; off where the repeat is not the first to act. */
  readonly describeRepeat?: boolean;
}

/**
 * The shape shared by B, F, G, I and J: the first call is made and something goes wrong in the
 * transport; the client then repeats the same request as a new request; finally the provider
 * is asked how many effects really exist. More than one is a duplicate.
 */
export async function lostThenRetry(
  context: ScenarioContext,
  options: LostThenRetryOptions,
): Promise<ScenarioOutcome> {
  const tool = context.tool.name;
  const baseline = await baselineIds(context);
  const first = await context.launch([{ tool, call: 1, fault: options.fault }]);
  const key = options.placement === "none" ? null : context.key();
  const args = context.callArgs(key, options.placement);
  const meta = context.callMeta(key, options.placement);

  const firstOutcome = await first.client.callTool(tool, args, meta);
  const afterFirst = await newEffects(context, baseline);
  if (!options.release && afterFirst.length < 1) {
    return notApplicable(
      "The first call left no effect on the provider, so there is nothing to repeat. Check that the server is pointed at the fake provider.",
      requestsOf(first),
    );
  }

  let second = first;
  if (options.restart) {
    await first.closed;
    second = await context.launch([]);
  }
  const retry = await second.client.callTool(tool, args, meta);
  if (options.release) {
    first.client.release();
    await first.client.waitForEvent("response-late");
  }

  const effects = await newEffects(context, baseline);
  const actions = actionsOf(context, effects.length);
  const requests = requestsOf(first, second);
  const notes = [
    `first call: ${firstOutcome.kind === "lost" ? `lost (${firstOutcome.reason})` : "answered"}`,
    `provider effects after the first call: ${afterFirst.length}`,
  ];
  if (effects.length === 0) {
    return notApplicable(
      "No effect ever reached the provider, so a duplicate could not be judged.",
      requests,
      notes,
    );
  }
  const retried = describeRetry(retry, effects);
  const duplicate = actions > 1;
  const repeat = options.describeRepeat === false ? "" : ` The repeat ${retried}.`;
  return {
    result: duplicate ? "FAIL" : "PASS",
    summary: duplicate
      ? `${options.lostWhat}. The client repeated the request and the action happened ${actions} times.`
      : `${options.lostWhat}. The client repeated the request and the action happened once.${repeat}`,
    detail: duplicate ? `it ran ${actions} times` : retried,
    effects: { observed: actions, expectedMin: 1, expectedMax: 1 },
    duplicate,
    requests,
    notes,
  };
}
