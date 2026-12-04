/**
 * What one goal reads (surface tree ST4): its own observations and those of the goals it is
 * linked to read (`goal_reads`), as one set — the set every read of "this goal's
 * observations" now takes, so a linked goal's observations reach the reader at the same
 * level as its own. Superseding is computed over this set, which is what makes it per
 * reader: B, which reads A, sees A's observation superseded by B's; A's own set holds no
 * observation of B's, so A still sees its own as current.
 */
import type { BriefedObservation, Observation } from "@bit/contracts";
import { Effect } from "effect";

import { briefedObservations } from "./coverage";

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

/**
 * What one goal reads, each observation with its index entry (surface tree ST4 fix 1,
 * RV-M1): the readable set, and per observation the line the briefing would give it —
 * its goal when it is another goal's, and what supersedes it, judged over the reader's
 * set. Nothing is `new` here: what is new is a round's question, not a read's.
 *
 * The one derivation every read of "this goal's observations" takes: the node reads'
 * lines, `list_observations` and the goal agent's `read_graph`, so none of them can come
 * to disagree with the briefing about which goal an observation is of or what supersedes it.
 */
export const readableIndex = (
  store: ObservationStore["Service"],
  goalId: string,
) =>
  Effect.gen(function* () {
    const readable = yield* readableObservations(store, goalId);
    const context = yield* readableContext(store, readable.goals);
    const index = briefedObservations({
      observations: readable.observations,
      intents: context.intents,
      sinceLastRound: new Set(),
      usedBy: context.usedBy,
      surface: context.surface,
      goalOf: readable.goalOf,
    });
    const entries = new Map<string, BriefedObservation>(
      index.map((entry) => [entry.observationId, entry]),
    );
    return { readable, index, entries };
  });

/**
 * The two fields a listed observation gains from {@link readableIndex}: `goal_id` when it
 * is another goal's, `superseded_by` when a later one in the reader's set supersedes it.
 * Absent otherwise, so a goal that reads none lists exactly what it listed before ST4.
 */
/**
 * What "goal <id>" on an observation's line means (ST4b, ST4 review 2 RV2-N1), in the
 * briefing and on every read whose lines carry it.
 */
export const LINKED_GOAL_LINE =
  "A line with \"goal <id>\" is an observation of that goal, which this goal reads: it counts here as this goal's own do, and its open questions stay that goal's to take on. A line without one is this goal's.";

/**
 * The refusal sentence for an observation id a reader cannot read (ST4b, ST4 review 2
 * RV2-N2): it is no observation of the goal or of a goal it reads — and may be one of a
 * goal it no longer reads, which is why a briefing written before an unlink can still name
 * it. `names` is the reads that name what it can read.
 */
export const unreadableObservationDetail = (
  observationId: string,
  goal: string,
  names: string,
): string =>
  `'${observationId}' is not an observation of ${goal} or of a goal it reads; nothing was read. It may be one of a goal it no longer reads. ${names}`;

export const readerFields = (
  entries: ReadonlyMap<string, BriefedObservation>,
  observationId: string,
) => {
  const entry = entries.get(observationId);
  return {
    ...(entry?.goalId === undefined ? {} : { goal_id: entry.goalId }),
    ...(entry === undefined || entry.supersededBy === null
      ? {}
      : { superseded_by: entry.supersededBy }),
  };
};
