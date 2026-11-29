/**
 * How the server wires agent containment into both drivers and into its boot reap, as
 * small functions `main.ts` calls, so a test can see the wiring (phase B review 3, L2):
 * undoing any of it would bring back CLIs that outlive a killed server, silently.
 *
 * - Every driver gets the owned-process record directory and the startup probe's scopes
 *   **under its own prefix** (`bit-pi-<server>-`, `bit-cc-<server>-`), plus the
 *   instance's `memoryMax` when it has one.
 * - The boot reap stops this installation's leftover scopes of **both** prefixes first,
 *   all at once, and only then reads the records (L3): a record whose process lived in a
 *   scope is stale by then, instead of each one getting SIGTERM and a 3 s grace in turn
 *   while the old CLIs run on.
 */
import { Effect } from "effect";

import {
  DEFAULT_REAP_BOUNDS,
  reapOwnedProcesses,
  type ReapBounds,
  type ReapOutcome,
} from "./ownedProcesses";
import {
  claudeCodeScopePrefix,
  piScopePrefix,
  reapUserScopes,
  withScopePrefix,
  type ScopeAvailability,
  type ScopeReapOutcome,
} from "./userScopes";

/** The scope prefixes of one installation, by the name its startup lines use. */
export const agentScopePrefixes = (
  serverId: string,
): readonly { readonly name: string; readonly prefix: string }[] => [
  { name: "pi", prefix: piScopePrefix(serverId) },
  { name: "claude code", prefix: claudeCodeScopePrefix(serverId) },
];

/** What a driver's harness options get from the server's containment. */
export interface DriverContainment {
  readonly recordDirectory: string;
  readonly containment: ScopeAvailability;
  readonly memoryMax?: string;
}

const driverContainment = (
  prefix: string,
  input: {
    readonly availability: ScopeAvailability;
    readonly recordDirectory: string;
    readonly memoryMax: string | undefined;
  },
): DriverContainment => ({
  recordDirectory: input.recordDirectory,
  containment: withScopePrefix(input.availability, prefix),
  ...(input.memoryMax === undefined ? {} : { memoryMax: input.memoryMax }),
});

/** A Claude Code instance's containment: `bit-cc-<server>-` scopes. */
export const claudeCodeContainment = (input: {
  readonly serverId: string;
  readonly availability: ScopeAvailability;
  readonly recordDirectory: string;
  readonly memoryMax: string | undefined;
}): DriverContainment =>
  driverContainment(claudeCodeScopePrefix(input.serverId), input);

/** A Pi instance's containment: `bit-pi-<server>-` scopes. */
export const piContainment = (input: {
  readonly serverId: string;
  readonly availability: ScopeAvailability;
  readonly recordDirectory: string;
  readonly memoryMax: string | undefined;
}): DriverContainment =>
  driverContainment(piScopePrefix(input.serverId), input);

/** What the boot reap did. */
export interface LeftoverReap {
  readonly scopes: readonly {
    readonly name: string;
    readonly outcomes: readonly ScopeReapOutcome[];
  }[];
  readonly records: readonly ReapOutcome[];
}

/**
 * Ends what a previous run of this process left: its scopes first, every one of both
 * prefixes at once, then whatever its records still name (a CLI with no scope: no user
 * manager, or a record from before scopes). Never fails.
 */
export const reapLeftovers = (input: {
  readonly serverId: string;
  readonly recordDirectory: string;
  readonly bounds?: ReapBounds;
}): Effect.Effect<LeftoverReap> =>
  Effect.gen(function* () {
    const scopes = yield* Effect.forEach(
      agentScopePrefixes(input.serverId),
      ({ name, prefix }) =>
        Effect.map(reapUserScopes(prefix), (outcomes) => ({ name, outcomes })),
      { concurrency: "unbounded" },
    );
    const records = yield* reapOwnedProcesses(
      input.recordDirectory,
      input.bounds ?? DEFAULT_REAP_BOUNDS,
    );
    return { scopes, records };
  });
