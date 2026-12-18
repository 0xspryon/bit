/**
 * Goal settings and goal defaults against a real SQLite file (Goals slice 1).
 *
 * Every statement in `goalSettingsStore.ts` runs here at least once, because nothing checks
 * an SQL identifier or placeholder at compile time. The claims:
 *
 * - a new goal **copies** the target's defaults (or the built-in record) and stamps where they
 *   came from; editing the defaults later never changes it;
 * - `version` guards both records: a save over a version that is no longer current is
 *   refused naming both numbers, and nothing is written;
 * - a defaults save is one `goal.defaults.saved` event on the target's log;
 * - needs-attention is derived from the intents' statuses in one place;
 * - a pin persists.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BUTLER_DEFINITION_ID,
  CHALLENGER_DEFINITION_ID,
  GoalSettings,
  builtInGoalSettings,
  butlerPillFor,
  defaultPillInstance,
  goalSettingsCheck,
  goalSettingsProblems,
  normalizedGoalSettings,
  normalizedPill,
  quoted,
  sectionLabel,
  type GoalSettings as GoalSettingsType,
  type SettingsCatalogue,
} from "@bit/contracts";

import { BUILT_IN_GOAL_AGENT_DEFINITIONS } from "../agent/registry";
import { Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { roundChainOf } from "./chainStore";
import { SettingsConflict } from "./goalSettingsStore";
import { sqliteLayer } from "./sql";
import { ObservationStore, goalAttention } from "./store";

type Store = ObservationStore["Service"];

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-goal-settings-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const withStore = <A, E>(
  path: string,
  use: (store: Store) => Effect.Effect<A, E, SqlClient.SqlClient>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(ObservationStore, use).pipe(
        Effect.provide(
          ObservationStore.layerWithClient.pipe(
            Layer.provideMerge(sqliteLayer(path)),
          ),
        ),
      ),
    ),
  );

const TARGET = "shop";
const HOST = { callerScope: "host/shop", targetId: TARGET };

const open = (
  store: Store,
  goalId: string,
  settingsFrom?: "defaults" | "built_in",
) =>
  store.openGoal(HOST, {
    operationId: `op-${goalId}`,
    goalId,
    title: "Check that a coupon can be applied only once per order",
    ...(settingsFrom === undefined ? {} : { settingsFrom }),
  });

/** {@link open}, then the operator's Start: a goal is created paused (bug-forge 5). */
const openStarted = (store: Store, goalId: string) =>
  Effect.gen(function* () {
    yield* open(store, goalId);
    yield* store.setGoalPaused(HOST, goalId, false);
  });

/** The built-in record with one challenger before the main agent, on a named model. */
const withChallenger = (brief: string): GoalSettingsType => {
  const base = builtInGoalSettings();
  return {
    ...base,
    plannerChain: [
      {
        definitionId: CHALLENGER_DEFINITION_ID,
        brief,
        pill: {
          harness: "pi",
          model: "openai/gpt-5.6-sol",
          thinking: "high",
        },
      },
      ...base.plannerChain,
    ],
    intentsPerRound: 3,
  };
};

const failureOf = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.flip(effect) as Effect.Effect<E, A>;

describe("a new goal's settings", () => {
  test("with no defaults saved, it copies the built-in record and is stamped built_in", async () => {
    const read = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* open(store, "g1");
        return yield* store.goalSettings("g1");
      }),
    );
    expect(read.settings).toEqual(builtInGoalSettings());
    expect(read.origin).toBe("built_in");
    expect(read.version).toBe(1);
    expect(read.changedSince).toEqual([]);
  });

  test("it copies the target's defaults, stamped with their version, and a later defaults save leaves it alone", async () => {
    const outcome = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        const saved = yield* store.saveGoalDefaults(
          TARGET,
          withChallenger("Look for a second way to reach the discount."),
          0,
        );
        yield* open(store, "g1");
        const copied = yield* store.goalSettings("g1");
        // Edited after the goal was made: copy, never link.
        yield* store.saveGoalDefaults(
          TARGET,
          withChallenger("Something else entirely."),
          saved.version,
        );
        const after = yield* store.goalSettings("g1");
        return { saved, copied, after };
      }),
    );
    expect(outcome.saved.version).toBe(1);
    expect(outcome.copied.settings.plannerChain[0]?.brief).toBe(
      "Look for a second way to reach the discount.",
    );
    expect(outcome.copied.origin).toMatchObject({ defaultsVersion: 1 });
    expect(outcome.after.settings).toEqual(outcome.copied.settings);
  });

  test("Start from built-in defaults ignores the target's defaults", async () => {
    const read = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* store.saveGoalDefaults(TARGET, withChallenger("x"), 0);
        yield* open(store, "g1", "built_in");
        return yield* store.goalSettings("g1");
      }),
    );
    expect(read.settings).toEqual(builtInGoalSettings());
    expect(read.origin).toBe("built_in");
  });
});

describe("the version guard", () => {
  test("a defaults save over a stale version is refused with both numbers, and writes nothing", async () => {
    const outcome = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* store.saveGoalDefaults(TARGET, withChallenger("first tab"), 0);
        // A second tab that loaded v0 and saves after the first tab did.
        const refused = yield* failureOf(
          store.saveGoalDefaults(TARGET, withChallenger("second tab"), 0),
        );
        const current = yield* store.goalDefaults(TARGET);
        return { refused, current };
      }),
    );
    expect(outcome.refused).toBeInstanceOf(SettingsConflict);
    expect(outcome.refused).toMatchObject({
      reason: "stale",
      record: "defaults",
      expected: 0,
      current: 1,
    });
    expect(outcome.current?.version).toBe(1);
    expect(outcome.current?.settings.plannerChain[0]?.brief).toBe("first tab");
  });

  test("the strip names the report reviewer apart from the triager (findings loop F6b-2, A15 S2)", async () => {
    const outcome = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* open(store, "g1");
        const base = builtInGoalSettings();
        const reviewer = yield* store.saveGoalSettings(
          "g1",
          {
            ...base,
            reportReviewer: {
              ...base.reportReviewer,
              definitionId: "strict-reviewer",
            },
          },
          1,
        );
        const both = yield* store.saveGoalSettings(
          "g1",
          {
            ...base,
            triager: { ...base.triager, definitionId: "strict-triager" },
            reportReviewer: {
              ...base.reportReviewer,
              definitionId: "strict-reviewer",
            },
          },
          2,
        );
        return { reviewer, both };
      }),
    );
    expect(outcome.reviewer.changedSince).toEqual(["report_review"]);
    expect(outcome.both.changedSince).toEqual(["triage", "report_review"]);
    expect(outcome.both.changedSince.map(sectionLabel)).toEqual([
      "triager",
      "report reviewer",
    ]);
  });

  test("a goal's save bumps its version, reports what changed, and a stale one is refused", async () => {
    const outcome = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* open(store, "g1");
        const saved = yield* store.saveGoalSettings(
          "g1",
          withChallenger("Try the coupon on a split order."),
          1,
        );
        const refused = yield* failureOf(
          store.saveGoalSettings("g1", builtInGoalSettings(), 1),
        );
        return { saved, refused };
      }),
    );
    expect(outcome.saved.version).toBe(2);
    expect(outcome.saved.changedSince).toEqual(["planner_chain", "planner"]);
    expect(outcome.refused).toMatchObject({
      reason: "stale",
      record: "g1",
      expected: 1,
      current: 2,
    });
  });

  test("an ended goal keeps the settings it ended with", async () => {
    const refused = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* open(store, "g1");
        yield* store.endGoal(HOST, {
          operationId: "op-end",
          goalId: "g1",
          status: "ended",
          endedBy: "operator",
          reason: "",
        });
        return yield* failureOf(
          store.saveGoalSettings("g1", withChallenger("late"), 1),
        );
      }),
    );
    expect(refused).toMatchObject({ reason: "goal_ended", record: "g1" });
  });

  test("a goal that is not there is refused as missing", async () => {
    const refused = await withStore(newDatabasePath(), (store) =>
      failureOf(store.goalSettings("nope")),
    );
    expect(refused).toMatchObject({
      _tag: "SettingsGoalMissing",
      goalId: "nope",
    });
  });
});

describe("reset and save as defaults", () => {
  test("reset copies the target's current defaults and clears what changed", async () => {
    const read = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* open(store, "g1");
        yield* store.saveGoalSettings("g1", withChallenger("mine"), 1);
        yield* store.saveGoalDefaults(TARGET, withChallenger("the team's"), 0);
        return yield* store.resetGoalSettings(TARGET, "g1", 2);
      }),
    );
    expect(read.version).toBe(3);
    expect(read.settings.plannerChain[0]?.brief).toBe("the team's");
    expect(read.origin).toMatchObject({ defaultsVersion: 1 });
    expect(read.changedSince).toEqual([]);
  });

  test("save as defaults writes the goal's settings as the next defaults version and re-stamps the goal", async () => {
    const outcome = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* open(store, "g1");
        yield* store.saveGoalSettings("g1", withChallenger("worth sharing"), 1);
        const both = yield* store.saveGoalSettingsAsDefaults(
          TARGET,
          "g1",
          2,
          0,
        );
        // A second goal created now copies what the first one saved.
        yield* open(store, "g2");
        const second = yield* store.goalSettings("g2");
        const stale = yield* failureOf(
          store.saveGoalSettingsAsDefaults(TARGET, "g1", both.goal.version, 0),
        );
        return { both, second, stale };
      }),
    );
    expect(outcome.both.defaults.version).toBe(1);
    expect(outcome.both.goal.origin).toMatchObject({ defaultsVersion: 1 });
    expect(outcome.both.goal.changedSince).toEqual([]);
    expect(outcome.second.settings.plannerChain[0]?.brief).toBe(
      "worth sharing",
    );
    expect(outcome.stale).toMatchObject({
      reason: "stale",
      record: "defaults",
    });
  });
});

describe("the target's event log", () => {
  test("each defaults save is one goal.defaults.saved event, and a goal's own save is none", async () => {
    const events = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* open(store, "g1");
        yield* store.saveGoalDefaults(TARGET, withChallenger("a"), 0);
        yield* store.saveGoalDefaults(TARGET, withChallenger("b"), 1);
        yield* store.saveGoalSettings("g1", withChallenger("c"), 1);
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{
          kind: string;
          subject_id: string;
          payload: string;
        }>`SELECT kind, subject_id, payload FROM events ORDER BY sequence`;
      }),
    );
    const saves = events.filter(
      (event) => event.kind === "goal.defaults.saved",
    );
    expect(saves.map((event) => event.subject_id)).toEqual([TARGET, TARGET]);
    expect(saves.map((event) => JSON.parse(event.payload).version)).toEqual([
      1, 2,
    ]);
    expect(events.map((event) => event.kind)).toEqual([
      "goal.added",
      "goal.defaults.saved",
      "goal.defaults.saved",
    ]);
  });
});

describe("the list's facts", () => {
  test("needs attention is more than half of the open intents proposed, and only on a running goal", () => {
    const counts = (proposed: number, open: number, claimed: number) => ({
      proposed,
      open,
      claimed,
      completedPositive: 4,
      completedInconclusive: 0,
      completedNegative: 0,
      closedByPlanner: 0,
      rejected: 4,
    });
    const needed = (
      status: Parameters<typeof goalAttention>[0],
      c: ReturnType<typeof counts>,
    ) => goalAttention(status, c).needed;
    expect(needed("running", counts(0, 0, 0))).toBe(false);
    expect(needed("running", counts(1, 1, 0))).toBe(false);
    expect(needed("running", counts(2, 1, 0))).toBe(true);
    expect(goalAttention("running", counts(2, 1, 0)).reasons).toEqual([
      "approvals",
    ]);
    expect(needed("running", counts(2, 1, 1))).toBe(false);
    expect(needed("paused", counts(3, 0, 0))).toBe(false);
    expect(needed("completed_met", counts(3, 0, 0))).toBe(false);
    expect(needed("ended", counts(3, 0, 0))).toBe(false);
  });

  test("the one derivation's three reasons (bug-forge B, decision 5): approvals, an open planner question, a pending critical action — each alone, all at once, and none off an ended goal", () => {
    const quiet = {
      proposed: 0,
      open: 1,
      claimed: 0,
      completedPositive: 0,
      completedInconclusive: 0,
      completedNegative: 0,
      closedByPlanner: 0,
      rejected: 0,
    };
    expect(goalAttention("running", quiet)).toEqual({
      needed: false,
      reasons: [],
    });
    expect(goalAttention("running", quiet, 1, 0)).toEqual({
      needed: true,
      reasons: ["planner_questions"],
    });
    expect(goalAttention("running", quiet, 0, 2)).toEqual({
      needed: true,
      reasons: ["critical_actions"],
    });
    expect(
      goalAttention("running", { ...quiet, proposed: 3 }, 1, 1).reasons,
    ).toEqual(["approvals", "planner_questions", "critical_actions"]);
    for (const status of ["ended", "completed_met"] as const)
      expect(goalAttention(status, { ...quiet, proposed: 3 }, 1, 1)).toEqual({
        needed: false,
        reasons: [],
      });
  });

  test("a side-quest waiting raises side_quests whatever its share, on a running or a paused goal, and is not counted as an approval (F8b fix 1, RV-M2)", () => {
    const counts = {
      proposed: 1,
      open: 3,
      claimed: 1,
      completedPositive: 0,
      completedInconclusive: 0,
      completedNegative: 0,
      closedByPlanner: 0,
      rejected: 0,
    };
    for (const status of ["running", "paused"] as const)
      expect(goalAttention(status, counts, 0, 0, 0, 1)).toEqual({
        needed: true,
        reasons: ["side_quests"],
      });
    // Two side-quests and one approval-held intent beside one open: the side-quests are
    // not the goal's own work, so one held of two open is not more than half.
    expect(
      goalAttention(
        "running",
        { ...counts, proposed: 3, open: 1, claimed: 0 },
        0,
        0,
        0,
        2,
      ).reasons,
    ).toEqual(["side_quests"]);
  });

  test("an ended goal's side-quest still waiting raises side_quests, and only that (F8b fix 2, RV2-M1)", () => {
    const counts = {
      proposed: 2,
      open: 1,
      claimed: 0,
      completedPositive: 0,
      completedInconclusive: 0,
      completedNegative: 0,
      closedByPlanner: 0,
      rejected: 0,
    };
    for (const status of [
      "ended",
      "completed_met",
      "completed_not_met",
    ] as const) {
      // Approvals, a planner question, a critical action, a pending triage: none asks there.
      expect(goalAttention(status, counts, 1, 1, 1, 1)).toEqual({
        needed: true,
        reasons: ["side_quests"],
      });
      expect(goalAttention(status, counts, 1, 1, 1, 0)).toEqual({
        needed: false,
        reasons: [],
      });
    }
  });

  test("a paused goal needs attention for an open planner question or a pending critical action, never for approvals (bug-forge B fix 1, settled)", () => {
    const waiting = {
      proposed: 3,
      open: 1,
      claimed: 0,
      completedPositive: 0,
      completedInconclusive: 0,
      completedNegative: 0,
      closedByPlanner: 0,
      rejected: 0,
    };
    expect(goalAttention("paused", waiting)).toEqual({
      needed: false,
      reasons: [],
    });
    expect(goalAttention("paused", waiting, 1, 0)).toEqual({
      needed: true,
      reasons: ["planner_questions"],
    });
    expect(goalAttention("paused", waiting, 0, 1)).toEqual({
      needed: true,
      reasons: ["critical_actions"],
    });
    expect(goalAttention("paused", waiting, 2, 1).reasons).toEqual([
      "planner_questions",
      "critical_actions",
    ]);
  });

  test("a goal row carries its intents by status, its attention, its pin and when it last moved", async () => {
    const outcome = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* openStarted(store, "g1");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at, status)
          VALUES ('i1', 'g1', ${TARGET}, 'Does a second checkout reuse the coupon?', 9000000000000, 'proposed'),
                 ('i2', 'g1', ${TARGET}, 'Is the order total rounded per line?', 1, 'proposed'),
                 ('i3', 'g1', ${TARGET}, 'Does a refund restore the coupon?', 1, 'open')`;
        const before = yield* store.loadGoal("g1");
        const pinned = yield* store.setGoalPinned("g1", true);
        const missing = yield* store.setGoalPinned("nope", true);
        const after = yield* store.loadGoal("g1");
        return { before, pinned, missing, after };
      }),
    );
    expect(outcome.before?.intentStatus).toEqual({
      proposed: 2,
      open: 1,
      claimed: 0,
      completedPositive: 0,
      completedInconclusive: 0,
      completedNegative: 0,
      closedByPlanner: 0,
      rejected: 0,
    });
    expect(outcome.before?.attention.needed).toBe(true);
    expect(outcome.before?.pinned).toBe(false);
    expect(outcome.before?.updatedAt).toBe(9000000000000);
    expect(outcome.pinned).toBe(true);
    expect(outcome.missing).toBe(false);
    expect(outcome.after?.pinned).toBe(true);
  });
});

describe("the one validator", () => {
  const problemsOf = (settings: unknown, catalogue?: SettingsCatalogue) =>
    goalSettingsProblems(settings as GoalSettingsType, catalogue);
  const pathsOf = (settings: unknown, catalogue?: SettingsCatalogue) =>
    problemsOf(settings, catalogue).map((problem) => problem.path);
  /**
   * The loaded set roles are judged against — the built-ins and a custom challenger whose
   * name has no role in it — on one harness the null pills resolve to.
   */
  const roles: SettingsCatalogue = {
    definitions: [
      ...BUILT_IN_GOAL_AGENT_DEFINITIONS,
      ...BUILT_IN_GOAL_AGENT_DEFINITIONS.filter(
        (definition) => definition.role === "challenger",
      ).map((definition) => ({ ...definition, id: "boundary" })),
    ],
    instances: [
      {
        instanceId: "pi",
        isDefault: true,
        defaultModel: "openai/gpt-5.6-sol",
        models: [{ id: "openai/gpt-5.6-sol" }],
      },
    ],
  };

  test("the built-in record is valid, and a chain without its main agent last is not", () => {
    expect(problemsOf(builtInGoalSettings())).toEqual([]);
    const base = builtInGoalSettings();
    const reversed = {
      ...base,
      plannerChain: [
        ...base.plannerChain,
        {
          definitionId: CHALLENGER_DEFINITION_ID,
          brief: "after the main agent",
          pill: { harness: null, model: null, thinking: null },
        },
      ],
    };
    expect(pathsOf(reversed, roles)).toContain("plannerChain");
    // With no loaded set (the form before its lists load), no role is judged (fix 1).
    expect(pathsOf(reversed)).not.toContain("plannerChain");
    expect(pathsOf({ ...base, plannerChain: [] })).toEqual(["plannerChain"]);
    expect(pathsOf({ ...base, intentsPerRound: 0 })).toEqual([
      "intentsPerRound",
    ]);
    expect(pathsOf({ ...base, maxConcurrent: 2.5 })).toEqual(["maxConcurrent"]);
    expect(pathsOf({ ...base, endAsNotMetAfter: 0 })).toEqual([
      "endAsNotMetAfter",
    ]);
    expect(pathsOf({ ...base, endAsNotMetAfter: 1 })).toEqual([]);
    // The shape alone decodes: the rules are the save routes', not the schema's.
    expect(
      Schema.decodeUnknownResult(GoalSettings)({ ...base, plannerChain: [] })
        ._tag,
    ).toBe("Success");
  });

  test("the two compaction settings (findings loop PC): on and five built in, a whole number from 1 to 50, and a record stored before them decodes with the built-in pair", () => {
    const base = builtInGoalSettings();
    expect(base.compaction).toEqual({ resendState: true, handOffAfter: 5 });
    const withHandOff = (handOffAfter: number) => ({
      ...base,
      compaction: { ...base.compaction, handOffAfter },
    });
    expect(problemsOf(withHandOff(0))).toEqual([
      {
        path: "compaction.handOffAfter",
        message:
          "Hand off after is a whole number of compactions from 1 to 50.",
      },
    ]);
    expect(pathsOf(withHandOff(51))).toEqual(["compaction.handOffAfter"]);
    expect(pathsOf(withHandOff(2.5))).toEqual(["compaction.handOffAfter"]);
    expect(pathsOf(withHandOff(Number.NaN))).toEqual([
      "compaction.handOffAfter",
    ]);
    expect(pathsOf(withHandOff(1))).toEqual([]);
    expect(pathsOf(withHandOff(50))).toEqual([]);
    // Off is a setting like any other.
    expect(
      pathsOf({
        ...base,
        compaction: { resendState: false, handOffAfter: 5 },
      }),
    ).toEqual([]);
    const older = Object.fromEntries(
      Object.entries(
        Schema.encodeSync(GoalSettings)(base) as Record<string, unknown>,
      ).filter(([key]) => key !== "compaction"),
    );
    expect("compaction" in older).toBe(false);
    expect(Schema.decodeUnknownSync(GoalSettings)(older).compaction).toEqual({
      resendState: true,
      handOffAfter: 5,
    });
  });

  test("a challenger's brief is one line and not empty, and its definition is a challenger's", () => {
    const chain = (brief: string, definitionId = CHALLENGER_DEFINITION_ID) => {
      const base = builtInGoalSettings();
      return {
        ...base,
        plannerChain: [
          {
            definitionId,
            brief,
            pill: { harness: null, model: null, thinking: null },
          },
          ...base.plannerChain,
        ],
      };
    };
    expect(pathsOf(chain("One line."))).toEqual([]);
    expect(pathsOf(chain("Two\nlines."))).toEqual(["plannerChain.0.brief"]);
    expect(pathsOf(chain("   "))).toEqual(["plannerChain.0.brief"]);
    expect(problemsOf(chain(""))[0]?.message).toBe(
      "Challenger 1 needs a one-line brief.",
    );
    // A role is the loaded set's to say, never the name's (goal port slice F, fix 1).
    expect(pathsOf(chain("x", "boundary"), roles)).toEqual([]);
    expect(pathsOf(chain("x", "worker"), roles)).toEqual([
      "plannerChain.0.definitionId",
    ]);
    const base = builtInGoalSettings();
    expect(
      pathsOf(
        {
          ...base,
          defaultWorker: { ...base.defaultWorker, definitionId: "challenger" },
        },
        roles,
      ),
    ).toEqual(["defaultWorker.definitionId"]);
    // With no loaded set, a custom name such as `skeptic` is not flagged meanwhile.
    expect(pathsOf(chain("x", "skeptic"))).toEqual([]);
    expect(pathsOf(chain("x", "worker"))).toEqual([]);
  });

  test("against the catalogue: unknown definitions, harnesses, models and thinking levels are each named", () => {
    const catalogue: SettingsCatalogue = {
      definitions: BUILT_IN_GOAL_AGENT_DEFINITIONS,
      instances: [
        {
          instanceId: "pi",
          isDefault: true,
          defaultModel: "openai/gpt-5.6-sol",
          models: [
            {
              id: "openai/gpt-5.6-sol",
              optionDescriptors: [
                { options: [{ id: "default" }, { id: "high" }] },
              ],
            },
            { id: "plain/model" },
          ],
        },
      ],
    };
    const base = builtInGoalSettings();
    const pill = (
      harness: string | null,
      model: string | null,
      thinking: string | null,
    ) => ({ harness, model, thinking });
    expect(problemsOf(base, catalogue)).toEqual([]);
    const bad = {
      ...base,
      goalAgent: pill(null, "openai/gpt-5.6-sol", "high"),
      plannerChain: [
        {
          definitionId: "challenger-doesnotexist",
          brief: "Look elsewhere.",
          pill: pill("pi", "plain/model", "ultra-mega"),
        },
        {
          definitionId: "main-agent",
          brief: "",
          pill: pill("nope", "nomodel", null),
        },
      ],
      defaultWorker: {
        definitionId: "worker-ghost",
        pill: pill("pi", "openai/gpt-5.6-sol", "max"),
      },
    };
    const found = problemsOf(bad, catalogue);
    expect(found.map((problem) => problem.path)).toEqual([
      "plannerChain.0.definitionId",
      "plannerChain.0.pill",
      "plannerChain.1.pill",
      "defaultWorker.definitionId",
      "defaultWorker.pill",
    ]);
    const message = (path: string) =>
      found.find((problem) => problem.path === path)?.message ?? "";
    expect(message("plannerChain.0.definitionId")).toContain(
      "'challenger-doesnotexist'",
    );
    expect(message("plannerChain.0.pill")).toContain(
      "offers no thinking levels",
    );
    expect(message("plannerChain.1.pill")).toContain(
      "harness 'nope', which this server does not configure",
    );
    expect(message("defaultWorker.definitionId")).toContain("'worker-ghost'");
    expect(message("defaultWorker.pill")).toContain(
      "does not offer (it offers default, high)",
    );
    // A model the harness does not list is named too.
    expect(
      problemsOf(
        { ...base, goalAgent: pill("pi", "nomodel", null) },
        catalogue,
      ).map((problem) => problem.path),
    ).toEqual(["goalAgent"]);
  });
});

describe("the butler's row (surface tree ST3b-1)", () => {
  const catalogue: SettingsCatalogue = {
    definitions: [
      ...BUILT_IN_GOAL_AGENT_DEFINITIONS,
      ...BUILT_IN_GOAL_AGENT_DEFINITIONS.filter(
        (definition) => definition.role === "butler",
      ).map((definition) => ({ ...definition, id: "night-butler" })),
    ],
    instances: [
      {
        instanceId: "pi",
        isDefault: true,
        defaultModel: "openai/gpt-5.6-sol",
        models: [
          {
            id: "openai/gpt-5.6-sol",
            optionDescriptors: [
              { options: [{ id: "default" }, { id: "high" }] },
            ],
          },
          { id: "plain/model" },
        ],
      },
    ],
  };
  const pill = (
    harness: string | null,
    model: string | null,
    thinking: string | null,
  ) => ({ harness, model, thinking });
  const pathsOf = (settings: unknown) =>
    goalSettingsProblems(settings as GoalSettingsType, catalogue).map(
      (problem) => problem.path,
    );

  test("bit's own butler is among the definitions a settings record may name, and the built-in record names it on no pill of its own", () => {
    expect(
      BUILT_IN_GOAL_AGENT_DEFINITIONS.filter(
        (definition) => definition.role === "butler",
      ).map((definition) => definition.id),
    ).toEqual([BUTLER_DEFINITION_ID]);
    expect(builtInGoalSettings().butler).toEqual({
      definitionId: BUTLER_DEFINITION_ID,
      pill: pill(null, null, null),
    });
    expect(pathsOf(builtInGoalSettings())).toEqual([]);
  });

  test("it runs on the main agent's pill unless it names a harness or a model of its own; a thinking level alone is kept on the main agent's model", () => {
    const base = builtInGoalSettings();
    const main = {
      ...base.plannerChain[0],
      pill: pill("pi", "plain/model", null),
    };
    const settings = (butler: ReturnType<typeof pill>) => ({
      plannerChain: [main] as GoalSettingsType["plannerChain"],
      butler: { definitionId: BUTLER_DEFINITION_ID, pill: butler },
    });
    expect(butlerPillFor(settings(pill(null, null, null)))).toEqual(
      pill("pi", "plain/model", null),
    );
    expect(butlerPillFor(settings(pill(null, null, "high")))).toEqual(
      pill("pi", "plain/model", "high"),
    );
    expect(
      butlerPillFor(settings(pill("pi", "openai/gpt-5.6-sol", null))),
    ).toEqual(pill("pi", "openai/gpt-5.6-sol", null));
    expect(butlerPillFor(settings(pill(null, "plain/model", "x")))).toEqual(
      pill(null, "plain/model", "x"),
    );
    // What a round snapshots is the resolved pill: a later change to the main agent's
    // pill does not move a round already open.
    expect(
      roundChainOf({ ...base, ...settings(pill(null, null, null)) }).butler,
    ).toEqual({
      definitionId: BUTLER_DEFINITION_ID,
      pill: pill("pi", "plain/model", null),
    });
  });

  test("its definition must be a loaded butler, and its pill is checked as it will run", () => {
    const base = builtInGoalSettings();
    const withButler = (
      definitionId: string,
      own: ReturnType<typeof pill>,
    ) => ({
      ...base,
      butler: { definitionId, pill: own },
    });
    expect(pathsOf(withButler("night-butler", pill(null, null, null)))).toEqual(
      [],
    );
    expect(pathsOf(withButler("ghost", pill(null, null, null)))).toEqual([
      "butler.definitionId",
    ]);
    // Another role's definition is not a butler.
    const wrongRole = goalSettingsProblems(
      withButler("worker", pill(null, null, null)) as GoalSettingsType,
      catalogue,
    );
    expect(wrongRole.map((problem) => problem.path)).toEqual([
      "butler.definitionId",
    ]);
    expect(wrongRole[0]?.message).toContain("a worker agent, not a butler");
    expect(
      pathsOf(withButler(BUTLER_DEFINITION_ID, pill("nope", "m", null))),
    ).toEqual(["butler.pill"]);
    expect(
      pathsOf(
        withButler(BUTLER_DEFINITION_ID, pill("pi", "plain/model", "high")),
      ),
    ).toEqual(["butler.pill"]);
    // A level alone is judged on the model it will run on — the main agent's.
    expect(
      pathsOf(withButler(BUTLER_DEFINITION_ID, pill(null, null, "high"))),
    ).toEqual([]);
    expect(
      pathsOf(withButler(BUTLER_DEFINITION_ID, pill(null, null, "ultra"))),
    ).toEqual(["butler.pill"]);
  });

  test("a record stored before the butler existed decodes with the built-in one, and saving it keeps the rest", () => {
    const { butler: dropped, ...older } = builtInGoalSettings();
    expect(dropped.definitionId).toBe(BUTLER_DEFINITION_ID);
    const decoded = Schema.decodeUnknownSync(GoalSettings)(older);
    expect(decoded.butler).toEqual({
      definitionId: BUTLER_DEFINITION_ID,
      pill: pill(null, null, null),
    });
    expect(decoded.plannerChain).toEqual(older.plannerChain);
  });
});

describe("a record stored with the retired Workers' observations setting (Follow-ups E)", () => {
  test("a goal's settings, its baseline and the target's defaults that still carry workerObservations load as before, without it, and nothing reads as changed", async () => {
    const read = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* open(store, "g1");
        yield* store.saveGoalDefaults(TARGET, builtInGoalSettings(), 0);
        const sql = yield* SqlClient.SqlClient;
        // What a goal saved while the setting existed holds: the key, pulled or pushed.
        const carrying = (value: string) =>
          JSON.stringify({
            ...builtInGoalSettings(),
            workerObservations: value,
          });
        yield* sql`UPDATE goals SET settings = ${carrying("pulled")},
                     settings_baseline = ${carrying("pushed")} WHERE id = 'g1'`;
        yield* sql`UPDATE goal_defaults SET settings = ${carrying("pulled")}
                     WHERE target_id = ${TARGET}`;
        return {
          goal: yield* store.goalSettings("g1"),
          defaults: yield* store.goalDefaults(TARGET),
        };
      }),
    );
    expect(read.goal.settings).toEqual(builtInGoalSettings());
    expect("workerObservations" in read.goal.settings).toBe(false);
    expect(read.goal.changedSince).toEqual([]);
    expect(read.defaults?.settings).toEqual(builtInGoalSettings());
  });
});

describe("the check while a harness is down", () => {
  const ready = {
    instanceId: "claude-code",
    displayName: "Claude Code",
    isDefault: true,
    ready: true,
    catalogueKnown: true,
    defaultModel: "claude-sonnet-5",
    models: [{ id: "claude-sonnet-5" }],
  };
  const down = {
    instanceId: "pi",
    displayName: "Pi",
    isDefault: false,
    ready: false,
    catalogueKnown: false,
    // A placeholder listing: the default model only, no thinking levels.
    defaultModel: "openai/gpt-5.6-sol",
    models: [{ id: "openai/gpt-5.6-sol" }],
  };
  const catalogue: SettingsCatalogue = {
    definitions: BUILT_IN_GOAL_AGENT_DEFINITIONS,
    instances: [ready, down],
  };
  const withChallengerPill = (pill: object): GoalSettingsType => {
    const base = builtInGoalSettings();
    return {
      ...base,
      plannerChain: [
        {
          definitionId: CHALLENGER_DEFINITION_ID,
          brief: "Race two checkouts.",
          pill: pill as GoalSettingsType["goalAgent"],
        },
        ...base.plannerChain,
      ],
    };
  };

  test("a pill on a configured harness that is down is kept, with a warning and no problem", () => {
    const found = goalSettingsCheck(
      {
        ...withChallengerPill({
          harness: "pi",
          model: "anthropic/claude-opus-5",
          thinking: "high",
        }),
        planAutomatically: true,
      },
      catalogue,
    );
    expect(found.problems).toEqual([]);
    expect(found.warnings).toEqual([
      {
        path: "plannerChain.0.pill",
        message:
          "Pi is not available right now; this choice is kept and checked again when it is.",
      },
    ]);
  });

  test("a ready harness whose list could not be asked keeps any choice, with a warning that it could not be checked (fup, item 1)", () => {
    const unasked: SettingsCatalogue = {
      definitions: BUILT_IN_GOAL_AGENT_DEFINITIONS,
      instances: [{ ...ready, catalogueKnown: false }, down],
    };
    const found = goalSettingsCheck(
      withChallengerPill({
        harness: "claude-code",
        model: "claude-opus-5",
        thinking: "xhigh",
      }),
      unasked,
    );
    expect(found.problems).toEqual([]);
    expect(found.warnings).toEqual([
      {
        path: "plannerChain.0.pill",
        message:
          "Claude Code could not be asked which models it offers, so this choice could not be checked; it is kept, and runs as stored.",
      },
    ]);
  });

  test("a model is found in the harness's list by its id or a dated spelling of it, and a level it does not take is refused at save (fup, item 1)", () => {
    const dated: SettingsCatalogue = {
      definitions: BUILT_IN_GOAL_AGENT_DEFINITIONS,
      instances: [
        {
          ...ready,
          models: [
            { id: "claude-sonnet-5" },
            { id: "claude-haiku-4-5-20251001" },
            {
              id: "claude-opus-4-6",
              optionDescriptors: [
                {
                  options: [
                    { id: "default" },
                    { id: "low" },
                    { id: "high" },
                    { id: "max" },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const problems = (model: string, thinking: string | null) =>
      goalSettingsProblems(
        withChallengerPill({ harness: "claude-code", model, thinking }),
        dated,
      ).map((problem) => problem.message);
    expect(problems("claude-haiku-4-5", null)).toEqual([]);
    expect(problems("claude-opus-4-6", "max")).toEqual([]);
    expect(problems("claude-opus-4-6", "xhigh")).toEqual([
      "Challenger 1 sets the thinking level 'xhigh', which 'claude-opus-4-6' does not offer (it offers default, low, high, max).",
    ]);
    expect(problems("claude-sonnet-4-5", null)).toEqual([
      "Challenger 1 names the model 'claude-sonnet-4-5', which Claude Code does not list.",
    ]);
  });

  test("a goal saved under the full id an alias resolves to is found through the alias, with its levels; one two aliases share is not (fup, item 1)", () => {
    const aliases: SettingsCatalogue = {
      definitions: BUILT_IN_GOAL_AGENT_DEFINITIONS,
      instances: [
        {
          ...ready,
          models: [
            { id: "claude-sonnet-5" },
            {
              id: "opus",
              reportedAs: "claude-opus-5-5",
              optionDescriptors: [
                { options: [{ id: "default" }, { id: "low" }, { id: "high" }] },
              ],
            },
            { id: "sonnet", reportedAs: "glm-5.3-flash" },
            { id: "haiku", reportedAs: "glm-5.3-flash" },
          ],
        },
      ],
    };
    const problems = (model: string, thinking: string | null) =>
      goalSettingsProblems(
        withChallengerPill({ harness: "claude-code", model, thinking }),
        aliases,
      ).map((problem) => problem.message);
    expect(problems("claude-opus-5-5", "high")).toEqual([]);
    expect(problems("claude-opus-5-5", "max")).toEqual([
      "Challenger 1 sets the thinking level 'max', which 'claude-opus-5-5' does not offer (it offers default, low, high).",
    ]);
    expect(problems("glm-5.3-flash", null)).toEqual([
      "Challenger 1 names the model 'glm-5.3-flash', which Claude Code does not list.",
    ]);
  });

  test("a harness this server does not configure is refused, down or not", () => {
    expect(
      goalSettingsProblems(
        withChallengerPill({ harness: "gone", model: null, thinking: null }),
        catalogue,
      ).map((problem) => problem.path),
    ).toEqual(["plannerChain.0.pill"]);
  });

  test("a harness that is up is checked strictly: an unlisted model is refused", () => {
    const found = goalSettingsCheck(
      withChallengerPill({
        harness: "claude-code",
        model: "claude-unlisted",
        thinking: null,
      }),
      catalogue,
    );
    expect(found.warnings).toEqual([]);
    expect(found.problems[0]?.message).toBe(
      "Challenger 1 names the model 'claude-unlisted', which Claude Code does not list.",
    );
  });

  test("a stored model the harness no longer lists is kept with a warning while unchanged, and refused once changed (fuq, R1-M1)", () => {
    // A folder no session has used lists the CLI's aliases only (F-N1).
    const fresh: SettingsCatalogue = {
      definitions: BUILT_IN_GOAL_AGENT_DEFINITIONS,
      instances: [
        {
          ...ready,
          models: [
            {
              id: "opus",
              reportedAs: "claude-opus-5-5",
              optionDescriptors: [
                { options: [{ id: "default" }, { id: "low" }, { id: "high" }] },
              ],
            },
            { id: "sonnet", reportedAs: "claude-sonnet-5-5" },
          ],
        },
      ],
    };
    const check = (
      pill: { model: string; thinking: string | null },
      previous?: { model: string; thinking: string | null },
    ) => {
      const found = goalSettingsCheck(
        withChallengerPill({ harness: "claude-code", ...pill }),
        fresh,
        previous === undefined
          ? {}
          : {
              previous: withChallengerPill({
                harness: "claude-code",
                ...previous,
              }),
            },
      );
      return {
        problems: found.problems.map((problem) => problem.message),
        warnings: found.warnings.map((warning) => warning.message),
      };
    };
    const opus5 = { model: "claude-opus-5", thinking: "high" };
    expect(check(opus5, opus5)).toEqual({
      problems: [],
      warnings: [
        "Challenger 1 names the model 'claude-opus-5', which Claude Code does not list now; it is kept, and runs on it name it as stored and go without a thinking level until it is changed.",
      ],
    });
    const sonnet45 = { model: "claude-sonnet-4-5", thinking: null };
    expect(check(sonnet45, sonnet45)).toEqual({
      problems: [],
      warnings: [
        "Challenger 1 names the model 'claude-sonnet-4-5', which Claude Code does not list now; it is kept, and runs on it name it as stored until it is changed.",
      ],
    });
    // Picked in this save, or changed from what is stored: refused.
    expect(check(opus5).problems).toEqual([
      "Challenger 1 names the model 'claude-opus-5', which Claude Code does not list.",
    ]);
    // Only its level changed: the sentence says the level is what made it a change (Q1-n3).
    expect(check(opus5, { ...opus5, thinking: "low" }).problems).toEqual([
      "Challenger 1 changes the thinking level of 'claude-opus-5', which Claude Code does not list now: a model it no longer lists is kept only as it was saved, so its level cannot be changed. Put the level back to 'low', or pick a model Claude Code lists.",
    ]);
    expect(check(opus5, { ...opus5, thinking: null }).problems).toEqual([
      "Challenger 1 changes the thinking level of 'claude-opus-5', which Claude Code does not list now: a model it no longer lists is kept only as it was saved, so its level cannot be changed. Put the level back to none, or pick a model Claude Code lists.",
    ]);
    expect(check(sonnet45, opus5).problems).toEqual([
      "Challenger 1 names the model 'claude-sonnet-4-5', which Claude Code does not list.",
    ]);
  });

  test("a goal's own check leaves the goal agent out; the defaults' check covers it", () => {
    const settings = {
      ...builtInGoalSettings(),
      goalAgent: {
        harness: "claude-code",
        model: "claude-unlisted",
        thinking: null,
      },
    };
    expect(
      goalSettingsProblems(settings, catalogue, { goalAgent: false }),
    ).toEqual([]);
    expect(
      goalSettingsProblems(settings, catalogue).map((problem) => problem.path),
    ).toEqual(["goalAgent"]);
  });
});

describe("pills over the goal port's instances: two Claude Code instances and Pi", () => {
  const effort = {
    options: [{ id: "default" }, { id: "low" }, { id: "high" }, { id: "max" }],
  };
  /** Pi's descriptor for glm-5.3-flash: its default choice, then low, high and max. */
  const piLevels = {
    options: [{ id: "default" }, { id: "low" }, { id: "high" }, { id: "max" }],
  };
  const stock = {
    instanceId: "claude-code",
    displayName: "Claude Code",
    // Not ready: the server's default is still this one (D4).
    isDefault: false,
    ready: false,
    catalogueKnown: false,
    defaultModel: "claude-haiku-4-5",
    models: [{ id: "claude-haiku-4-5", optionDescriptors: [effort] }],
  };
  const zai = {
    instanceId: "cc-zai",
    displayName: "Claude Code · z.ai",
    // The resolver's first *ready* instance.
    isDefault: true,
    ready: true,
    catalogueKnown: true,
    defaultModel: "sonnet",
    models: [
      { id: "opus", optionDescriptors: [effort] },
      { id: "sonnet", optionDescriptors: [effort] },
    ],
  };
  const pi = {
    instanceId: "pi-zai",
    displayName: "Pi · z.ai",
    isDefault: false,
    ready: true,
    catalogueKnown: true,
    defaultModel: "zai/glm-5.3-flash",
    models: [
      { id: "zai/glm-5.3-flash", optionDescriptors: [piLevels] },
      // Declared in the instance file and not listed by Pi: no descriptor.
      { id: "zai/glm-unlisted" },
    ],
  };
  const catalogue: SettingsCatalogue = {
    definitions: BUILT_IN_GOAL_AGENT_DEFINITIONS,
    instances: [stock, zai, pi],
  };
  const withGoalAgent = (pill: GoalSettingsType["goalAgent"]) => ({
    ...builtInGoalSettings(),
    goalAgent: pill,
  });
  const messages = (settings: GoalSettingsType, previous?: GoalSettingsType) =>
    goalSettingsCheck(settings, catalogue, { previous });

  test("each Claude Code instance is checked against its own models", () => {
    expect(
      messages(
        withGoalAgent({ harness: "cc-zai", model: "opus", thinking: "high" }),
      ),
    ).toEqual({ problems: [], warnings: [] });
    expect(
      messages(
        withGoalAgent({
          harness: "cc-zai",
          model: "claude-haiku-4-5",
          thinking: null,
        }),
      ).problems.map((problem) => problem.message),
    ).toEqual([
      "The goal agent names the model 'claude-haiku-4-5', which Claude Code · z.ai does not list.",
    ]);
  });

  test("Pi's levels are its own, and a level it does not offer is refused naming the ones it does", () => {
    expect(
      messages(
        withGoalAgent({
          harness: "pi-zai",
          model: "zai/glm-5.3-flash",
          thinking: "max",
        }),
      ).problems,
    ).toEqual([]);
    expect(
      messages(
        withGoalAgent({
          harness: "pi-zai",
          model: "zai/glm-5.3-flash",
          thinking: "medium",
        }),
      ).problems.map((problem) => problem.message),
    ).toEqual([
      "The goal agent sets the thinking level 'medium', which 'zai/glm-5.3-flash' does not offer (it offers default, low, high, max).",
    ]);
  });

  test("`default` is the model's default: valid, and normalised to null", () => {
    const sent = withGoalAgent({
      harness: "pi-zai",
      model: "zai/glm-5.3-flash",
      thinking: "default",
    });
    expect(messages(sent).problems).toEqual([]);
    const stored = normalizedGoalSettings(sent);
    expect(stored.goalAgent.thinking).toBeNull();
    expect(
      normalizedPill({ harness: null, model: null, thinking: "high" }),
    ).toEqual({ harness: null, model: null, thinking: "high" });
  });

  test("a model Pi does not list has no levels: a level on it is refused, the model itself is kept", () => {
    expect(
      messages(
        withGoalAgent({
          harness: "pi-zai",
          model: "zai/glm-unlisted",
          thinking: null,
        }),
      ).problems,
    ).toEqual([]);
    expect(
      messages(
        withGoalAgent({
          harness: "pi-zai",
          model: "zai/glm-unlisted",
          thinking: "high",
        }),
      ).problems.map((problem) => problem.message),
    ).toEqual([
      "The goal agent sets the thinking level 'high', but 'zai/glm-unlisted' offers no thinking levels.",
    ]);
  });

  test("a stored level its model does not offer is kept with a warning the settings show, not dropped in a log (fun, R1-L6)", () => {
    const stored = withGoalAgent({
      harness: "pi-zai",
      model: "zai/glm-unlisted",
      thinking: "high",
    });
    const read = messages(stored, stored);
    expect(read.problems).toEqual([]);
    expect(read.warnings.map((warning) => warning.message)).toEqual([
      "The goal agent sets the thinking level 'high', but 'zai/glm-unlisted' offers no thinking levels; it is kept, and runs on it go without a thinking level until it is changed.",
    ]);
    // Changed in this save, it is refused as before.
    expect(
      messages(stored, withGoalAgent({ ...stored.goalAgent, thinking: "low" }))
        .problems.length,
    ).toBe(1);
  });

  test("the server's default is the first configured instance, and while it is down a choice on it is kept with a warning (D4)", () => {
    expect(defaultPillInstance(catalogue.instances)?.instanceId).toBe(
      "claude-code",
    );
    // A model only cc-zai lists: on the first ready instance it would pass; on the first
    // configured one, which is down, it is a warning naming that one.
    const found = messages(
      withGoalAgent({ harness: null, model: "opus", thinking: null }),
    );
    expect(found.problems).toEqual([]);
    expect(found.warnings.map((warning) => warning.message)).toEqual([
      "Claude Code is not available right now; this choice is kept and checked again when it is.",
    ]);
  });

  test("a pill on an instance taken out of the configuration: kept with a warning while unchanged, refused when changed (D3)", () => {
    const removed = withGoalAgent({
      harness: "cc-removed",
      model: "opus",
      thinking: "high",
    });
    const unchanged = messages({ ...removed, intentsPerRound: 3 }, removed);
    expect(unchanged.problems).toEqual([]);
    expect(unchanged.warnings).toEqual([
      {
        path: "goalAgent",
        message:
          "The goal agent names the harness 'cc-removed', which this server no longer configures; this choice is kept, and a run on it is refused until it is configured again or the pill is changed.",
      },
    ]);
    // Changed in this save (its level), or with no stored record to compare: refused.
    for (const [settings, previous] of [
      [
        withGoalAgent({
          harness: "cc-removed",
          model: "opus",
          thinking: "low",
        }),
        removed,
      ],
      [removed, undefined],
    ] as const) {
      expect(
        messages(settings, previous).problems.map((problem) => problem.message),
      ).toEqual([
        "The goal agent names the harness 'cc-removed', which this server does not configure.",
      ]);
    }
  });
});

describe("a pill's shape", () => {
  const catalogue: SettingsCatalogue = {
    definitions: BUILT_IN_GOAL_AGENT_DEFINITIONS,
    instances: [
      {
        instanceId: "pi",
        displayName: "Pi",
        isDefault: true,
        ready: false,
        catalogueKnown: false,
        defaultModel: "openai/gpt-5.6-sol",
        models: [{ id: "openai/gpt-5.6-sol" }],
      },
    ],
  };
  const withWorkerPill = (pill: object) => ({
    ...builtInGoalSettings(),
    defaultWorker: { definitionId: "worker", pill },
  });
  const pill = (
    harness: string | null,
    model: string | null,
    thinking: string | null,
  ) => ({ harness, model, thinking });

  test("is checked before the lenient branch: a harness that is down does not let any shape through", () => {
    const refused = [
      pill("pi", null, "x".repeat(50_000)),
      pill("pi", "bad\u0000model\u001b\r\n", null),
      pill("pi", "m".repeat(1_000_000), null),
      pill("pi", "", null),
      pill("pi", null, " "),
      pill("pi", null, "very high!"),
      pill("h".repeat(65), null, null),
      pill("pi", "x/\u0085", null),
    ];
    for (const each of refused) {
      const found = goalSettingsCheck(
        withWorkerPill(each) as GoalSettingsType,
        catalogue,
      );
      expect(found.problems.map((problem) => problem.path)).toEqual([
        "defaultWorker.pill",
      ]);
      expect(found.warnings).toEqual([]);
      for (const problem of found.problems) {
        expect(problem.message.length).toBeLessThan(220);
        expect(
          [...problem.message].some((char) => {
            const code = char.charCodeAt(0);
            return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
          }),
        ).toBe(false);
      }
    }
    // A sound shape on a harness that is down is still only a warning.
    const fine = goalSettingsCheck(
      withWorkerPill(
        pill("pi", "anthropic/claude-opus-5", "xhigh"),
      ) as GoalSettingsType,
      catalogue,
    );
    expect(fine.problems).toEqual([]);
    expect(fine.warnings.length).toBe(1);
  });

  test("invisible characters, untrimmed values and dot-only levels are refused too (review 4)", () => {
    const refused = [
      pill("pi", "claude\u202eevil", null),
      pill("pi", "claude\u200bopus", null),
      pill("pi", "\ufeffclaude", null),
      pill("pi", "claude\u2028opus", null),
      pill("pi", " anthropic/claude-opus-5", null),
      pill("pi", null, "high "),
      pill("pi", null, ".."),
      pill("pi", null, "."),
    ];
    for (const each of refused) {
      const found = goalSettingsCheck(
        withWorkerPill(each) as GoalSettingsType,
        catalogue,
      );
      expect(found.problems.map((problem) => problem.path)).toEqual([
        "defaultWorker.pill",
      ]);
      // Nothing invisible is echoed back in the refusal.
      for (const problem of found.problems)
        expect(/[\p{Cf}\p{Zl}\p{Zp}]/u.test(problem.message)).toBe(false);
    }
  });

  test("a goal's own save still checks the goal agent's shape, though not its catalogue (review 4)", () => {
    const settings = {
      ...builtInGoalSettings(),
      goalAgent: pill("nope\u0000", "m".repeat(100_000), "\u001b"),
    } as GoalSettingsType;
    expect(
      goalSettingsProblems(settings, catalogue, { goalAgent: false }).map(
        (problem) => problem.path,
      ),
    ).toEqual(["goalAgent", "goalAgent", "goalAgent"]);
  });

  test("a cut quote never splits an emoji", () => {
    const cut = quoted(`${"x".repeat(59)}😀😀`);
    expect(cut).toBe(`'${"x".repeat(59)}😀…'`);
  });

  test("a quoted value is cut to 60 characters with an ellipsis, control characters shown as ?", () => {
    expect(quoted("short")).toBe("'short'");
    expect(quoted("a\u0000b")).toBe("'a?b'");
    const long = quoted("y".repeat(500));
    expect(long).toBe(`'${"y".repeat(60)}…'`);
  });
});

describe("pause and resume", () => {
  test("a new goal is paused until started; a running goal pauses and resumes, each change logged once, and an ended goal refuses both", async () => {
    const outcome = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* open(store, "g1");
        const created = yield* store.loadGoal("g1");
        // Pausing a goal that has never run changes nothing and does not start it.
        const pausedNew = yield* store.setGoalPaused(HOST, "g1", true);
        const started = yield* store.setGoalPaused(HOST, "g1", false);
        const afterStart = yield* store.loadGoal("g1");
        const paused = yield* store.setGoalPaused(HOST, "g1", true);
        const again = yield* store.setGoalPaused(HOST, "g1", true);
        const whilePaused = yield* store.loadGoal("g1");
        const resumed = yield* store.setGoalPaused(HOST, "g1", false);
        const afterResume = yield* store.loadGoal("g1");
        yield* store.endGoal(HOST, {
          operationId: "op-end",
          goalId: "g1",
          status: "ended",
          endedBy: "operator",
          reason: "",
        });
        const refused = yield* failureOf(store.setGoalPaused(HOST, "g1", true));
        const missing = yield* failureOf(
          store.setGoalPaused(HOST, "nope", true),
        );
        const sql = yield* SqlClient.SqlClient;
        const kinds = yield* sql<{
          kind: string;
          payload: string | null;
        }>`SELECT kind, payload FROM events ORDER BY sequence`;
        return {
          created,
          pausedNew,
          started,
          afterStart,
          paused,
          again,
          whilePaused,
          resumed,
          afterResume,
          refused,
          missing,
          kinds: kinds.map((row) => row.kind),
          firsts: kinds
            .filter((row) => row.kind === "goal.resumed")
            .map(
              (row) =>
                (JSON.parse(row.payload ?? "{}") as { first?: boolean }).first,
            ),
        };
      }),
    );
    expect(outcome.created?.status).toBe("paused");
    expect(outcome.created?.startedAt).toBeNull();
    expect(outcome.pausedNew).toEqual({ changed: false, first: false });
    // The first start says so (bug-forge B): the loop opens the goal's first round at once.
    expect(outcome.started).toEqual({ changed: true, first: true });
    expect(outcome.afterStart?.status).toBe("running");
    const startedAt = outcome.afterStart?.startedAt;
    expect(typeof startedAt).toBe("number");
    // Recorded once: a later resume keeps the first start.
    expect(outcome.afterResume?.startedAt).toBe(startedAt);
    expect(outcome.whilePaused?.startedAt).toBe(startedAt);
    expect(outcome.paused).toEqual({ changed: true, first: false });
    expect(outcome.again).toEqual({ changed: false, first: false });
    expect(outcome.whilePaused?.status).toBe("paused");
    expect(outcome.resumed).toEqual({ changed: true, first: false });
    expect(outcome.afterResume?.status).toBe("running");
    expect(outcome.refused).toMatchObject({ reason: "conflict" });
    expect(outcome.missing).toMatchObject({ reason: "invalid" });
    expect(outcome.kinds).toEqual([
      "goal.added",
      "goal.resumed",
      "goal.paused",
      "goal.resumed",
      "goal.ended",
    ]);
    // The first resume is the start; the log tells them apart.
    expect(outcome.firsts).toEqual([true, false]);
  });

  test("a paused goal takes settings changes, and its intents are not claimed", async () => {
    const outcome = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* open(store, "g1");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at, status)
          VALUES ('i1', 'g1', ${TARGET}, 'Does a second checkout reuse the coupon?', 1, 'open')`;
        yield* store.setGoalPaused(HOST, "g1", true);
        const saved = yield* store.saveGoalSettings(
          "g1",
          withChallenger("x"),
          1,
        );
        const claim = yield* failureOf(store.claimIntent(HOST, "i1", "att-1"));
        return { saved, claim };
      }),
    );
    expect(outcome.saved.version).toBe(2);
    expect(outcome.claim).toMatchObject({ reason: "goal_not_active" });
    expect(String((outcome.claim as { detail: string }).detail)).toContain(
      "paused",
    );
  });
});
