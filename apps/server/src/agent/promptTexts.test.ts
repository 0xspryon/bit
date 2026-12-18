/**
 * Which agent a session runs as (goal port slice F): by name from the target's loaded set,
 * refused by name when it is not there or is of another role — never replaced by a built-in.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer, ManagedRuntime } from "effect";

import { FleetStore, fleetRootsAt } from "../persistence/fleet";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import type { ObservationStore } from "../persistence/store";
import {
  agentDefinitionsFor,
  agentNamed,
  goalAgentOf,
  workerChoiceProblem,
} from "./promptTexts";
import { seedTestAgents, testWorker } from "./testAgents";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const withStore = async <A>(
  use: (store: ObservationStore["Service"]) => Effect.Effect<A, unknown>,
): Promise<A> => {
  const root = mkdtempSync(join(tmpdir(), "bit-prompt-texts-"));
  roots.push(root);
  const fleet = FleetStore.layer(fleetRootsAt(root));
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(fleet, TargetStores.layer.pipe(Layer.provide(fleet))),
  );
  try {
    return await runtime.runPromise(
      Effect.gen(function* () {
        const registry = yield* FleetStore;
        yield* registry.register({ targetId: "t", name: "t", scopeNote: "" });
        yield* registry.migrateFleet();
        return yield* withTargetStore(yield* TargetStores, "t", use);
      }).pipe(Effect.orDie),
    );
  } finally {
    await runtime.dispose();
  }
};

const failureOf = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.flip(effect), (error) => String((error as Error).message));

describe("an agent by name", () => {
  test("a loaded name of the role is its file's agent; a name not loaded, or of another role, is refused by name", async () => {
    const outcome = await withStore((store) =>
      Effect.gen(function* () {
        yield* seedTestAgents(store, "t", [
          testWorker("racer", "RACER persona"),
        ]);
        return {
          racer: (yield* agentNamed(store, "t", "racer", "worker")).persona,
          missing: yield* failureOf(agentNamed(store, "t", "ghost", "worker")),
          wrongRole: yield* failureOf(
            agentNamed(store, "t", "challenger", "worker"),
          ),
        };
      }),
    );
    expect(outcome.racer).toBe("RACER persona");
    expect(outcome.missing).toContain(
      "No agent 'ghost' is in this target's loaded agent definitions",
    );
    expect(outcome.wrongRole).toContain(
      "The agent 'challenger' is a challenger agent, not a worker",
    );
  });

  test("a target that never loaded its folder has no agents, so every session is refused by name", async () => {
    const outcome = await withStore((store) =>
      Effect.gen(function* () {
        return {
          worker: yield* failureOf(agentNamed(store, "t", "worker", "worker")),
          listed: yield* agentDefinitionsFor(store, "t"),
        };
      }),
    );
    expect(outcome.worker).toContain("No agent 'worker'");
    expect(outcome.listed).toEqual([]);
  });

  test("the goal agent is the one of its role, or the one named goal-agent among several; else refused", async () => {
    const one = await withStore((store) =>
      Effect.gen(function* () {
        yield* seedTestAgents(
          store,
          "t",
          [
            {
              name: "partner",
              role: "goal",
              description: "d",
              persona: "PARTNER",
            },
          ],
          ["goal-agent"],
        );
        return (yield* goalAgentOf(store, "t")).name;
      }),
    );
    expect(one).toBe("partner");
    const several = await withStore((store) =>
      Effect.gen(function* () {
        yield* seedTestAgents(store, "t", [
          { name: "partner", role: "goal", description: "d", persona: "P" },
        ]);
        return (yield* goalAgentOf(store, "t")).name;
      }),
    );
    expect(several).toBe("goal-agent");
    const ambiguous = await withStore((store) =>
      Effect.gen(function* () {
        yield* seedTestAgents(
          store,
          "t",
          [
            { name: "a", role: "goal", description: "d", persona: "A" },
            { name: "b", role: "goal", description: "d", persona: "B" },
          ],
          ["goal-agent"],
        );
        return yield* failureOf(goalAgentOf(store, "t"));
      }),
    );
    expect(ambiguous).toContain("2 goal agents ('a', 'b')");
    const none = await withStore((store) =>
      Effect.gen(function* () {
        yield* seedTestAgents(store, "t", [], ["goal-agent"]);
        return yield* failureOf(goalAgentOf(store, "t"));
      }),
    );
    expect(none).toContain("have no goal agent");
  });

  test("a worker choice is one of the loaded workers", () => {
    const definitions = [
      { id: "worker", role: "worker" as const, description: "" },
      { id: "challenger", role: "challenger" as const, description: "" },
    ];
    expect(workerChoiceProblem(definitions, "worker")).toBeUndefined();
    expect(workerChoiceProblem(definitions, "challenger")).toContain(
      "not a worker",
    );
    expect(workerChoiceProblem(definitions, "ghost")).toContain(
      "No agent 'ghost'",
    );
  });
});
