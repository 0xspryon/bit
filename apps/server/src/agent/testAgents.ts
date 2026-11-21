/**
 * A loaded agent set for tests (goal port slice F): bit's built-in agents, and any extra
 * ones a test names, stored as a Refresh would store them — without a folder. What a
 * production target gets from `agentSets.ts` when it is created.
 */
import { BUILT_IN_AGENTS, type AgentFileSpec } from "@bit/prompts";
import { Effect } from "effect";

import { FleetStore } from "../persistence/fleet";
import type { ObservationStore } from "../persistence/store";
import { TargetStores, withTargetStore } from "../persistence/targetStores";

/** Stores the built-ins plus `extra` (an extra one of a built-in's name replaces it). */
export const seedTestAgents = (
  store: ObservationStore["Service"],
  targetId: string,
  extra: readonly AgentFileSpec[] = [],
  without: readonly string[] = [],
) =>
  store.saveAgentSet({
    targetId,
    folder: `/test/${targetId}/agent_definitions`,
    loadedAt: 1,
    agents: [
      ...BUILT_IN_AGENTS.filter(
        (agent) =>
          !without.includes(agent.name) &&
          !extra.some((each) => each.name === agent.name),
      ),
      ...extra,
    ].map((agent) => ({ ...agent, file: `${agent.name}.md` })),
    problems: [],
    error: undefined,
  });

/** A worker of the test set, with its persona as its description. */
export const testWorker = (name: string, persona: string): AgentFileSpec => ({
  name,
  role: "worker",
  description: persona,
  persona,
});

/** A challenger of the test set. */
export const testChallenger = (
  name: string,
  persona: string,
): AgentFileSpec => ({
  name,
  role: "challenger",
  description: persona,
  persona,
});

/** Seeds the built-in set through a store effect, for a test's setup chain. */
export const withTestAgents = <A, E, R>(
  store: ObservationStore["Service"],
  targetId: string,
  then: Effect.Effect<A, E, R>,
) => Effect.andThen(seedTestAgents(store, targetId), then);

/**
 * Every registered target's built-in agent set, for a fixture right after `migrateFleet`:
 * what `main.ts`'s startup gives every target in production. A target that already has a
 * set keeps it.
 */
export const seedEveryTargetsTestAgents = Effect.gen(function* () {
  const fleet = yield* FleetStore;
  const stores = yield* TargetStores;
  for (const target of yield* fleet.targets()) {
    yield* withTargetStore(stores, target.targetId, (store) =>
      Effect.flatMap(store.agentSet(target.targetId), (set) =>
        set === undefined
          ? seedTestAgents(store, target.targetId)
          : Effect.void,
      ),
    );
  }
});
