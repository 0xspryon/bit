/**
 * What one goal reads (surface tree ST4): its own observations and those of the goals it is
 * linked to read (`goal_reads`), as one set — the set every read of "this goal's
 * observations" now takes, so a linked goal's observations reach the reader at the same
 * level as its own. Superseding is computed over this set, which is what makes it per
 * reader: B, which reads A, sees A's observation superseded by B's; A's own set holds no
 * observation of B's, so A still sees its own as current.
 */
import type { Observation } from "@bit/contracts";
import { Effect } from "effect";

import type { ObservationStore, StoredIntent } from "../persistence/store";
import {
  NO_SURFACE_LINKS,
  type SurfaceLinks,
} from "../persistence/surfaceStore";

export interface ReadableObservations {
  /** The goal itself, then the goals it reads, in link order. */
  readonly goals: readonly string[];
  /** Every observation of those goals, ascending by sequence. */
  readonly observations: readonly Observation[];
  /** Another goal's observation → its goal. The reader's own are not in it. */
  readonly goalOf: ReadonlyMap<string, string>;
}

export const readableObservations = (
  store: ObservationStore["Service"],
  goalId: string,
) =>
  Effect.gen(function* () {
    const goals = yield* store.readableGoals(goalId);
    const observations: Observation[] = [];
    const goalOf = new Map<string, string>();
    for (const goal of goals)
      for (const observation of yield* store.observationsForGoal(goal)) {
        observations.push(observation);
        if (goal !== goalId) goalOf.set(observation.observationId, goal);
      }
    observations.sort((a, b) => a.sequence - b.sequence);
    return { goals, observations, goalOf } satisfies ReadableObservations;
  });

/**
 * What {@link briefedObservations} reads beside the observations, for every goal in
 * `goals`: the intents' id, status and kind, the finding intents that build on each, and
 * where the tree puts each observation's assets.
 */
export const readableContext = (
  store: ObservationStore["Service"],
  goals: readonly string[],
) =>
  Effect.gen(function* () {
    const all: {
      readonly intentId: string;
      readonly status: StoredIntent["status"];
      readonly kind: StoredIntent["kind"];
    }[] = [];
    const usedBy = new Map<string, readonly string[]>();
    let surface: SurfaceLinks = NO_SURFACE_LINKS;
    for (const goal of goals) {
      for (const intent of yield* store.intentsForGoal(goal))
        all.push({
          intentId: intent.intentId,
          status: intent.status,
          kind: intent.kind,
        });
      for (const [intentId, ids] of yield* store.findingLinksForGoal(goal))
        usedBy.set(intentId, ids);
      const links = yield* store.surfaceLinksForGoal(goal);
      surface =
        goal === goals[0]
          ? links
          : {
              assets: new Map([...surface.assets, ...links.assets]),
              operations: new Map([...surface.operations, ...links.operations]),
            };
    }
    return { intents: all, usedBy, surface };
  });
