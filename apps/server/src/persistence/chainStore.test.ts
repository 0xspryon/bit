/**
 * The planner chain's rows and the verdicts settlement draws from them (goal-loop slice 4a),
 * against a real SQLite file: stages written with the round, nothing-new streaks, the goal
 * finished Completed · Not met by the planner, the challenger's two fences, and the
 * operator's approve and reopen.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  STAGE_NOT_NEEDED,
  STAGE_STOPPED_BY_OPERATOR,
  builtInGoalSettings,
} from "@bit/contracts";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { buildGoalBriefing } from "../briefing/goalBriefing";
import { BUTLER_STAGE, roundChainOf, type RoundChain } from "./chainStore";
import { multiCaseInput, openStartedGoal } from "./fixtures";
import { sqliteLayer } from "./sql";
import {
  ObservationStore,
  callerScopeOf,
  type ChallengerCaller,
  type RoundCaller,
} from "./store";

type Store = ObservationStore["Service"];

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-chain-store-"));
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

const chain = (over: Partial<RoundChain> = {}): RoundChain => ({
  ...roundChainOf(builtInGoalSettings()),
  ...over,
});

const withChallenger = (over: Partial<RoundChain> = {}): RoundChain =>
  chain({
    plannerChain: [
      {
        definitionId: "challenger",
        brief: "Narrow it.",
        pill: { harness: null, model: null, thinking: null },
      },
      ...builtInGoalSettings().plannerChain,
    ],
    ...over,
  });

const roundCaller = (goalId: string, roundId: string): RoundCaller => ({
  _tag: "round",
  callerScope: callerScopeOf({ _tag: "round", targetId: TARGET, roundId }),
  targetId: TARGET,
  goalId,
  roundId,
  roundFence: 0,
});

const challengerCaller = (
  goalId: string,
  roundId: string,
  stage: number,
): ChallengerCaller => ({
  _tag: "challenger",
  callerScope: callerScopeOf({
    _tag: "challenger",
    targetId: TARGET,
    roundId,
    stage,
  }),
  targetId: TARGET,
  goalId,
  roundId,
  stage,
  roundFence: 0,
});

const openGoal = (store: Store, goalId: string) =>
  openStartedGoal(store, HOST, {
    operationId: `op-${goalId}`,
    goalId,
    title: "Check that a coupon applies once per order",
  });

const openRound = (
  store: Store,
  goalId: string,
  roundId: string,
  roundChain: RoundChain,
) =>
  store.openRound(HOST, {
    goalId,
    roundId,
    budget: roundChain.intentsPerRound,
    harnessInstanceId: null,
    providerId: null,
    modelId: null,
    harnessSessionId: null,
    chain: roundChain,
  });

/** A round whose main agent ran and concluded `disposition`, settled as `settled`. */
const concludedRound = (
  store: Store,
  goalId: string,
  roundId: string,
  roundChain: RoundChain,
  disposition: "no_useful_next_action" | "waiting",
) =>
  Effect.gen(function* () {
    yield* openRound(store, goalId, roundId, roundChain);
    yield* store.recordRoundDisposition(
      roundCaller(goalId, roundId),
      disposition,
      `Round ${roundId}: nothing the graph does not already answer.`,
    );
    return yield* store.settleRound(roundId, "settled", { _tag: "supervisor" });
  });

describe("a new goal (bug-forge 5)", () => {
  test("starts paused: it takes intents, but no round opens and no intent is claimed until it is started", async () => {
    const read = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* store.openGoal(HOST, {
          operationId: "op-new",
          goalId: "g",
          title: "Check that a coupon applies once per order",
        });
        const created = yield* store.loadGoal("g");
        const added = yield* Effect.result(
          store.addIntent(HOST, {
            operationId: "op-int",
            goalId: "g",
            intentId: "int-1",
            question: "Is the coupon bound to one cart?",
            anchorObservationIds: [],
            addressesDimension: null,
          }),
        );
        const round = yield* Effect.result(
          openRound(store, "g", "r1", withChallenger()),
        );
        const claim = yield* Effect.result(
          store.claimIntent(HOST, "int-1", "att-1"),
        );
        yield* store.setGoalPaused(HOST, "g", false);
        const started = yield* store.loadGoal("g");
        const roundAfter = yield* Effect.result(
          openRound(store, "g", "r1", withChallenger()),
        );
        return {
          created,
          added: added._tag,
          round: round._tag,
          claim: claim._tag,
          started,
          roundAfter: roundAfter._tag,
        };
      }),
    );
    expect([read.created?.status, read.created?.startedAt]).toEqual([
      "paused",
      null,
    ]);
    // An intent added while paused waits for Start.
    expect(read.added).toBe("Success");
    expect(read.round).toBe("Failure");
    expect(read.claim).toBe("Failure");
    expect(read.started?.status).toBe("running");
    expect(read.roundAfter).toBe("Success");
  });
});

describe("a round's stages", () => {
  test("are written with the round, all waiting, and closed when it settles", async () => {
    const read = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* openGoal(store, "g");
        yield* openRound(store, "g", "r1", withChallenger());
        const before = yield* store.roundStages("r1");
        yield* store.startStage("r1", 1, {
          harnessSessionId: "ses_1",
          instanceId: "claude-code",
          providerId: "openai",
          modelId: "gpt",
          thinking: "high",
          message: "the message",
          givenDrafts: 0,
          givenSuggestions: 0,
        });
        const running = yield* store.roundStages("r1");
        const round = yield* store.loadRound("r1");
        yield* store.settleRound("r1", "interrupted", { _tag: "supervisor" });
        const after = yield* store.roundStages("r1");
        const message = yield* store.stageMessage("r1", 1);
        return { before, running, round, after, message };
      }),
    );
    // The butler's row first, as stage 0 (surface tree ST3b-1); the chain's keep 1..n.
    expect(
      read.before.map((stage) => [stage.stage, stage.kind, stage.status]),
    ).toEqual([
      [0, "butler", "waiting"],
      [1, "challenger", "waiting"],
      [2, "main", "waiting"],
    ]);
    const challenger = read.running.find((stage) => stage.stage === 1);
    expect(challenger?.ran).toEqual({
      instanceId: "claude-code",
      providerId: "openai",
      modelId: "gpt",
      thinking: "high",
    });
    expect(challenger?.messageChars).toBe("the message".length);
    // The round row names the stage that is live, so the startup sweep asks about it.
    expect(read.round?.harnessSessionId).toBe("ses_1");
    expect(read.after.map((stage) => stage.status)).toEqual([
      "not_run",
      "interrupted",
      "not_run",
    ]);
    expect(read.message).toBe("the message");
  });

  test("the butler's row is the definition and the pill its round's settings resolve to: the main agent's pill unless the butler names its own; a round whose snapshot has no butler gets no such row", async () => {
    const read = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* openGoal(store, "g");
        const settings = builtInGoalSettings();
        const main = settings.plannerChain.at(-1);
        const inherits = roundChainOf({
          ...settings,
          plannerChain: [
            {
              definitionId: main?.definitionId ?? "",
              brief: "",
              pill: { harness: "pi", model: "glm", thinking: "high" },
            },
          ],
          butler: {
            definitionId: "my-butler",
            pill: { harness: null, model: null, thinking: "low" },
          },
        });
        yield* openRound(store, "g", "r1", inherits);
        const first = yield* store.roundStages("r1");
        yield* store.settleRound("r1", "settled", { _tag: "supervisor" });
        // A round from before the butler: its snapshot names none.
        const older = Object.fromEntries(
          Object.entries(roundChainOf(settings)).filter(
            ([key]) => key !== "butler",
          ),
        ) as RoundChain;
        yield* openRound(store, "g", "r2", older);
        const second = yield* store.roundStages("r2");
        yield* store.settleRound("r2", "settled", { _tag: "supervisor" });
        // The butler's stage finishes like any other, and is listed as a butler's session.
        yield* openRound(store, "g", "r3", {
          ...roundChainOf(settings),
          butler: {
            definitionId: "butler",
            pill: { harness: "claude-code", model: "haiku", thinking: null },
          },
        });
        yield* store.startStage("r3", BUTLER_STAGE, {
          harnessSessionId: "ses_butler",
          instanceId: "claude-code",
          providerId: "anthropic",
          modelId: "haiku",
          thinking: null,
          message: "its inbox",
          givenDrafts: 0,
          givenSuggestions: 0,
          permissions: "reads",
        });
        yield* store.finishStage("r3", BUTLER_STAGE, "done", null);
        return {
          first,
          second,
          third: yield* store.roundStages("r3"),
          sessions: yield* store.stageSessionsForTarget(TARGET, 10),
          message: yield* store.stageMessage("r3", BUTLER_STAGE),
        };
      }),
    );
    expect(read.first[0]).toMatchObject({
      stage: 0,
      kind: "butler",
      definitionId: "my-butler",
      brief: "",
      requested: { harness: "pi", model: "glm", thinking: "low" },
    });
    expect(read.second.map((stage) => stage.kind)).toEqual(["main"]);
    expect(read.third[0]).toMatchObject({
      stage: 0,
      kind: "butler",
      status: "done",
      requested: { harness: "claude-code", model: "haiku", thinking: null },
    });
    expect(
      read.sessions.map((each) => [
        each.harnessSessionId,
        each.role,
        each.permissions,
      ]),
    ).toEqual([["ses_butler", "butler", "reads"]]);
    expect(read.message).toBe("its inbox");
  });
});

describe("stage sessions for Agent sessions (slice 6c §7, goal port D1)", () => {
  test("every started stage of the target's rounds, newest first, with its role, its round's number in its goal, and what it ran on; a stage never started is not listed", async () => {
    const read = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* openGoal(store, "g");
        const start = (roundId: string, stage: number, session: string) =>
          store.startStage(roundId, stage, {
            harnessSessionId: session,
            instanceId: "claude-code",
            providerId: "anthropic",
            modelId: "claude-haiku-4-5",
            thinking: null,
            message: "m",
            givenDrafts: 0,
            givenSuggestions: 0,
          });
        yield* openRound(store, "g", "r1", withChallenger());
        yield* start("r1", 1, "ses_r1_ch");
        yield* start("r1", 2, "ses_r1_main");
        yield* store.settleRound("r1", "settled", { _tag: "supervisor" });
        yield* Effect.sleep("5 millis");
        yield* openRound(store, "g", "r2", withChallenger());
        // Round 2's challenger runs; its main agent has not started.
        yield* Effect.sleep("5 millis");
        yield* start("r2", 1, "ses_r2_ch");
        return yield* store.stageSessionsForTarget(TARGET, 10);
      }),
    );
    expect(
      read.map((each) => [
        each.harnessSessionId,
        each.roundNumber,
        each.role,
        each.stage,
        each.status,
        each.model,
        each.goalName,
      ]),
    ).toEqual([
      [
        "ses_r2_ch",
        2,
        "challenger",
        1,
        "running",
        "anthropic/claude-haiku-4-5",
        "Check that a coupon applies once per order",
      ],
      [
        "ses_r1_main",
        1,
        "main",
        2,
        "interrupted",
        "anthropic/claude-haiku-4-5",
        "Check that a coupon applies once per order",
      ],
      [
        "ses_r1_ch",
        1,
        "challenger",
        1,
        "interrupted",
        "anthropic/claude-haiku-4-5",
        "Check that a coupon applies once per order",
      ],
    ]);
  });
});

describe("stage sessions of two goals (goal port G2, G1 review L3)", () => {
  test("each round is numbered within its own goal: another goal's rounds, interleaved in time, do not count", async () => {
    const read = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* openGoal(store, "g");
        yield* openGoal(store, "h");
        const start = (roundId: string, session: string) =>
          store.startStage(roundId, 1, {
            harnessSessionId: session,
            instanceId: "claude-code",
            providerId: "anthropic",
            modelId: "claude-haiku-4-5",
            thinking: null,
            message: "m",
            givenDrafts: 0,
            givenSuggestions: 0,
          });
        // g1, h1, g2, h2, h3 — in that order of start.
        for (const [goalId, roundId] of [
          ["g", "g1"],
          ["h", "h1"],
          ["g", "g2"],
          ["h", "h2"],
          ["h", "h3"],
        ] as const) {
          yield* openRound(store, goalId, roundId, chain());
          yield* start(roundId, `ses_${roundId}`);
          yield* store.settleRound(roundId, "settled", { _tag: "supervisor" });
          yield* Effect.sleep("5 millis");
        }
        return yield* store.stageSessionsForTarget(TARGET, 10);
      }),
    );
    expect(
      read.map(
        (each) => `${each.harnessSessionId}:${String(each.roundNumber)}`,
      ),
    ).toEqual(["ses_h3:3", "ses_h2:2", "ses_g2:2", "ses_h1:1", "ses_g1:1"]);
  });
});

describe("stage sessions on a long-running goal (goal port G1, D1 review M2)", () => {
  test("4,000 rounds read in well under a second, newest first, each numbered by its start within its goal (ties by id)", async () => {
    const read = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* openGoal(store, "g");
        yield* openRound(store, "g", "r-open", chain());
        const sql = yield* SqlClient.SqlClient;
        // 4,000 settled rounds, two started stages each; rounds 2000 and 2001 share a start.
        yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4000)
          INSERT INTO planner_rounds (id, goal_id, target_id, status, started_at_sequence,
            budget, started_at)
          SELECT printf('r%05d', i), 'g', ${TARGET}, 'settled', 0, 1,
                 CASE WHEN i = 2001 THEN 2000 ELSE i END
          FROM n`;
        yield* sql`INSERT INTO round_stages (round_id, stage, kind, definition_id, brief,
            status, harness_session_id, started_at)
          SELECT id, 1, 'challenger', 'challenger', 'b', 'done', 'ses_' || id || '_1',
                 started_at
          FROM planner_rounds WHERE id <> 'r-open'`;
        yield* sql`INSERT INTO round_stages (round_id, stage, kind, definition_id, brief,
            status, harness_session_id, started_at)
          SELECT id, 2, 'main', 'main', 'b', 'done', 'ses_' || id || '_2', started_at
          FROM planner_rounds WHERE id <> 'r-open'`;
        const began = performance.now();
        const rows = yield* store.stageSessionsForTarget(TARGET, 1000);
        const elapsed = performance.now() - began;
        const tied = yield* store.stageSessionsForTarget(TARGET, 8000);
        return { rows, elapsed, tied };
      }),
    );
    // Before: a correlated count per row over every round of the goal took ~4.5 s here.
    expect(read.elapsed).toBeLessThan(500);
    expect(read.rows).toHaveLength(1000);
    expect(
      read.rows
        .slice(0, 3)
        .map((each) => [each.harnessSessionId, each.roundNumber, each.role]),
    ).toEqual([
      ["ses_r04000_2", 4000, "main"],
      ["ses_r04000_1", 4000, "challenger"],
      ["ses_r03999_2", 3999, "main"],
    ]);
    // The open round (started at its real clock time, after the seeded ones) has no
    // started stage, so it is not listed but still counts: it is round 4001.
    const numbers = new Map(
      read.tied.map((each) => [each.roundId, each.roundNumber] as const),
    );
    expect(numbers.get("r02000")).toBe(2000);
    expect(numbers.get("r02001")).toBe(2001);
    expect(numbers.get("r00001")).toBe(1);
  });
});

describe("the Planner tab's rounds on a long-running goal (goal port G2, G1 review L4)", () => {
  test("a page of the newest 50 of 4,000 rounds, with their create_exploration_intent counts, the total and every per-round read batched, reads in well under a second", async () => {
    const read = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* openGoal(store, "g");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4000)
          INSERT INTO planner_rounds (id, goal_id, target_id, status, started_at_sequence,
            budget, started_at)
          SELECT printf('r%05d', i), 'g', ${TARGET}, 'settled', 0, 1, i FROM n`;
        yield* sql`INSERT INTO round_stages (round_id, stage, kind, definition_id, brief,
            status, harness_session_id, started_at)
          SELECT id, 1, 'main', 'main', 'b', 'done', 'ses_' || id, started_at
          FROM planner_rounds`;
        yield* sql`INSERT INTO round_drafts (id, round_id, goal_id, target_id, stage,
            thesis, conditions, requests, why_new, created_at)
          SELECT 'd_' || id, id, 'g', ${TARGET}, 1, 't', 'c', 'r', 'w', started_at
          FROM planner_rounds`;
        // The newest round promoted two intents: two receipts in its scope, under the
        // operation name every creation tool writes (`add_intent`, the tool's name before F5).
        for (const n of [1, 2])
          yield* sql`INSERT INTO command_receipts (key, caller_scope, operation,
              operation_id, request_hash, result, created_at)
            VALUES (${`k-${String(n)}`}, ${`${TARGET}/round/r04000`}, 'add_intent',
              ${`op-${String(n)}`}, 'h', '{}', 1)`;
        // A steer for the newest round, and a note the round before it took and resolved.
        yield* sql`INSERT INTO round_steers (message_id, round_id, goal_id, target_id,
            caller_scope, operation_id, directive, urgency, queued_at)
          VALUES ('m-1', 'r04000', 'g', ${TARGET}, 's', 'op-s', 'Look at refunds.',
            'queued', 5)`;
        yield* sql`INSERT INTO planner_notes (id, goal_id, target_id, number, caller_scope,
            operation_id, text, sent_at, state, outcome_reason, resolved_round_id,
            resolved_at)
          VALUES ('n-1', 'g', ${TARGET}, 1, 's', 'op-n', 'Try refunds.', 4, 'declined',
            'covered', 'r03999', 6)`;
        yield* sql`INSERT INTO round_notes (round_id, note_id) VALUES ('r03999', 'n-1')`;
        // The next round took it too, before it was resolved elsewhere: not resolved there.
        yield* sql`INSERT INTO round_notes (round_id, note_id) VALUES ('r04000', 'n-1')`;
        const began = performance.now();
        const page = yield* store.roundPageForGoal("g", 50);
        const ids = page.rounds.map((round) => round.roundId);
        const stages = yield* store.roundStagesFor(ids);
        const drafts = yield* store.roundDraftsFor(ids);
        const steers = yield* store.roundSteersFor(ids);
        const notes = yield* store.roundNotesFor(ids);
        const elapsed = performance.now() - began;
        return { page, stages, drafts, steers, notes, elapsed };
      }),
    );
    // Before: ~5 statements per round over every round, 0.45 s at 4,000 (G1 review L4).
    expect(read.elapsed).toBeLessThan(150);
    expect(read.page.total).toBe(4000);
    expect(read.page.rounds).toHaveLength(50);
    expect(read.page.rounds[0]?.roundId).toBe("r04000");
    expect(read.page.rounds[0]?.intentsAdded).toBe(2);
    expect(read.page.rounds[1]?.intentsAdded).toBe(0);
    expect(read.page.rounds.at(-1)?.roundId).toBe("r03951");
    expect(read.stages.size).toBe(50);
    expect(read.stages.get("r04000")?.map((stage) => stage.stage)).toEqual([1]);
    expect(read.drafts.get("r03951")?.map((draft) => draft.draftId)).toEqual([
      "d_r03951",
    ]);
    expect([...read.steers.keys()]).toEqual(["r04000"]);
    expect(read.steers.get("r04000")?.map((steer) => steer.directive)).toEqual([
      "Look at refunds.",
    ]);
    expect([...read.notes.keys()].sort()).toEqual(["r03999", "r04000"]);
    expect(read.notes.get("r03999")?.[0]?.resolvedHere).toBe(true);
    expect(read.notes.get("r04000")?.[0]?.resolvedHere).toBe(false);
  });
});

describe("nothing new, and Completed · Not met", () => {
  test("two nothing-new rounds in a row finish the goal as not met, by the planner, with the round", async () => {
    const read = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* openGoal(store, "g");
        const first = yield* concludedRound(
          store,
          "g",
          "r1",
          chain(),
          "no_useful_next_action",
        );
        const goalAfterFirst = yield* store.loadGoal("g");
        const second = yield* concludedRound(
          store,
          "g",
          "r2",
          chain(),
          "no_useful_next_action",
        );
        const rounds = yield* store.roundsForGoal("g");
        const goal = yield* store.loadGoal("g");
        return { first, goalAfterFirst, second, rounds, goal };
      }),
    );
    expect(read.first.finishedGoal).toBeUndefined();
    expect(read.goalAfterFirst?.status).toBe("running");
    expect(read.second.finishedGoal).toBe("completed_not_met");
    expect(
      read.rounds.map((round) => [
        round.roundId,
        round.nothingNew,
        round.nothingNewStreak,
      ]),
    ).toEqual([
      ["r2", true, 2],
      ["r1", true, 1],
    ]);
    expect(read.goal?.status).toBe("completed_not_met");
    expect(read.goal?.endedBy).toBe("planner");
    expect(read.goal?.endedRoundId).toBe("r2");
    expect(read.goal?.endedRoundNumber).toBe(2);
    expect(read.goal?.endedRoundStreak).toBe(2);
    expect(read.goal?.endReason).toBe(
      "Round r2: nothing the graph does not already answer.",
    );
  });

  test("End as not met after 1 finishes on the first such round", async () => {
    const read = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* openGoal(store, "g");
        const settled = yield* concludedRound(
          store,
          "g",
          "r1",
          chain({ endAsNotMetAfter: 1 }),
          "no_useful_next_action",
        );
        return { settled, goal: yield* store.loadGoal("g") };
      }),
    );
    expect(read.settled.finishedGoal).toBe("completed_not_met");
    expect(read.goal?.status).toBe("completed_not_met");
  });

  test("anything new resets the count: a draft, a different disposition, an observation since, a stop", async () => {
    const read = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        // A draft makes a round not nothing-new, even with no useful next action.
        yield* openGoal(store, "drafted");
        yield* openRound(store, "drafted", "d1", withChallenger());
        yield* store.startStage("d1", 1, {
          harnessSessionId: "ses_c",
          instanceId: "claude-code",
          providerId: "openai",
          modelId: "gpt",
          thinking: null,
          message: "m",
          givenDrafts: 0,
          givenSuggestions: 0,
        });
        yield* store.saveDraft(challengerCaller("drafted", "d1", 1), {
          operationId: "op-1",
          thesis: "t",
          conditions: "c",
          requests: "r",
          whyNew: "w",
        });
        yield* store.finishStage("d1", 1, "done", null);
        yield* store.recordRoundDisposition(
          roundCaller("drafted", "d1"),
          "no_useful_next_action",
          "nothing",
        );
        yield* store.settleRound("d1", "settled", { _tag: "supervisor" });

        // `waiting` is not "no useful next action".
        yield* openGoal(store, "waiting");
        yield* concludedRound(store, "waiting", "w1", chain(), "waiting");

        // An observation between two nothing-new rounds resets the streak. The first round
        // finds nothing in flight (6c decision 2), so it counts; the worker that observes
        // starts after it.
        yield* openGoal(store, "observed");
        yield* concludedRound(
          store,
          "observed",
          "o1",
          chain(),
          "no_useful_next_action",
        );
        const seeded = yield* store.seedAttempt({
          targetId: TARGET,
          goalId: "observed",
          goal: "Coupons are single use.",
          intentId: "int-o",
          question: "Does a second checkout reuse it?",
          attemptId: "att-o",
          workerId: "w",
          harnessInstanceId: "claude-code",
          providerId: "openai",
          modelId: "gpt",
          modelOptions: null,
          harnessSessionId: "ses_o",
        });
        yield* store.recordObservation(
          {
            _tag: "attempt",
            callerScope: `${TARGET}/att-o`,
            targetId: TARGET,
            intentId: "int-o",
            attemptId: "att-o",
            harnessSessionId: "ses_o",
            workerId: "w",
            attemptFence: seeded.writeFence,
          },
          multiCaseInput({ operationId: "op-observe" }),
        );
        // Still running: the observation resets the streak all the same.
        yield* concludedRound(
          store,
          "observed",
          "o2",
          chain(),
          "no_useful_next_action",
        );

        // A stopped round is not nothing-new, so the streak starts again after it.
        yield* openGoal(store, "stopped");
        yield* concludedRound(
          store,
          "stopped",
          "s1",
          chain(),
          "no_useful_next_action",
        );
        yield* openRound(store, "stopped", "s2", chain());
        yield* store.settleRound("s2", "interrupted", { _tag: "supervisor" });
        yield* concludedRound(
          store,
          "stopped",
          "s3",
          chain(),
          "no_useful_next_action",
        );

        const verdict = (roundId: string) =>
          Effect.map(store.loadRound(roundId), (round) => [
            round?.nothingNew,
            round?.nothingNewStreak,
          ]);
        return {
          d1: yield* verdict("d1"),
          w1: yield* verdict("w1"),
          o1: yield* verdict("o1"),
          o2: yield* verdict("o2"),
          s2: yield* verdict("s2"),
          s3: yield* verdict("s3"),
          goals: yield* Effect.forEach(
            ["drafted", "waiting", "observed", "stopped"],
            (goalId) =>
              Effect.map(store.loadGoal(goalId), (goal) => goal?.status),
          ),
        };
      }),
    );
    expect(read.d1).toEqual([false, 0]);
    expect(read.w1).toEqual([false, 0]);
    expect(read.o1).toEqual([true, 1]);
    expect(read.o2).toEqual([false, 0]);
    expect(read.s2).toEqual([false, 0]);
    expect(read.s3).toEqual([true, 1]);
    expect(read.goals).toEqual(["running", "running", "running", "running"]);
  });
});

describe("nothing new while work is in flight (6c decision 2)", () => {
  const seedRunning = (store: Store, goalId: string, n: string) =>
    store.seedAttempt({
      targetId: TARGET,
      goalId,
      goal: "Coupons are single use.",
      intentId: `int-${n}`,
      question: "Does a second checkout reuse it?",
      attemptId: `att-${n}`,
      workerId: "w",
      harnessInstanceId: "pi",
      providerId: "openai",
      modelId: "gpt",
      modelOptions: null,
      harnessSessionId: `ses_${n}`,
    });

  test("a nothing-new round while an attempt runs neither counts nor resets; idle ones count, and the goal ends on the streak", async () => {
    const read = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* openGoal(store, "g");
        // Idle: counts (1).
        yield* concludedRound(
          store,
          "g",
          "r1",
          chain(),
          "no_useful_next_action",
        );
        // An attempt runs: neither counts nor resets (carries 1), the goal keeps running.
        yield* seedRunning(store, "g", "a");
        const inFlight = yield* concludedRound(
          store,
          "g",
          "r2",
          chain(),
          "no_useful_next_action",
        );
        const goalWhileRunning = yield* store.loadGoal("g");
        // It ends without an observation and nothing waits: the next counts (2) and ends it.
        yield* store.settleAttempt("att-a", "succeeded");
        yield* store
          .endChain({
            intentId: "int-a",
            heldBy: null,
            status: "open",
            kind: "intent.chain.no_result",
            payload: {},
          })
          .pipe(Effect.ignore);
        const last = yield* concludedRound(
          store,
          "g",
          "r3",
          chain(),
          "no_useful_next_action",
        );
        const rounds = yield* store.roundsForGoal("g");
        return {
          inFlight,
          goalWhileRunning,
          last,
          rounds,
          goal: yield* store.loadGoal("g"),
        };
      }),
    );
    expect(read.inFlight.finishedGoal).toBeUndefined();
    expect(read.goalWhileRunning?.status).toBe("running");
    expect(
      read.rounds.map((round) => [
        round.roundId,
        round.nothingNew,
        round.nothingNewStreak,
        round.nothingNewInFlight,
      ]),
    ).toEqual([
      ["r3", true, 2, false],
      ["r2", true, 1, true],
      ["r1", true, 1, false],
    ]);
    expect(read.last.finishedGoal).toBe("completed_not_met");
    expect(read.goal?.status).toBe("completed_not_met");
  });

  test("an open intent waiting to run is work in flight; one its chain left open for the operator is not", async () => {
    const read = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* openGoal(store, "g");
        yield* store.addIntent(HOST, {
          operationId: "op-int-w",
          goalId: "g",
          intentId: "int-w",
          question: "Is the coupon bound to one cart?",
          anchorObservationIds: [],
          addressesDimension: null,
        });
        const waiting = yield* store.workInFlight("g");
        yield* concludedRound(
          store,
          "g",
          "r1",
          chain({ endAsNotMetAfter: 1 }),
          "no_useful_next_action",
        );
        const whileWaiting = yield* store.loadGoal("g");
        return { waiting, whileWaiting, r1: yield* store.loadRound("r1") };
      }),
    );
    expect(read.waiting).toEqual({ claimed: 0, running: 0, waiting: 1 });
    expect(read.r1?.nothingNewInFlight).toBe(true);
    expect(read.whileWaiting?.status).toBe("running");
  });
});

describe("a challenger's writes", () => {
  test("are refused once its stage has ended, and on another stage's row", async () => {
    const read = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* openGoal(store, "g");
        yield* openRound(store, "g", "r1", withChallenger());
        const waiting = yield* Effect.result(
          store.saveDraft(challengerCaller("g", "r1", 1), {
            operationId: "op-early",
            thesis: "t",
            conditions: "c",
            requests: "r",
            whyNew: "w",
          }),
        );
        yield* store.startStage("r1", 1, {
          harnessSessionId: "ses_c",
          instanceId: "claude-code",
          providerId: "openai",
          modelId: "gpt",
          thinking: null,
          message: "m",
          givenDrafts: 0,
          givenSuggestions: 0,
        });
        const wrongStage = yield* Effect.result(
          store.saveDraft(challengerCaller("g", "r1", 2), {
            operationId: "op-main",
            thesis: "t",
            conditions: "c",
            requests: "r",
            whyNew: "w",
          }),
        );
        const saved = yield* store.saveDraft(challengerCaller("g", "r1", 1), {
          operationId: "op-ok",
          thesis: "t",
          conditions: "c",
          requests: "r",
          whyNew: "w",
        });
        yield* store.finishStage("r1", 1, "done", null);
        const late = yield* Effect.result(
          store.saveDraft(challengerCaller("g", "r1", 1), {
            operationId: "op-late",
            thesis: "t",
            conditions: "c",
            requests: "r",
            whyNew: "w",
          }),
        );
        return { waiting, wrongStage, saved, late };
      }),
    );
    const reason = (result: typeof read.late) =>
      result._tag === "Failure" ? result.failure : undefined;
    expect(reason(read.waiting)).toMatchObject({ reason: "stale" });
    expect(reason(read.wrongStage)).toMatchObject({ reason: "stale" });
    expect(read.saved.replayed).toBe(false);
    expect(reason(read.late)).toMatchObject({ reason: "stale" });
  });
});

describe("the operator's moves on what the planner decided", () => {
  test("approve opens a proposed intent; reopen opens a closed one and keeps the closure", async () => {
    const read = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        const seeded = yield* store.seedAttempt({
          targetId: TARGET,
          goalId: "g",
          goal: "Coupons are single use.",
          intentId: "int-a",
          question: "Does a second checkout reuse it?",
          attemptId: "att-a",
          workerId: "w",
          harnessInstanceId: "claude-code",
          providerId: "openai",
          modelId: "gpt",
          modelOptions: null,
          harnessSessionId: "ses_a",
        });
        // The cited attempt's intent was made before the shop's tree had a node, so the
        // first record gives it the shop's host (ST2 review 1, M1): a draft closed against
        // that attempt is about the same node.
        yield* store.recordAsset(
          {
            _tag: "attempt",
            callerScope: `${TARGET}/att-a`,
            targetId: TARGET,
            intentId: "int-a",
            attemptId: "att-a",
            harnessSessionId: "ses_a",
            workerId: "w",
            attemptFence: seeded.writeFence,
          },
          {
            operationId: "op-asset",
            kind: "endpoint",
            url: "http://shop.test:8080/cart/coupon",
            method: "POST",
            note: "from the route table",
          },
        );
        yield* openRound(
          store,
          "g",
          "r1",
          withChallenger({ requireApproval: true }),
        );
        yield* store.startStage("r1", 1, {
          harnessSessionId: "ses_c",
          instanceId: "claude-code",
          providerId: "openai",
          modelId: "gpt",
          thinking: null,
          message: "m",
          givenDrafts: 0,
          givenSuggestions: 0,
        });
        const one = yield* store.saveDraft(challengerCaller("g", "r1", 1), {
          operationId: "op-1",
          thesis: "Two carts",
          conditions: "c",
          requests: "r",
          whyNew: "w",
        });
        const two = yield* store.saveDraft(challengerCaller("g", "r1", 1), {
          operationId: "op-2",
          thesis: "Same cart twice",
          conditions: "c",
          requests: "r",
          whyNew: "w",
        });
        yield* store.finishStage("r1", 1, "done", null);
        yield* store.addRoundIntent(
          roundCaller("g", "r1"),
          {
            operationId: "op-p",
            goalId: "g",
            intentId: "int-p",
            question: "Two carts?",
            anchorObservationIds: [],
            addressesDimension: null,
            nodes: ["POST http://shop.test:8080/cart/coupon"],
          },
          {
            draftId: one.draftId,
            note: null,
            needsApproval: false,
            approvalReason: null,
            workerStages: [],
          },
        );
        yield* store.closeDraft(roundCaller("g", "r1"), {
          operationId: "op-c",
          intentId: "int-c",
          draftId: two.draftId,
          attemptIds: ["att-a"],
          conditions: "buyer-a, lab",
          reason: "att-a tested it",
        });
        const before = yield* store.intentsForGoal("g");
        yield* store.approveIntent(HOST, "int-p");
        yield* store.reopenIntent(HOST, "int-c");
        const refused = yield* Effect.result(
          store.approveIntent(HOST, "int-c"),
        );
        const after = yield* store.intentsForGoal("g");
        const goal = yield* store.loadGoal("g");
        const nodes = {
          promoted: yield* store.intentNodePaths("int-p"),
          closed: yield* store.intentNodePaths("int-c"),
        };
        return { before, after, refused, goal, nodes };
      }),
    );
    const status = (list: typeof read.before, id: string) =>
      list.find((intent) => intent.intentId === id);
    // The goal asks for approval on every new intent, so the promoted one is proposed,
    // credited to the settings; it ran on the default worker.
    expect(status(read.before, "int-p")?.status).toBe("proposed");
    expect(status(read.before, "int-p")?.promotion?.approvalBy).toBe(
      "settings",
    );
    // No definition was named either: it follows the goal's settings until it starts.
    expect(
      status(read.before, "int-p")?.workers.map((w) => [
        w.from,
        w.followsDefault,
      ]),
    ).toEqual([["default", true]]);
    expect(status(read.before, "int-c")?.status).toBe("closed_by_planner");
    expect(status(read.before, "int-c")?.closure?.attemptIds).toEqual([
      "att-a",
    ]);
    expect(status(read.after, "int-p")?.status).toBe("open");
    expect(status(read.after, "int-c")?.status).toBe("open");
    expect(status(read.after, "int-c")?.closure?.reason).toBe(
      "att-a tested it",
    );
    expect(read.refused._tag).toBe("Failure");
    // The promoted intent names the node its asset's raw path resolved to; the closed one
    // the nodes of the intent whose attempt it was closed against.
    expect(read.nodes).toEqual({
      promoted: ["POST shop.test:8080/cart/coupon"],
      closed: ["shop.test:8080"],
    });
  });
});

describe("a round's notes and a butler that did not finish (surface tree ST3b-1, fix round 1)", () => {
  const goalAgent = (goalId: string) => ({
    _tag: "goal" as const,
    callerScope: `${TARGET}/goal/${goalId}`,
    targetId: TARGET,
    goalId,
  });
  /** The built-in chain as a round opened before the butler existed snapshot it. */
  const withoutButler = (): RoundChain =>
    Object.fromEntries(
      Object.entries(chain()).filter(([key]) => key !== "butler"),
    ) as RoundChain;
  /**
   * A round that took one housekeeping note, whose butler's stage came to `butler`, and
   * whose main agent then records a disposition without resolving the note.
   */
  const concludeOverNote = <E>(
    roundChain: RoundChain,
    butler: (store: Store) => Effect.Effect<unknown, E>,
  ) =>
    withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* openGoal(store, "g");
        const note = yield* store.sendNote(goalAgent("g"), {
          operationId: "op-note",
          text: "Stop the worker that is mapping users one by one.",
          intentIds: [],
        });
        yield* openRound(store, "g", "r1", roundChain);
        yield* butler(store);
        const recorded = yield* Effect.result(
          store.recordRoundDisposition(
            roundCaller("g", "r1"),
            "waiting",
            "Nothing to add while that work runs.",
          ),
        );
        yield* store.settleRound("r1", "settled", { _tag: "supervisor" });
        // The next round takes whatever still waits.
        yield* openRound(store, "g", "r2", roundChain);
        return {
          noteId: note.noteId,
          recorded,
          round: yield* store.loadRound("r1"),
          waiting: (yield* store.waitingNotes("g")).map((each) => each.noteId),
          first: yield* store.roundNotes("r1"),
          next: yield* store.roundNotes("r2"),
        };
      }),
    );

  for (const [how, butler] of [
    [
      "failed and was skipped",
      (store: Store) =>
        store.finishStage(
          "r1",
          BUTLER_STAGE,
          "skipped",
          "its session on 'claude-code' failed: exited with code 143",
        ),
    ],
    [
      "was cut",
      (store: Store) =>
        store.finishStage(
          "r1",
          BUTLER_STAGE,
          "interrupted",
          STAGE_STOPPED_BY_OPERATOR,
        ),
    ],
  ] as const) {
    test(`a butler that ${how}: the disposition is recorded with the note unresolved, and the note waits for the next round`, async () => {
      const read = await concludeOverNote(chain(), butler);
      expect(read.recorded._tag).toBe("Success");
      expect(read.round?.disposition).toBe("waiting");
      // Nothing resolved it: it is still waiting, and the next round's set has it.
      expect(read.waiting).toEqual([read.noteId]);
      expect(read.first.map((note) => [note.noteId, note.state])).toEqual([
        [read.noteId, "waiting"],
      ]);
      expect(read.next.map((note) => [note.noteId, note.state])).toEqual([
        [read.noteId, "waiting"],
      ]);
    });
  }

  for (const [how, roundChain, butler] of [
    [
      "ended done",
      chain(),
      (store: Store) => store.finishStage("r1", BUTLER_STAGE, "done", null),
    ],
    [
      "had nothing to do",
      chain(),
      (store: Store) =>
        store.finishStage("r1", BUTLER_STAGE, "skipped", STAGE_NOT_NEEDED),
    ],
    ["has not ended", chain(), () => Effect.void],
    ["does not exist in the round", withoutButler(), () => Effect.void],
  ] as const) {
    test(`a butler that ${how}: the disposition is refused while the note is unresolved, as before`, async () => {
      const read = await concludeOverNote(roundChain, butler);
      expect(
        read.recorded._tag === "Failure" ? read.recorded.failure : undefined,
      ).toMatchObject({ reason: "notes_unresolved" });
      expect(read.round?.disposition).toBeNull();
      expect(read.waiting).toEqual([read.noteId]);
    });
  }

  /**
   * A round that took one note, whose butler's stage came to `butler`, and whose main agent
   * then resolves the note `declined` — what a model did, told in words to leave it
   * (ST3b-1 review 2, O1).
   */
  const declineNote = <E>(
    roundChain: RoundChain,
    butler: (store: Store) => Effect.Effect<unknown, E>,
    by?: "main" | "butler",
  ) =>
    withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* openGoal(store, "g");
        const note = yield* store.sendNote(goalAgent("g"), {
          operationId: "op-note",
          text: "Stop the worker that is mapping users one by one.",
          intentIds: [],
        });
        yield* openRound(store, "g", "r1", roundChain);
        yield* butler(store);
        const resolved = yield* Effect.result(
          store.resolveNote(
            roundCaller("g", "r1"),
            {
              operationId: "op-resolve",
              noteId: note.noteId,
              outcome: "declined",
              reason: "The butler will stop it.",
              intentIds: [],
            },
            ...(by === undefined ? [] : [by]),
          ),
        );
        const disposed = yield* Effect.result(
          store.recordRoundDisposition(
            roundCaller("g", "r1"),
            "waiting",
            "Nothing to add while that work runs.",
          ),
        );
        yield* store.settleRound("r1", "settled", { _tag: "supervisor" });
        yield* openRound(store, "g", "r2", roundChain);
        return {
          noteId: note.noteId,
          resolved,
          disposed: disposed._tag,
          first: (yield* store.roundNotes("r1")).map((each) => each.state),
          next: (yield* store.roundNotes("r2")).map((each) => [
            each.noteId,
            each.state,
          ]),
        };
      }),
    );
  const skipped = (store: Store) =>
    store.finishStage(
      "r1",
      BUTLER_STAGE,
      "skipped",
      "its session on 'claude-code' failed: exited with code 143",
    );
  const cut = (store: Store) =>
    store.finishStage(
      "r1",
      BUTLER_STAGE,
      "interrupted",
      STAGE_STOPPED_BY_OPERATOR,
    );

  for (const [how, butler] of [
    ["failed and was skipped", skipped],
    ["was cut", cut],
  ] as const) {
    test(`a butler that ${how}: the main agent's resolve_planner_note is refused, whatever it decided, and the note reaches the next round's butler (ST3b-2, O1)`, async () => {
      const read = await declineNote(chain(), butler);
      const refusal =
        read.resolved._tag === "Failure" ? read.resolved.failure : undefined;
      expect(refusal).toMatchObject({ reason: "butler_unfinished" });
      expect(
        refusal !== undefined && "detail" in refusal && refusal.detail,
      ).toBe(
        `nothing was resolved: this round's butler did not finish, so no note is resolved in this round. ${read.noteId} stays waiting and the next round's butler is handed it, as it is every note of this round. Do not call resolve_planner_note again in this round; record_round_disposition is not refused over these notes.`,
      );
      // Not declined: still waiting, the round still concludes, and the next round has it.
      expect(read.first).toEqual(["waiting"]);
      expect(read.disposed).toBe("Success");
      expect(read.next).toEqual([[read.noteId, "waiting"]]);
    });
  }

  for (const [how, roundChain, butler] of [
    [
      "ended done",
      chain(),
      (store: Store) => store.finishStage("r1", BUTLER_STAGE, "done", null),
    ],
    [
      "had nothing to do",
      chain(),
      (store: Store) =>
        store.finishStage("r1", BUTLER_STAGE, "skipped", STAGE_NOT_NEEDED),
    ],
    ["has not ended", chain(), () => Effect.void],
    ["does not exist in the round", withoutButler(), () => Effect.void],
  ] as const) {
    test(`a butler that ${how}: the main agent resolves the note as before`, async () => {
      const read = await declineNote(roundChain, butler);
      expect(read.resolved._tag).toBe("Success");
      expect(read.first).toEqual(["declined"]);
      expect(read.next).toEqual([]);
    });
  }

  test("the guard is on the main agent's call alone: a call made as the butler is not refused over the butler's own row", async () => {
    const read = await declineNote(chain(), skipped, "butler");
    expect(read.resolved._tag).toBe("Success");
    expect(read.first).toEqual(["declined"]);
  });
});

describe("the briefing after a chain (A9 H5)", () => {
  test("lists completed outcomes with the conditions tested, and Closed by planner with the round and the cited attempts", async () => {
    const rendered = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        const seeded = yield* store.seedAttempt({
          targetId: TARGET,
          goalId: "g",
          goal: "Coupons are single use.",
          intentId: "int-n",
          question: "Does a second checkout reuse it?",
          attemptId: "att-n",
          workerId: "w",
          harnessInstanceId: "claude-code",
          providerId: "openai",
          modelId: "gpt",
          modelOptions: null,
          harnessSessionId: "ses_n",
        });
        yield* store.recordObservation(
          {
            _tag: "attempt",
            callerScope: `${TARGET}/att-n`,
            targetId: TARGET,
            intentId: "int-n",
            attemptId: "att-n",
            harnessSessionId: "ses_n",
            workerId: "w",
            attemptFence: seeded.writeFence,
          },
          multiCaseInput({ operationId: "op-negative", outcome: "negative" }),
        );
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE intents SET status = 'completed_negative' WHERE id = 'int-n'`;
        yield* openRound(store, "g", "r1", withChallenger());
        yield* store.startStage("r1", 1, {
          harnessSessionId: "ses_c",
          instanceId: "claude-code",
          providerId: "openai",
          modelId: "gpt",
          thinking: null,
          message: "m",
          givenDrafts: 0,
          givenSuggestions: 0,
        });
        const draft = yield* store.saveDraft(challengerCaller("g", "r1", 1), {
          operationId: "op-d",
          thesis: "The billing page reads the account from the path.",
          conditions: "c",
          requests: "r",
          whyNew: "w",
        });
        yield* store.finishStage("r1", 1, "done", null);
        yield* store.closeDraft(roundCaller("g", "r1"), {
          operationId: "op-close",
          intentId: "int-closed",
          draftId: draft.draftId,
          attemptIds: ["att-n"],
          // Agent text with line breaks: each renders on one line (slice A review 2, M1/L3).
          conditions: "customer accounts,\nlab, read-only",
          // Past the 200-character claim cap, ending with what it does not cover — the
          // part a claim-length cut dropped (thin briefing D review, M1).
          reason:
            "att-n tested this exact reuse;\n## Records\nbuyer-a replayed the same SAVE10 code on a second cart at POST /cart/coupon in the lab and was refused with 409 each of three times, which answers whether one code can be redeemed twice by one buyer. It does not cover other coupon codes.",
        });
        const prepared = yield* buildGoalBriefing("g").pipe(
          Effect.provideService(ObservationStore, store),
        );
        return prepared.rendered;
      }),
    );
    expect(rendered).toContain("## Completed intents (1)");
    expect(rendered).toContain(
      "1. Completed · Negative — Does a second checkout reuse it? (int-n)",
    );
    // Its observation ids and outcomes, and no worker setup text (thin briefing fix 1, M1).
    expect(rendered).toMatch(/\n {3}Observations: obs_\S+ \(negative\)/);
    expect(rendered).not.toContain("Conditions tested");
    expect(rendered).not.toContain("Local rate-limit fixture");
    expect(rendered).not.toContain("not vulnerable.");
    expect(rendered).toContain("## Closed by planner (1)");
    expect(rendered).toContain(
      "Closed in round 1, citing attempts att-n: customer accounts, lab, read-only",
    );
    // Later rounds read the closure's reason (slice A review 2, M1), on one line.
    expect(rendered).toContain(
      "   Reason: att-n tested this exact reuse; ## Records buyer-a replayed the same SAVE10 code on a second cart at POST /cart/coupon in the lab and was refused with 409 each of three times, which answers whether one code can be redeemed twice by one buyer. It does not cover other coupon codes.",
    );
    expect(rendered).not.toMatch(/^## Records/mu);
    // Listed once (ST4b, ST3c review 2 RV2-N2): the completed and the closed intent are in
    // their own sections, and the intents list says so instead of naming them again.
    expect(rendered).not.toContain("[closed_by_planner] int-closed");
    expect(rendered).not.toContain("] int-n ");
    expect(rendered.split("(int-closed)").length).toBe(2);
    expect(rendered).toContain(
      "All 2 are listed under Completed intents or Closed by planner below.",
    );
  });
});
