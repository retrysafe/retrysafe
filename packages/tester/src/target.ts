/**
 * What the harness needs to know about the server under test, and how it sees the effects.
 *
 * ## Pointing a third-party server at a fake provider
 *
 * The harness never trusts the server's own account of what it did. It asks a fake provider
 * that records every outbound mutation. For a server to be testable, its mutations must land
 * in that provider. Two routes exist:
 *
 * 1. State file (works today). The harness sets `RETRYSAFE_FAKE_PROVIDER_STATE` in the server's
 *    environment to the path of an empty JSON-lines file. Our fake MCP server appends one
 *    `{"type":"effect","effect":{...}}` line per committed mutation. A server that can be built
 *    against a test double (a wrapper, a test build, a shim around its SDK) can write the same
 *    lines. This is `stateFileProviderAdapter`.
 * 2. Fake provider over HTTP. `providers/http-fake.ts` is a recording fake of a provider's web
 *    API. It counts every request that would change something (POST, PUT, PATCH, DELETE, GraphQL
 *    mutations) as one effect, and models a provider's idempotency only where the provider's
 *    public documentation describes it. `httpFakeProviderAdapter` runs it inside this process and returns the
 *    environment that moves the server's base URL to it; `HttpFakeObserver` reads its record.
 *    For a server in a container on a network with no way out, run `providers/http-fake-bin.ts`
 *    in a second container on the same network.
 *
 * With neither route the harness has no observation path and reports the server as UNTESTABLE
 * rather than guessing.
 */
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider } from "./fake-provider.ts";
import { FAKE_PROVIDER_STATE_ENV } from "./fake-server-stdio.ts";
import type { BodyFacts, BodyShape } from "./repeat-shape.ts";

/** One mutation the provider committed. No payloads: the report never carries them. */
export interface ObservedEffect {
  readonly id: string;
  /** The tool or operation that caused it. */
  readonly operation: string;
  readonly idempotencyKey: string | null;
  /** Where the request went, when the observer can tell. Used only to name it in the report. */
  readonly host?: string;
  readonly method?: string;
  readonly path?: string;
  /**
   * True when the provider that recorded this write has no profile of its own: it records the key
   * and ignores it, so the scan cannot tell what the real service would do with the same key.
   */
  readonly keyUnmodelled?: boolean;
  /**
   * Whether the provider that recorded this write has repeat protection: true when it honours a
   * repeat key, false when it is known to have none. Absent when the observer cannot tell.
   */
  readonly keyHonoured?: boolean;
  /** When the provider committed it (Date.now), for telling which tool call it belongs to. */
  readonly atMs?: number;
  /**
   * From `recorded()` only: true when the scan's counting rule counts this host (a provider on the
   * known lists, the stand-in's own addresses, the server's settings, flags or files, an address in
   * a tool's arguments); false for any other host.
   */
  readonly countedHost?: boolean;
  /** From `recorded()` only: true for a known provider API host (the known-services list). */
  readonly listedHost?: boolean;
  /** For a GraphQL mutation: its root fields, comma separated. */
  readonly fields?: string;
  /**
   * True when the request's path, query or body holds one of `needles` (with `part` "address",
   * its path or query only). Present only when the observer kept the request's text; the text
   * itself never leaves the observer.
   */
  readonly carries?: (needles: readonly string[], part?: "address") => boolean;
  /**
   * A digest of the request's address (path and query) and body, a JSON body compared as parsed:
   * two writes with the same digest sent the same request. Present only when the observer kept the
   * request's text; used only to compare two writes, never stored.
   */
  readonly requestDigest?: () => string;
  /**
   * The request body's shape: its field names only, never a value, with every name that holds one
   * of `values` (the call's own values, lower case) left out. Present only when the observer kept
   * the request's text; the text itself never leaves the observer.
   */
  readonly bodyShape?: (values: readonly string[]) => BodyShape;
  /**
   * What the request body says (its JSON-RPC methods, whether SQL in it writes), with anything that
   * is one of `values` left out. Present only when the observer kept the request's text.
   */
  readonly bodyFacts?: (values: readonly string[]) => BodyFacts;
}

/** Reads what the provider actually did. */
export interface EffectObserver {
  /** Every effect committed by `tool`, oldest first. */
  effects(tool: string): Promise<readonly ObservedEffect[]>;
  /**
   * Writes the observer saw but does not count: requests to an address the scan does not count.
   * They never make a tool repeat or safe: any one of them makes the tool "Unclear", unless a
   * counted request repeated.
   */
  outside?(tool: string): Promise<readonly ObservedEffect[]>;
  /**
   * Every write recorded so far, counted or not, whatever tool was being tested, oldest first, each
   * with `atMs` and `countedHost`. The behaviour rule (traffic.ts) judges each endpoint from these.
   */
  recorded?(): Promise<readonly ObservedEffect[]>;
}

/** The provider side of a test run. */
export interface ProviderBinding {
  /** Added to the server's environment so it talks to the fake provider. */
  readonly env: Readonly<Record<string, string>>;
  readonly observer: EffectObserver;
  dispose?(): Promise<void>;
}

/** Creates a provider binding for one test run. Implement this for a new kind of provider. */
export interface ProviderAdapter {
  readonly name: string;
  /** `workdir` is a scratch directory the adapter may use. */
  bind(workdir: string): Promise<ProviderBinding>;
}

/** Observes effects by reading the fake provider's JSON-lines state file. */
export class StateFileObserver implements EffectObserver {
  readonly #path: string;

  constructor(path: string) {
    this.#path = path;
  }

  effects(tool: string): Promise<readonly ObservedEffect[]> {
    return Promise.resolve(
      FakeProvider.readEffects(this.#path)
        .filter((effect) => effect.operation === tool)
        .map((effect) => ({
          id: effect.id,
          operation: effect.operation,
          idempotencyKey: effect.idempotencyKey,
          ...(effect.honoursKey === undefined ? {} : { keyHonoured: effect.honoursKey }),
        })),
    );
  }
}

/** The state-file route: works with the fake server today and with any server that writes it. */
export const stateFileProviderAdapter: ProviderAdapter = {
  name: "state-file",
  bind(workdir: string): Promise<ProviderBinding> {
    mkdirSync(workdir, { recursive: true });
    const path = join(workdir, "provider-state.jsonl");
    closeSync(openSync(path, "a"));
    return Promise.resolve({
      env: { [FAKE_PROVIDER_STATE_ENV]: path },
      observer: new StateFileObserver(path),
    });
  },
};
