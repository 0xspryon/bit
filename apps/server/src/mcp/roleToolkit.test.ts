/**
 * The role list in `@bit/prompts` is the single source of each role's MCP tools.
 *
 * Every endpoint's toolkit advertises exactly its role's names, in the list's order, and
 * every endpoint's handler layer handles exactly them: building a layer whose handlers are
 * not the list fails (`roleHandlers`), so a listed tool with no handler, or a handler that
 * is not listed, fails this suite.
 */
import { describe, expect, test } from "bun:test";

import { ROLE_TOOLS } from "@bit/prompts";
import { Effect, Layer } from "effect";

import { IMPORTER_AGENT } from "../agent/registry";
import { ScopeImportProgress } from "../import/progress";
import { TargetStores } from "../persistence/targetStores";
import {
  GoalBriefingCeiling,
  GoalPlanning,
  GoalToolkit,
  GoalToolkitLayer,
} from "./goalTools";
import { ImporterToolkit, ImporterToolkitLayer } from "./importerTools";
import {
  PlannerHarnesses,
  PlannerToolkit,
  PlannerToolkitLayer,
} from "./plannerTools";
import { handlerMismatch } from "./roleToolkit";
import { WorkerToolkit, WorkerToolkitLayer } from "./tools";

/** Services the layers only take hold of while being built; no handler runs here. */
const unused = Layer.mergeAll(
  Layer.succeed(TargetStores, {} as never),
  Layer.succeed(ScopeImportProgress, {} as never),
  Layer.succeed(PlannerHarnesses, {} as never),
  GoalPlanning.unavailable,
  GoalBriefingCeiling.default,
);

const endpoints = [
  { role: "worker", toolkit: WorkerToolkit, layer: WorkerToolkitLayer },
  { role: "main", toolkit: PlannerToolkit, layer: PlannerToolkitLayer },
  { role: "goal", toolkit: GoalToolkit, layer: GoalToolkitLayer },
  { role: "importer", toolkit: ImporterToolkit, layer: ImporterToolkitLayer },
] as const;

describe("each endpoint is its role's tool list", () => {
  for (const endpoint of endpoints) {
    test(`${endpoint.role}: advertised tools are the list, in its order`, () => {
      expect(Object.keys(endpoint.toolkit.tools)).toEqual([
        ...ROLE_TOOLS[endpoint.role],
      ]);
    });

    test(`${endpoint.role}: its handler layer builds, so its handlers are exactly the list`, async () => {
      const built = await Effect.runPromise(
        Effect.scoped(
          Layer.build(
            (endpoint.layer as Layer.Layer<unknown, never, never>).pipe(
              Layer.provide(unused as Layer.Layer<never>),
            ),
          ),
        ).pipe(Effect.as("built")),
      );
      expect(built).toBe("built");
    });
  }

  test("the importer's grant is the importer list, read from the same place", () => {
    expect(IMPORTER_AGENT.authority.tools).toEqual(ROLE_TOOLS.importer);
    expect(IMPORTER_AGENT.authority.role).toBe("importer");
  });
});

describe("a handler set that is not the list is refused", () => {
  test("a listed tool with no handler", () => {
    expect(
      handlerMismatch("worker", ["record_observation", "record_asset"]),
    ).toBe(
      "the worker endpoint's handlers are not its role's tool list: listed with no handler: read_task, register_fact, list_assets, read_intent, list_attempts, read_attempt, read_node_observations, read_ancestor_observations, read_observation, end_attempt",
    );
  });

  test("a handler the list does not name", () => {
    expect(
      handlerMismatch("importer", [
        "add_scope_entry",
        "record_imported_asset",
        "read_scope",
        "create_exploration_intent",
      ]),
    ).toBe(
      "the importer endpoint's handlers are not its role's tool list: handled but not listed: create_exploration_intent",
    );
  });

  test("exactly the list is accepted, in any order", () => {
    expect(
      handlerMismatch("main", [...ROLE_TOOLS.main].reverse()),
    ).toBeUndefined();
  });
});
