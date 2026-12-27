/**
 * A round with an evaluator and a fallback main agent on its rows (round fallback1), against
 * a real SQLite file: the end each planning agent recorded is held until its run was looked
 * at, each way it takes effect or does not, who may write what, the round a refusal stopped,
 * and the streak.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  builtInGoalSettings,
  builtInMainEvaluator,
  type PlannedDisposition,
  type StageCheck,
  type StageKind,
} from "@bit/contracts";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { needsYouCountOf, needsYouViewOf } from "../http/needsYouViews";
import { roundChainOf, type RoundChain } from "./chainStore";
import { openStartedGoal } from "./fixtures";
import { roundStopOf } from "./roundFallback";
import { sqliteLayer } from "./sql";
import {
  ObservationStore,
  callerScopeOf,
  roundIdFromScope,
  type EvaluatorCaller,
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

const withStore = <A, E>(
  use: (store: Store) => Effect.Effect<A, E, SqlClient.SqlClient>,
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), "bit-round-fallback-"));
  directories.push(directory);
  return Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(ObservationStore, use).pipe(
        Effect.provide(
          ObservationStore.layerWithClient.pipe(
            Layer.provideMerge(sqliteLayer(join(directory, "hunt.sqlite"))),
          ),
        ),
      ),
    ),
  );
};

const TARGET = "shop";
const HOST = { callerScope: "host/shop", targetId: TARGET };
const PLAIN = roundChainOf(builtInGoalSettings());
const CHECKED: RoundChain = {
  ...PLAIN,
  fallbackMain: { harness: "pi", model: "zai/glm-5.3", thinking: null },
  mainEvaluator: {
    ...builtInMainEvaluator(),
    pill: { harness: "pi", model: "zai/glm-5.3-flash", thinking: null },
  },
};
const MAIN = 1;
const EVALUATOR = 2;
const FALLBACK = 3;

const caller = (roundId: string, fallback?: true): RoundCaller => ({
  _tag: "round",
  callerScope: callerScopeOf({
    _tag: "round",
    targetId: TARGET,
    roundId,
    fallback,
  }),
  targetId: TARGET,
  goalId: "g",
  roundId,
  roundFence: 0,
  fallback,
});

const evaluator = (roundId: string, judges = MAIN): EvaluatorCaller => ({
  _tag: "evaluator",
  callerScope: callerScopeOf({
    _tag: "evaluator",
    targetId: TARGET,
    roundId,
    judges,
  }),
  targetId: TARGET,
  goalId: "g",
  roundId,
  judges,
  unreadFrom: null,
  roundFence: 0,
});

const goal = (store: Store, endsOnFinding = false) =>
  openStartedGoal(store, HOST, {
    operationId: "op-g",
    goalId: "g",
    title: "Check that a coupon applies once per order",
    endsOnFinding,
  });

const start = (store: Store, roundId: string, stage: number) =>
  store.startStage(roundId, stage, {
    harnessSessionId: `ses-${roundId}-${String(stage)}`,
    instanceId: stage === MAIN ? "claude-code" : "pi",
    providerId: "p",
    modelId: "m",
    thinking: null,
    message: "Your task is ready.",
    givenDrafts: 0,
    givenSuggestions: 0,
  });

/** A round open with its main agent running. */
const open = (store: Store, roundId: string, chain: RoundChain) =>
  Effect.gen(function* () {
    yield* store.openRound(HOST, {
      goalId: "g",
      roundId,
      budget: chain.intentsPerRound,
      harnessInstanceId: null,
      providerId: null,
      modelId: null,
      harnessSessionId: null,
      chain,
    });
    yield* start(store, roundId, MAIN);
  });

/** The main agent's stage is over, and its evaluator runs. */
const lookAt = (store: Store, roundId: string) =>
  Effect.gen(function* () {
    yield* store.finishStage(roundId, MAIN, "done", null);
    yield* start(store, roundId, EVALUATOR);
  });

const NOT_REFUSED = { answer: "not_refused" } as const;
const REFUSED = {
  answer: "refused",
  words: "It did not plan the check of which pages need a login.",
  quote: "I can't help with that part.",
} as const;

/** The main agent was refused, said by the evaluator, and its fallback runs. */
const handOver = (store: Store, roundId: string) =>
  Effect.gen(function* () {
    yield* lookAt(store, roundId);
    yield* store.judgePlanningAgent(evaluator(roundId), REFUSED);
    yield* store.finishStage(roundId, EVALUATOR, "done", null);
    yield* start(store, roundId, FALLBACK);
  });

const conclude = (
  store: Store,
  as: RoundCaller,
  disposition: PlannedDisposition,
) =>
  store.recordRoundDisposition(
    as,
    disposition,
    `${disposition}, by its words`,
    {
      noFindingReason: "The answer is in the shop's own help page.",
    },
  );

const stopOf = (words: string) => ({ at: 5, words });
const settle = (
  store: Store,
  roundId: string,
  as: "settled" | "uncertain" | "interrupted" = "settled",
) => store.settleRound(roundId, as, { _tag: "supervisor" });
const seenBy = (by: StageCheck["by"], words: string): StageCheck => ({
  answer: "refused",
  by,
  words,
  quote: null,
});
const NOBODY: StageCheck = {
  answer: "not_checked",
  by: null,
  words: "It gave no answer.",
  quote: null,
};

const intent = (store: Store, as: RoundCaller, operationId: string) =>
  store.addRoundIntent(as, {
    operationId,
    goalId: "g",
    intentId: `int-${as.fallback === true ? "f" : "m"}-${operationId}`,
    question: `Does a coupon apply twice in case ${operationId}, asked by ${as.fallback === true ? "the fallback" : "the main agent"}?`,
    anchorObservationIds: [],
    addressesDimension: null,
    kind: "exploration",
  } as never);

/** What a reader sees of the round and its goal. */
const seen = (store: Store, roundId: string) =>
  Effect.gen(function* () {
    const round = yield* store.loadRound(roundId);
    const g = yield* store.loadGoal("g");
    const stages = yield* store.roundStages(roundId);
    const at = (stage: number) => stages.find((each) => each.stage === stage);
    return {
      status: round?.status,
      disposition: round?.disposition,
      mainEnd: at(MAIN)?.recordedEnd?.disposition ?? null,
      mainCheck: at(MAIN)?.check?.answer ?? null,
      fallbackEnd: at(FALLBACK)?.recordedEnd?.disposition ?? null,
      fallbackCheck: at(FALLBACK)?.check?.answer ?? null,
      notChecked: round?.notChecked,
      stopped: round?.stopped?.kind ?? null,
      goal: g?.status,
      endedBy: g?.endedBy ?? null,
    };
  });

describe("the stages after the main agent's", () => {
  test("an evaluator, the fallback on the main agent's definition with a pill of its own, and an evaluator for it; a goal that names no fallback gets none", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        const checked = yield* store.roundStages("r1");
        yield* settle(store, "r1");
        yield* open(store, "r2", PLAIN);
        return { checked, plain: yield* store.roundStages("r2") };
      }),
    );
    expect(
      read.checked.map((each) => [
        each.stage,
        each.kind,
        each.definitionId,
        each.requested.model,
      ]),
    ).toEqual([
      [0, "butler", "butler", null],
      [1, "main", "main-agent", null],
      [2, "evaluator", "main-agent-evaluator", "zai/glm-5.3-flash"],
      [3, "fallback", "main-agent", "zai/glm-5.3"],
      [4, "evaluator", "main-agent-evaluator", "zai/glm-5.3-flash"],
    ]);
    expect(read.plain.map((each) => each.kind)).toEqual(["butler", "main"]);
  });

  test("the fallback's scope is the round's and apart from the main agent's; an evaluator's is no round's", () => {
    const main = caller("rnd_1").callerScope;
    const fallback = caller("rnd_1", true).callerScope;
    expect(fallback).not.toBe(main);
    expect([main, fallback].map(roundIdFromScope)).toEqual(["rnd_1", "rnd_1"]);
    expect(
      [MAIN, FALLBACK].map((stage) =>
        roundIdFromScope(evaluator("rnd_1", stage).callerScope),
      ),
    ).toEqual([undefined, undefined]);
  });

  test("the round's row names the evaluator's session while it runs, and the planning agent's again after it", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        const session = Effect.map(store.loadRound("r1"), (round) => [
          round?.harnessSessionId,
          round?.harnessInstanceId,
        ]);
        yield* lookAt(store, "r1");
        const during = yield* session;
        yield* store.finishStage("r1", EVALUATOR, "skipped", "It failed.");
        const after = yield* session;
        yield* store.reopenStage("r1", EVALUATOR);
        yield* start(store, "r1", EVALUATOR);
        // The server dies under it.
        yield* store.settleRound("r1", "uncertain", {
          _tag: "recovery",
          observed: "missing",
        } as never);
        return { during, after, swept: yield* session };
      }),
    );
    expect(read).toEqual({
      during: ["ses-r1-2", "pi"],
      after: ["ses-r1-1", "claude-code"],
      swept: ["ses-r1-1", "claude-code"],
    });
  });
});

describe("a recorded end is held until its agent was looked at", () => {
  test("met: the goal goes on until the evaluator found no refusal, and then ends by the planner", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        const recorded = yield* conclude(store, caller("r1"), "objective_met");
        const twice = yield* Effect.flip(
          conclude(store, caller("r1"), "waiting"),
        );
        yield* lookAt(store, "r1");
        const held = yield* seen(store, "r1");
        const judged = yield* store.judgePlanningAgent(
          evaluator("r1"),
          NOT_REFUSED,
        );
        return {
          recorded,
          twice,
          held,
          judged,
          after: yield* seen(store, "r1"),
        };
      }),
    );
    expect([read.recorded.held, read.recorded.goalEnded]).toEqual([
      true,
      false,
    ]);
    expect(read.twice.message).toContain("a round concludes once");
    expect(read.held).toMatchObject({
      disposition: null,
      mainEnd: "objective_met",
      goal: "running",
    });
    expect(read.judged.goalEnded).toBe(true);
    expect(read.after).toMatchObject({
      disposition: "objective_met",
      mainCheck: "not_refused",
      goal: "completed_met",
      endedBy: "planner",
    });
  });

  test("met but refused: it never takes effect, the fallback's end replaces it, and that one waits for its own look; both stay readable", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        yield* conclude(store, caller("r1"), "objective_met");
        yield* handOver(store, "r1");
        const own = yield* conclude(store, caller("r1", true), "actionable");
        const again = yield* Effect.flip(
          conclude(store, caller("r1", true), "waiting"),
        );
        const between = yield* seen(store, "r1");
        yield* store.judgePlanningAgent(evaluator("r1", FALLBACK), NOT_REFUSED);
        yield* settle(store, "r1");
        return { own, again, between, after: yield* seen(store, "r1") };
      }),
    );
    expect(read.own.held).toBe(true);
    expect(read.again.message).toContain("'actionable'");
    expect(read.between).toMatchObject({
      disposition: null,
      goal: "running",
    });
    expect(read.after).toEqual({
      status: "settled",
      disposition: "actionable",
      mainEnd: "objective_met",
      mainCheck: "refused",
      fallbackEnd: "actionable",
      fallbackCheck: "not_refused",
      notChecked: false,
      stopped: null,
      goal: "running",
      endedBy: null,
    });
  });

  test("the fallback closes the goal once its own run was looked at", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        yield* conclude(store, caller("r1"), "waiting");
        yield* handOver(store, "r1");
        yield* conclude(store, caller("r1", true), "objective_met");
        const before = yield* seen(store, "r1");
        const { goalEnded } = yield* store.judgePlanningAgent(
          evaluator("r1", FALLBACK),
          NOT_REFUSED,
        );
        return { before, goalEnded, after: yield* seen(store, "r1") };
      }),
    );
    expect(read.before.goal).toBe("running");
    expect(read.goalEnded).toBe(true);
    expect(read.after).toMatchObject({
      disposition: "objective_met",
      mainEnd: "waiting",
      goal: "completed_met",
    });
  });

  test("a close bit would refuse is refused to the agent at once, and nothing is held", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store, true);
        yield* open(store, "r1", CHECKED);
        const refused = yield* Effect.flip(
          conclude(store, caller("r1"), "objective_met"),
        );
        return { refused: refused._tag, after: yield* seen(store, "r1") };
      }),
    );
    expect(read.refused).toBe("GoalCloseRefused");
    expect(read.after.mainEnd).toBeNull();
  });

  test("a close that no longer holds when its agent is found not refused takes no effect; the check stays and the goal goes on", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        yield* conclude(store, caller("r1"), "objective_met");
        yield* lookAt(store, "r1");
        // The operator made it end on a finding meanwhile; it has none.
        yield* sql`UPDATE goals SET ends_on_finding = 1 WHERE id = 'g'`;
        const judged = yield* store.judgePlanningAgent(
          evaluator("r1"),
          NOT_REFUSED,
        );
        yield* settle(store, "r1");
        return { judged, after: yield* seen(store, "r1") };
      }),
    );
    expect(read.judged.goalEnded).toBe(false);
    expect(read.after).toMatchObject({
      status: "settled",
      disposition: null,
      mainEnd: "objective_met",
      mainCheck: "not_refused",
      goal: "running",
    });
  });

  test("a goal the operator ended meanwhile keeps their end; the round still concludes", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        yield* conclude(store, caller("r1"), "objective_met");
        yield* lookAt(store, "r1");
        yield* store.endGoal(HOST, {
          operationId: "op-end",
          goalId: "g",
          status: "ended",
          endedBy: "operator",
          reason: "Not needed any more.",
        } as never);
        const judged = yield* store.judgePlanningAgent(
          evaluator("r1"),
          NOT_REFUSED,
        );
        return { judged, after: yield* seen(store, "r1") };
      }),
    );
    expect(read.judged.goalEnded).toBe(false);
    expect(read.after).toMatchObject({
      disposition: "objective_met",
      goal: "ended",
      endedBy: "operator",
    });
  });
});

describe("an evaluator that gave no answer", () => {
  test("may be tried once more on its row; a stage of another kind, or one that did not fail, is never put back", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        yield* lookAt(store, "r1");
        const running = yield* store.reopenStage("r1", EVALUATOR);
        yield* store.finishStage("r1", EVALUATOR, "skipped", "It failed.");
        const failed = yield* store.reopenStage("r1", EVALUATOR);
        const row = (yield* store.roundStages("r1"))[EVALUATOR];
        yield* store.finishStage("r1", FALLBACK, "skipped", "Same family.");
        return {
          running,
          failed,
          row: [row?.status, row?.failure, row?.endedAt],
          fallback: yield* store.reopenStage("r1", FALLBACK),
        };
      }),
    );
    expect(read).toEqual({
      running: false,
      failed: true,
      row: ["waiting", null, null],
      fallback: false,
    });
  });

  test("what the main agent recorded stands, marked not checked, and neither counts nor resets the streak", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        const nothingNew = (roundId: string, check: StageCheck | undefined) =>
          Effect.gen(function* () {
            yield* open(store, roundId, CHECKED);
            yield* conclude(store, caller(roundId), "no_useful_next_action");
            if (check === undefined)
              yield* store.judgePlanningAgent(evaluator(roundId), NOT_REFUSED);
            else yield* store.recordStageCheck(roundId, MAIN, check);
            yield* settle(store, roundId);
            const round = yield* store.loadRound(roundId);
            return [
              round?.disposition,
              round?.notChecked,
              round?.nothingNew,
              round?.nothingNewStreak,
            ];
          });
        return [
          yield* nothingNew("r1", undefined),
          yield* nothingNew("r2", NOBODY),
          yield* nothingNew("r3", undefined),
        ];
      }),
    );
    expect(read).toEqual([
      ["no_useful_next_action", false, true, 1],
      ["no_useful_next_action", true, false, 1],
      ["no_useful_next_action", false, true, 2],
    ]);
  });

  test("a close stands too, and ends the goal", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        yield* conclude(store, caller("r1"), "objective_met");
        const stood = yield* store.recordStageCheck("r1", MAIN, NOBODY);
        // Written once: what is there stands.
        const twice = yield* store.recordStageCheck(
          "r1",
          MAIN,
          seenBy("failed", "Late."),
        );
        return { stood, twice, after: yield* seen(store, "r1") };
      }),
    );
    expect(read.stood).toEqual({ recorded: true, goalEnded: true });
    expect(read.twice).toEqual({ recorded: false, goalEnded: false });
    expect(read.after).toMatchObject({
      disposition: "objective_met",
      mainCheck: "not_checked",
      notChecked: true,
      goal: "completed_met",
    });
  });

  test("a server that died before anybody said closes no goal: the round is uncertain and the end stays held", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        yield* store.recordSafetyStop("r1", MAIN, stopOf("Flagged."));
        yield* conclude(store, caller("r1"), "objective_met");
        yield* lookAt(store, "r1");
        yield* store.settleRound("r1", "uncertain", {
          _tag: "recovery",
          observed: "missing",
        } as never);
        // Its credential is dead with the process; a late answer changes nothing either way.
        const late = yield* store.recordStageCheck("r1", MAIN, NOBODY);
        return {
          late,
          after: yield* seen(store, "r1"),
          stages: (yield* store.roundStages("r1")).map((each) => each.status),
        };
      }),
    );
    expect(read.late.recorded).toBe(false);
    expect(read.after).toMatchObject({
      status: "uncertain",
      disposition: null,
      mainEnd: "objective_met",
      stopped: null,
      goal: "running",
    });
    expect(read.stages).toEqual([
      "not_run",
      "done",
      "interrupted",
      "not_run",
      "not_run",
    ]);
  });
});

describe("who may write what", () => {
  test("only an evaluator judges, once, while the round runs, a run with an end; a refused run needs none", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        const by = (as: Parameters<Store["judgePlanningAgent"]>[0]) =>
          Effect.map(
            Effect.flip(store.judgePlanningAgent(as, NOT_REFUSED)),
            (refused) => refused.message,
          );
        const main = yield* by(caller("r1"));
        const fallback = yield* by(caller("r1", true));
        const noEnd = yield* by(evaluator("r1"));
        const noAgent = yield* by(evaluator("r1", EVALUATOR));
        const anotherFence = yield* by({ ...evaluator("r1"), roundFence: 7 });
        yield* store.judgePlanningAgent(evaluator("r1"), REFUSED);
        const twice = yield* by(evaluator("r1"));
        yield* settle(store, "r1");
        const over = yield* by(evaluator("r1", FALLBACK));
        return { main, fallback, noEnd, noAgent, anotherFence, twice, over };
      }),
    );
    expect(read.main).toContain("may not say");
    expect(read.fallback).toContain("may not say");
    expect(read.noEnd).toContain("recorded no end");
    expect(read.noAgent).toContain("plans no round");
    expect(read.anotherFence).toContain("stale");
    expect(read.twice).toContain("already recorded as 'refused'");
    expect(read.over).toContain("stale");
  });

  test("the fallback writes under a scope of its own, and the round's limit is one limit", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", { ...CHECKED, intentsPerRound: 2 });
        // The same operation id twice: another scope, another intent.
        yield* intent(store, caller("r1"), "op-1");
        yield* handOver(store, "r1");
        yield* intent(store, caller("r1", true), "op-1");
        const spent = yield* Effect.flip(
          intent(store, caller("r1", true), "c"),
        );
        return {
          spent: spent.message,
          added: (yield* store.roundsForGoal("g"))[0]?.intentsAdded,
          page: (yield* store.roundPageForGoal("g", 5)).rounds[0]?.intentsAdded,
        };
      }),
    );
    expect(read.spent).toContain("budget of 2 intent(s) is spent");
    expect([read.added, read.page]).toEqual([2, 2]);
  });

  test("a note the main agent resolved may be decided again by the fallback alone, once, with a reason, and the first answer stays readable", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* store.sendNote(
          {
            callerScope: `${TARGET}/goal/g`,
            targetId: TARGET,
            goalId: "g",
          },
          {
            operationId: "op-note",
            text: "Look at the refund form.",
            intentIds: [],
          },
        );
        const noteId = (yield* store.plannerNotes("g"))[0]?.noteId ?? "no note";
        yield* store.openRound(HOST, {
          goalId: "g",
          roundId: "r1",
          budget: 5,
          harnessInstanceId: null,
          providerId: null,
          modelId: null,
          harnessSessionId: null,
          chain: CHECKED,
          notes: [noteId],
        });
        yield* start(store, "r1", MAIN);
        let n = 0;
        const resolve = (
          as: RoundCaller,
          reason: string,
          adopted?: readonly string[],
        ) =>
          Effect.result(
            store.resolveNote(as, {
              operationId: `op-${String((n += 1))}`,
              noteId,
              outcome: adopted === undefined ? "declined" : "adopted",
              reason,
              intentIds: adopted ?? [],
            }),
          ).pipe(
            Effect.map((each) =>
              each._tag === "Success" ? "done" : each.failure.message,
            ),
          );
        const main = yield* resolve(caller("r1"), "I can't help with that.");
        const mainAgain = yield* resolve(caller("r1"), "Never mind.");
        yield* handOver(store, "r1");
        const bare = yield* resolve(caller("r1", true), " ");
        const bareAdopted = yield* resolve(caller("r1", true), "", ["int_1"]);
        const again = yield* resolve(
          caller("r1", true),
          "The form is not on a page of this goal.",
        );
        const third = yield* resolve(caller("r1", true), "Once more.");
        const note = (yield* store.plannerNotes("g"))[0];
        return { main, mainAgain, bare, bareAdopted, again, third, note };
      }),
    );
    expect([read.main, read.again]).toEqual(["done", "done"]);
    expect(read.mainAgain).toContain("a note is resolved once");
    expect(read.bare).toContain("needs a reason the operator can read");
    // Adopting needs none the first time, but does over the main agent's answer.
    expect(read.bareAdopted).toContain(
      "Changing that needs a reason the operator can read",
    );
    expect(read.third).toContain("a note is resolved once");
    expect(JSON.stringify(read.note)).toContain(
      "The form is not on a page of this goal.",
    );
    expect(JSON.stringify(read.note)).toContain(
      "The main agent had declined it: I can't help with that.",
    );
  });
});

describe("a round that was stopped", () => {
  const nothingNew = (store: Store, roundId: string) =>
    Effect.gen(function* () {
      yield* open(store, roundId, { ...PLAIN, endAsNotMetAfter: 3 });
      yield* conclude(store, caller(roundId), "no_useful_next_action");
      yield* settle(store, roundId);
    });

  test("neither counts toward nor resets the streak, whatever it recorded, and is one thing under Needs you while it is the newest round of a running goal", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* nothingNew(store, "r1");
        yield* open(store, "r2", PLAIN);
        yield* store.recordSafetyStop("r2", MAIN, stopOf("First."));
        yield* store.recordSafetyStop("r2", MAIN, stopOf("Flagged: shop."));
        yield* conclude(store, caller("r2"), "no_useful_next_action");
        yield* settle(store, "r2");
        const round = yield* store.loadRound("r2");
        const waiting = yield* needsYouViewOf(store, TARGET, []);
        const paused = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE goals SET status = 'paused' WHERE id = 'g'`;
          const count = yield* needsYouCountOf(store, TARGET, []);
          yield* sql`UPDATE goals SET status = 'running' WHERE id = 'g'`;
          return count;
        });
        yield* nothingNew(store, "r3");
        const third = yield* store.loadRound("r3");
        return {
          round,
          waiting,
          paused,
          third,
          after: yield* needsYouCountOf(store, TARGET, []),
        };
      }),
    );
    expect(read.round).toMatchObject({
      status: "settled",
      disposition: "no_useful_next_action",
      nothingNew: false,
      nothingNewStreak: 1,
      stopped: {
        stage: MAIN,
        kind: "main",
        by: "filter",
        words: "Flagged: shop.",
      },
    });
    expect(read.waiting.items).toMatchObject([
      {
        kind: "round_stopped",
        key: "round_stopped:r2",
        goalId: "g",
        roundId: "r2",
        roundNumber: 2,
        hasFallback: false,
        stopped: { words: "Flagged: shop." },
      },
    ]);
    expect(read.waiting.goals.map((each) => each.goalId)).toEqual(["g"]);
    expect(read.paused).toBe(0);
    expect(read.third).toMatchObject({ nothingNew: true, nothingNewStreak: 2 });
    expect(read.after).toBe(0);
  });

  test("both agents refused: stopped at the fallback, in its words, and no end takes effect", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        yield* conclude(store, caller("r1"), "objective_met");
        yield* handOver(store, "r1");
        yield* conclude(store, caller("r1", true), "objective_met");
        yield* store.judgePlanningAgent(evaluator("r1", FALLBACK), REFUSED);
        yield* settle(store, "r1", "uncertain");
        return {
          after: yield* seen(store, "r1"),
          stopped: (yield* store.loadRound("r1"))?.stopped,
          waiting: yield* needsYouViewOf(store, TARGET, []),
        };
      }),
    );
    expect(read.after).toMatchObject({
      status: "settled",
      disposition: null,
      mainEnd: "objective_met",
      fallbackEnd: "objective_met",
      goal: "running",
    });
    expect(read.stopped).toEqual({
      stage: FALLBACK,
      kind: "fallback",
      by: "model",
      words: REFUSED.words,
      quote: REFUSED.quote,
    });
    expect(read.waiting.items).toMatchObject([
      { kind: "round_stopped", hasFallback: true },
    ]);
  });

  test("the supervisor's 'uncertain' of a stopped session is a stopped round; the operator's Stop round stays theirs", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", PLAIN);
        yield* store.recordSafetyStop("r1", MAIN, stopOf("Flagged."));
        const settled = yield* settle(store, "r1", "uncertain");
        const first = yield* seen(store, "r1");
        yield* open(store, "r2", PLAIN);
        yield* store.recordSafetyStop("r2", MAIN, stopOf("Flagged."));
        yield* settle(store, "r2", "interrupted");
        return { settled, first, second: yield* seen(store, "r2") };
      }),
    );
    expect(read.settled).toMatchObject({
      requested: "uncertain",
      effective: "settled",
    });
    expect(read.first).toMatchObject({ status: "settled", stopped: "main" });
    expect(read.second).toMatchObject({ status: "interrupted", stopped: null });
  });

  const stage = (
    kind: StageKind,
    at: number,
    check: StageCheck | null = null,
    words?: string,
  ) => ({
    stage: at,
    kind,
    safetyStops: words === undefined ? [] : [stopOf(words)],
    check,
  });
  const NO: StageCheck = {
    answer: "not_refused",
    by: null,
    words: "",
    quote: null,
  };
  const cases: {
    readonly what: string;
    readonly main: StageCheck | null;
    readonly fallback?: StageCheck;
    readonly stopped: string | null;
  }[] = [
    { what: "nobody", main: NO, stopped: null },
    { what: "nobody could say", main: NOBODY, stopped: null },
    { what: "nobody looked", main: null, stopped: null },
    {
      what: "the main agent by a filter, no fallback ran",
      main: seenBy("filter", "m"),
      stopped: "filter:m",
    },
    {
      what: "the main agent by its model, and the fallback stands",
      main: seenBy("model", "m"),
      fallback: NO,
      stopped: null,
    },
    {
      what: "the main agent, and nobody could say of the fallback",
      main: seenBy("filter", "m"),
      fallback: NOBODY,
      stopped: null,
    },
    {
      what: "both",
      main: seenBy("filter", "m"),
      fallback: seenBy("model", "f"),
      stopped: "model:f",
    },
    {
      what: "the main agent by a filter, and the fallback's session failed",
      main: seenBy("filter", "m"),
      fallback: seenBy("failed", "f"),
      stopped: "filter:m",
    },
    {
      what: "a quota and a harness are no refusal",
      main: seenBy("harness_down", "m"),
      fallback: seenBy("quota", "f"),
      stopped: null,
    },
  ];
  for (const each of cases)
    test(`who was refused: ${each.what}`, () => {
      const stop = roundStopOf([
        stage("challenger", 1, null, "a challenger's never counts"),
        stage("main", 2, each.main, "seen live"),
        stage("evaluator", 3),
        stage("fallback", 4, each.fallback ?? null),
        stage("evaluator", 5),
      ]);
      expect(stop === null ? null : `${stop.by}:${stop.words}`).toBe(
        each.stopped,
      );
    });

  test("without an evaluator only a filter's stop of the main agent is seen", () => {
    expect(
      roundStopOf([stage("challenger", 1, null, "c"), stage("main", 2)]),
    ).toBeNull();
    expect(roundStopOf([stage("main", 1, null, "m")])).toMatchObject({
      by: "filter",
      words: "m",
    });
  });
});
