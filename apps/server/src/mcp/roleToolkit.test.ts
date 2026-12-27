/**
 * The role list in `@bit/prompts` is the single source of each role's MCP tools.
 *
 * Every endpoint's toolkit advertises exactly its role's names, in the list's order, and
 * every endpoint's handler layer handles exactly them: building a layer whose handlers are
 * not the list fails (`roleHandlers`), so a listed tool with no handler, or a handler that
 * is not listed, fails this suite.
 */
import { describe, expect, test } from "bun:test";

import { ENDPOINT_TOOLS, RETIRED_ROLE_TOOLS, ROLE_TOOLS } from "@bit/prompts";
import { Effect, Layer } from "effect";

import { IMPORTER_AGENT } from "../agent/registry";
import { ScopeImportProgress } from "../import/progress";
import { TargetStores } from "../persistence/targetStores";
import { ButlerToolkit, ButlerToolkitLayer } from "./butlerTools";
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
import { retiredToolAnswer } from "./server";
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
  { role: "butler", toolkit: ButlerToolkit, layer: ButlerToolkitLayer },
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
      "the worker endpoint's handlers are not its role's tool list: listed with no handler: read_task, move_observation, propose_constraint, list_assets, read_constraints, read_facts, read_intent, list_attempts, read_attempt, read_node_observations, read_ancestor_observations, read_observation, read_finding, submit_report, await_report_verdict, end_attempt",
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

describe("steering and stopping a worker are the butler's alone (surface tree ST3b-1)", () => {
  test("of the planner's roles only the butler lists steer_attempt and stop_attempt; the main agent keeps the drafts, the disposition and the notes", () => {
    for (const tool of ["steer_attempt", "stop_attempt"] as const) {
      expect((ROLE_TOOLS.butler as readonly string[]).includes(tool)).toBe(
        true,
      );
      for (const role of ["main", "challenger", "worker", "triager"] as const)
        expect([
          role,
          tool,
          (ROLE_TOOLS[role] as readonly string[]).includes(tool),
        ]).toEqual([role, tool, false]);
      expect(Object.keys(PlannerToolkit.tools)).not.toContain(tool);
    }
    for (const kept of [
      "close_draft",
      "read_drafts",
      "record_round_disposition",
      "resolve_planner_note",
      "ask_operator",
      "read_attempt",
    ])
      expect((ROLE_TOOLS.main as readonly string[]).includes(kept)).toBe(true);
    // The butler creates nothing, concludes nothing and asks the operator nothing (fix
    // round 1: `ask_operator` is the main agent's alone).
    for (const never of [
      "ask_operator",
      "create_exploration_intent",
      "create_finding_intent",
      "create_fact_check_intent",
      "close_draft",
      "record_round_disposition",
      "register_fact",
      "record_observation",
    ])
      expect((ROLE_TOOLS.butler as readonly string[]).includes(never)).toBe(
        false,
      );
  });

  test("the order waiting intents start in, and withdrawing one, are the main agent's alone (round intentorder)", () => {
    for (const tool of ["set_intent_order", "withdraw_intent"])
      expect(
        Object.entries(ROLE_TOOLS)
          .filter(([, tools]) => (tools as readonly string[]).includes(tool))
          .map(([role]) => role),
      ).toEqual(["main"]);
  });

  test("what agents may do with a reached service is set by the goal agent alone, on both harnesses (round contexts4)", () => {
    // The endpoint is the role's and the same for Claude Code and Pi, so the list is the grant.
    expect(
      Object.entries(ROLE_TOOLS)
        .filter(([, tools]) =>
          (tools as readonly string[]).includes("set_service_permission"),
        )
        .map(([role]) => role),
    ).toEqual(["goal"]);
    expect(
      endpoints
        .filter(({ toolkit }) => "set_service_permission" in toolkit.tools)
        .map(({ role }) => role),
    ).toEqual(["goal"]);
  });

  test("a fact and a constraint are saved on the operator's word by the goal agent alone, on both harnesses: no worker, planner stage or fallback has either tool (round savepause1)", () => {
    // One endpoint per role, the same for Claude Code and Pi: the list is the grant.
    for (const tool of ["save_fact", "save_constraint"]) {
      expect(
        Object.entries(ENDPOINT_TOOLS)
          .filter(([, tools]) => (tools as readonly string[]).includes(tool))
          .map(([role]) => role),
      ).toEqual(["goal"]);
      expect(
        endpoints
          .filter(({ toolkit }) => tool in toolkit.tools)
          .map(({ role }) => role),
      ).toEqual(["goal"]);
    }
  });

  test("each retired tool's sentence is for a tool its role no longer lists, and says whose duty it is now or what replaces it", () => {
    for (const [role, tools] of Object.entries(RETIRED_ROLE_TOOLS)) {
      for (const [tool, sentence] of Object.entries(tools ?? {})) {
        expect(
          (
            ROLE_TOOLS[role as keyof typeof ROLE_TOOLS] as readonly string[]
          ).includes(tool),
        ).toBe(false);
        expect(sentence).toContain(tool);
        if (tool === "register_fact") {
          // What replaces it (surface tree ST3b-2), in every role's sentence.
          if (role === "goal") {
            // Its own two, on the operator's word (round savepause1).
            expect(sentence).toContain("save_fact");
            expect(sentence).toContain("save_constraint");
            continue;
          }
          expect(sentence).toContain("record_observation");
          expect(sentence).toContain("propose_constraint");
        }
        // Whose duty it is now, not merely the word somewhere in the sentence.
        else expect(sentence).toContain("is the butler's duty");
      }
    }
    expect(Object.keys(RETIRED_ROLE_TOOLS.main ?? {}).sort()).toEqual([
      "register_fact",
      "steer_attempt",
      "stop_attempt",
    ]);
    // Every role that had register_fact answers a stale call of it; the two that never
    // had it (the importer, the triager) and the butler do not.
    expect(
      Object.entries(RETIRED_ROLE_TOOLS)
        .filter(([, tools]) => tools?.["register_fact"] !== undefined)
        .map(([role]) => role)
        .sort(),
    ).toEqual(["challenger", "goal", "main", "worker"]);
    for (const role of Object.keys(ROLE_TOOLS))
      expect([
        role,
        (
          ROLE_TOOLS[role as keyof typeof ROLE_TOOLS] as readonly string[]
        ).includes("register_fact"),
      ]).toEqual([role, false]);
  });

  test("the answer to a stale call: only a tools/call with an id naming a retired tool gets one", () => {
    const retired = RETIRED_ROLE_TOOLS.main ?? {};
    const call = (body: unknown) => retiredToolAnswer(retired, body);
    expect(
      call({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "stop_attempt", arguments: {} },
      }),
    ).toEqual({
      name: "stop_attempt",
      response: {
        jsonrpc: "2.0",
        id: 7,
        result: {
          content: [{ type: "text", text: retired["stop_attempt"] ?? "" }],
          isError: true,
        },
      },
    });
    // Everything else goes on to the protocol untouched.
    for (const body of [
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "read_attempt", arguments: {} },
      },
      // A notification has no id to answer.
      {
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "stop_attempt" },
      },
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: 7 } },
      { jsonrpc: "2.0", id: 1, method: "tools/call" },
      [{ jsonrpc: "2.0", id: 1, method: "tools/call" }],
      "stop_attempt",
      null,
    ])
      expect(call(body)).toBeUndefined();
    // A role with nothing retired answers nothing.
    expect(
      retiredToolAnswer(
        {},
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "stop_attempt" },
        },
      ),
    ).toBeUndefined();
  });
});
