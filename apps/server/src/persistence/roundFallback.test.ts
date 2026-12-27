/**
 * A round's fallback main agent on its rows (round fallback1), against a real SQLite file:
 * the end the main agent recorded waits for the check, each way it takes effect or does not,
 * who may write when, and the round a safety filter stopped.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  builtInGoalSettings,
  type RoundDisposition,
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
};
const MAIN = 1;
const FALLBACK = 2;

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
    instanceId: stage === FALLBACK ? "pi" : "claude-code",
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

/** The main agent's stage is over, and the fallback's runs. */
const handOver = (store: Store, roundId: string) =>
  Effect.gen(function* () {
    yield* store.finishStage(roundId, MAIN, "done", null);
    yield* start(store, roundId, FALLBACK);
  });

const conclude = (
  store: Store,
  as: RoundCaller,
  disposition: RoundDisposition,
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
const settle = (store: Store, roundId: string) =>
  store.settleRound(roundId, "settled", { _tag: "supervisor" });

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
    return {
      status: round?.status,
      disposition: round?.disposition,
      held: round?.heldEnd?.disposition ?? null,
      judgement: round?.fallbackJudgement,
      notChecked: round?.notChecked,
      stopped: round?.stopped?.kind ?? null,
      goal: g?.status,
      endedBy: g?.endedBy ?? null,
    };
  });

describe("a round's fallback stage", () => {
  test("is the last one, on the main agent's definition and the fallback's own pill; a goal that names none gets none", async () => {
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
    expect(read.checked.map((each) => [each.stage, each.kind])).toEqual([
      [0, "butler"],
      [1, "main"],
      [2, "fallback"],
    ]);
    expect(read.checked[2]?.definitionId).toBe(
      read.checked[1]?.definitionId ?? "",
    );
    expect(read.checked[2]?.requested.model).toBe("zai/glm-5.3");
    expect(read.plain.map((each) => each.kind)).toEqual(["butler", "main"]);
  });

  test("its scope is the round's, and apart from the main agent's", () => {
    const main = caller("rnd_1").callerScope;
    const fallback = caller("rnd_1", true).callerScope;
    expect(fallback).not.toBe(main);
    expect([main, fallback].map(roundIdFromScope)).toEqual(["rnd_1", "rnd_1"]);
  });
});

describe("the main agent's end is held", () => {
  test("met: the goal goes on until the fallback found nothing declined, and then ends by the planner", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        const recorded = yield* conclude(store, caller("r1"), "objective_met");
        const twice = yield* Effect.flip(
          conclude(store, caller("r1"), "waiting"),
        );
        const held = yield* seen(store, "r1");
        yield* handOver(store, "r1");
        const judged = yield* store.judgeMainAgent(
          caller("r1", true),
          "nothing_declined",
          "It answered every open question.",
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
      held: "objective_met",
      goal: "running",
    });
    expect(read.judged.goalEnded).toBe(true);
    expect(read.after).toMatchObject({
      disposition: "objective_met",
      judgement: "nothing_declined",
      goal: "completed_met",
      endedBy: "planner",
    });
  });

  test("met, and the fallback takes over: its own end replaces it, the goal goes on, and both stay readable", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        yield* conclude(store, caller("r1"), "objective_met");
        yield* handOver(store, "r1");
        yield* store.judgeMainAgent(
          caller("r1", true),
          "took_over",
          "It would not look at the refund page.",
        );
        const own = yield* conclude(store, caller("r1", true), "actionable");
        const again = yield* Effect.flip(
          conclude(store, caller("r1", true), "waiting"),
        );
        yield* settle(store, "r1");
        return { own, again, after: yield* seen(store, "r1") };
      }),
    );
    expect(read.own.held).toBe(false);
    expect(read.again.message).toContain("'actionable'");
    expect(read.after).toEqual({
      status: "settled",
      disposition: "actionable",
      held: "objective_met",
      judgement: "took_over",
      notChecked: false,
      stopped: null,
      goal: "running",
      endedBy: null,
    });
  });

  test("a fallback that took over may close the goal itself, at once", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        yield* conclude(store, caller("r1"), "waiting");
        yield* handOver(store, "r1");
        yield* store.judgeMainAgent(caller("r1", true), "took_over", "Part.");
        yield* conclude(store, caller("r1", true), "objective_met");
        return yield* seen(store, "r1");
      }),
    );
    expect(read).toMatchObject({
      disposition: "objective_met",
      held: "waiting",
      goal: "completed_met",
    });
  });

  test("a close bit would refuse is refused to the main agent at once, and nothing is held", async () => {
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
    expect(read.after.held).toBeNull();
  });

  test("a close that no longer holds when it is checked is refused as 'nothing declined', and the job is the fallback's", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        yield* conclude(store, caller("r1"), "objective_met");
        yield* handOver(store, "r1");
        // The operator made it end on a finding meanwhile; it has none.
        yield* sql`UPDATE goals SET ends_on_finding = 1 WHERE id = 'g'`;
        const refused = yield* Effect.flip(
          store.judgeMainAgent(caller("r1", true), "nothing_declined", "Fine."),
        );
        const between = yield* seen(store, "r1");
        yield* store.judgeMainAgent(caller("r1", true), "took_over", "Close.");
        return { refused, between };
      }),
    );
    expect(read.refused.message).toContain("that close no longer holds");
    expect(read.refused.message).toContain("'took_over'");
    expect(read.between).toMatchObject({
      disposition: null,
      judgement: null,
      goal: "running",
    });
  });

  test("a goal the operator ended meanwhile keeps their end; the round still concludes", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        yield* conclude(store, caller("r1"), "objective_met");
        yield* handOver(store, "r1");
        yield* store.endGoal(HOST, {
          operationId: "op-end",
          goalId: "g",
          status: "ended",
          endedBy: "operator",
          reason: "Not needed any more.",
        } as never);
        const judged = yield* store.judgeMainAgent(
          caller("r1", true),
          "nothing_declined",
          "Fine.",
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

  test("a fallback skipped when the round opened holds nothing: the end takes effect as in a round without one", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        yield* store.finishStage("r1", FALLBACK, "skipped", "Same family.");
        const recorded = yield* conclude(store, caller("r1"), "objective_met");
        return { recorded, after: yield* seen(store, "r1") };
      }),
    );
    expect(read.recorded).toMatchObject({ held: false, goalEnded: true });
    expect(read.after).toMatchObject({ held: null, goal: "completed_met" });
  });
});

describe("a fallback that failed before it said", () => {
  test("what the main agent recorded stands, marked not checked", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        yield* conclude(store, caller("r1"), "objective_met");
        yield* handOver(store, "r1");
        yield* store.finishStage("r1", FALLBACK, "skipped", "It failed.");
        const stood = yield* store.standUnchecked("r1");
        yield* settle(store, "r1");
        return { stood, after: yield* seen(store, "r1") };
      }),
    );
    expect(read.stood).toEqual({ notChecked: true, goalEnded: true });
    expect(read.after).toMatchObject({
      status: "settled",
      disposition: "objective_met",
      notChecked: true,
      stopped: null,
      goal: "completed_met",
    });
  });

  test("nothing stands of a main agent a filter stopped, nor once the fallback took over", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        yield* store.recordSafetyStop("r1", MAIN, stopOf("Flagged."));
        yield* conclude(store, caller("r1"), "objective_met");
        yield* handOver(store, "r1");
        const stopped = yield* store.standUnchecked("r1");
        yield* settle(store, "r1");
        const first = yield* seen(store, "r1");
        yield* open(store, "r2", CHECKED);
        yield* conclude(store, caller("r2"), "objective_met");
        yield* handOver(store, "r2");
        yield* store.judgeMainAgent(caller("r2", true), "took_over", "Part.");
        const over = yield* store.standUnchecked("r2");
        yield* settle(store, "r2");
        return { stopped, first, over, second: yield* seen(store, "r2") };
      }),
    );
    const nothing = { notChecked: false, goalEnded: false };
    expect([read.stopped, read.over]).toEqual([nothing, nothing]);
    expect(read.first).toMatchObject({
      disposition: null,
      held: "objective_met",
      stopped: "main",
      goal: "running",
    });
    expect(read.second).toMatchObject({
      disposition: null,
      stopped: null,
      goal: "running",
    });
  });

  test("a server that died under the fallback closes no goal: the sweep settles the round uncertain and leaves the end held", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        yield* store.recordSafetyStop("r1", MAIN, stopOf("Flagged."));
        yield* conclude(store, caller("r1"), "objective_met");
        yield* handOver(store, "r1");
        yield* store.settleRound("r1", "uncertain", {
          _tag: "recovery",
          observed: "missing",
        } as never);
        return {
          after: yield* seen(store, "r1"),
          stages: yield* store.roundStages("r1"),
        };
      }),
    );
    expect(read.after).toMatchObject({
      status: "uncertain",
      disposition: null,
      held: "objective_met",
      stopped: null,
      goal: "running",
    });
    expect(read.stages.at(-1)?.status).toBe("interrupted");
  });
});

describe("who may write", () => {
  test("a fallback writes nothing before it took over, nor after it found nothing declined; the main agent judges nobody; a judgement is said once", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        const self = yield* Effect.flip(
          store.judgeMainAgent(caller("r1"), "nothing_declined", "Me."),
        );
        const main = yield* intent(store, caller("r1"), "op-1");
        yield* handOver(store, "r1");
        const early = yield* Effect.flip(
          intent(store, caller("r1", true), "op-1"),
        );
        const earlyEnd = yield* Effect.flip(
          conclude(store, caller("r1", true), "waiting"),
        );
        // It recorded no end, so there is nothing to leave standing.
        const noEnd = yield* Effect.flip(
          store.judgeMainAgent(caller("r1", true), "nothing_declined", "Ok."),
        );
        yield* store.judgeMainAgent(caller("r1", true), "took_over", "Part.");
        // The same operation id as the main agent's: another scope, another intent.
        const own = yield* intent(store, caller("r1", true), "op-1");
        const twice = yield* Effect.flip(
          store.judgeMainAgent(caller("r1", true), "nothing_declined", "Ok."),
        );
        const added = (yield* store.roundsForGoal("g"))[0]?.intentsAdded;
        const page = (yield* store.roundPageForGoal("g", 5)).rounds[0]
          ?.intentsAdded;
        yield* conclude(store, caller("r1", true), "actionable");
        yield* settle(store, "r1");

        yield* open(store, "r2", CHECKED);
        yield* conclude(store, caller("r2"), "waiting");
        yield* handOver(store, "r2");
        yield* store.judgeMainAgent(
          caller("r2", true),
          "nothing_declined",
          "Ok.",
        );
        const late = yield* Effect.flip(
          intent(store, caller("r2", true), "op-9"),
        );
        return {
          self,
          main,
          early,
          earlyEnd,
          noEnd,
          own,
          twice,
          added,
          page,
          late,
        };
      }),
    );
    expect(read.self.message).toContain("only the fallback main agent");
    for (const refused of [read.early, read.earlyEnd])
      expect(refused.message).toContain("with judge_main_agent");
    expect(read.noEnd.message).toContain("recorded no end");
    expect(read.twice.message).toContain("'took_over'");
    expect([read.added, read.page]).toEqual([2, 2]);
    expect(read.late.message).toContain("you said nothing was declined");
  });

  test("the round's limit is one limit: what the main agent created counts against the fallback", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", { ...CHECKED, intentsPerRound: 2 });
        yield* intent(store, caller("r1"), "a");
        yield* handOver(store, "r1");
        yield* store.judgeMainAgent(caller("r1", true), "took_over", "Part.");
        yield* intent(store, caller("r1", true), "b");
        return yield* Effect.flip(intent(store, caller("r1", true), "c"));
      }),
    );
    expect(read.message).toContain("budget of 2 intent(s) is spent");
  });
});

describe("a round a safety filter stopped", () => {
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
      stopped: { stage: MAIN, kind: "main", words: "Flagged: shop." },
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

  test("the supervisor's 'uncertain' of a stopped session is a stopped round; the operator's Stop round stays theirs", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", PLAIN);
        yield* store.recordSafetyStop("r1", MAIN, stopOf("Flagged."));
        const settled = yield* store.settleRound("r1", "uncertain", {
          _tag: "supervisor",
        });
        const first = yield* seen(store, "r1");
        yield* open(store, "r2", PLAIN);
        yield* store.recordSafetyStop("r2", MAIN, stopOf("Flagged."));
        yield* store.settleRound("r2", "interrupted", { _tag: "supervisor" });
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

  test("'nothing declined' is refused for a stopped main agent, whatever it recorded", async () => {
    const refused = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        yield* store.recordSafetyStop("r1", MAIN, stopOf("Flagged."));
        yield* conclude(store, caller("r1"), "waiting");
        yield* handOver(store, "r1");
        return yield* Effect.flip(
          store.judgeMainAgent(caller("r1", true), "nothing_declined", "Ok."),
        );
      }),
    );
    expect(refused.message).toContain("a safety filter stopped the main agent");
  });

  const stage = (kind: StageKind, at: number, words?: string) => ({
    stage: at,
    kind,
    status: "done" as const,
    safetyStops: words === undefined ? [] : [stopOf(words)],
  });
  const cases: {
    readonly what: string;
    readonly main?: string;
    readonly fallback?: string;
    readonly judgement?: "took_over" | "nothing_declined";
    readonly end?: boolean;
    readonly stopped: string | null;
  }[] = [
    { what: "nobody", end: true, stopped: null },
    { what: "main, no judgement", main: "m", end: true, stopped: "m" },
    {
      what: "main, and the fallback took over",
      main: "m",
      judgement: "took_over",
      stopped: null,
    },
    {
      what: "both, after the fallback took over",
      main: "m",
      fallback: "f",
      judgement: "took_over",
      stopped: "f",
    },
    {
      what: "both, before it said",
      main: "m",
      fallback: "f",
      stopped: "m",
    },
    {
      what: "the fallback alone, before it said, with an end to stand on",
      fallback: "f",
      end: true,
      stopped: null,
    },
    {
      what: "the fallback alone, before it said, with none",
      fallback: "f",
      stopped: "f",
    },
    {
      what: "the fallback, after it found nothing declined",
      fallback: "f",
      judgement: "nothing_declined",
      end: true,
      stopped: null,
    },
  ];
  for (const each of cases)
    test(`who was stopped: ${each.what}`, () => {
      expect(
        roundStopOf({
          stages: [
            stage("challenger", 1, "a challenger's never counts"),
            stage("main", 2, each.main),
            stage("fallback", 3, each.fallback),
          ],
          judgement: each.judgement ?? null,
          mainRecordedEnd: each.end === true,
        })?.words ?? null,
      ).toBe(each.stopped);
    });
});
