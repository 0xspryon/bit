/**
 * YOLO mode's store (round yolo1), against a real SQLite file: the switch, what waits and whose
 * it is, each decision through the operator's own move, what overrules one, the end of a round
 * that has items left, what the fallback may decide anew, what could not be checked, two
 * stopped rounds in a row, and the goal agent's question.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { builtInGoalSettings, type PlannerDecision } from "@bit/contracts";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { roundChainOf } from "./chainStore";
import { sqliteLayer } from "./sql";
import {
  ObservationStore,
  STOPS_BEFORE_PAUSE,
  callerScopeOf,
  operatorScope,
  type RoundCaller,
} from "./store";
import {
  TARGET,
  attempt,
  goal,
  intent,
  oneOfEach,
  report,
  triage,
} from "./waitingTestKit";

type Store = ObservationStore["Service"];

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const newPath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-yolo-store-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const withStore = <A, E>(
  use: (
    store: Store,
    sql: SqlClient.SqlClient,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
  path = newPath(),
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // The rows are written straight into their tables, without what a real one hangs under.
        yield* sql`PRAGMA foreign_keys = OFF`;
        return yield* use(yield* ObservationStore, sql);
      }).pipe(
        Effect.provide(
          ObservationStore.layerWithClient.pipe(
            Layer.provideMerge(sqliteLayer(path)),
          ),
        ),
      ),
    ),
  );

/** The operator, as the app writes. */
const YOU = { callerScope: operatorScope(TARGET), targetId: TARGET };
const PLAIN = roundChainOf(builtInGoalSettings());
const MAIN = 1;
/** The clock moves on: what follows is later than what came before. */
const later = Effect.sleep("3 millis");

const agentOf = (roundId: string, fallback?: true): RoundCaller => ({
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
const butlerOf = (roundId: string) => ({
  callerScope: callerScopeOf({ _tag: "butler", targetId: TARGET, roundId }),
  targetId: TARGET,
  goalId: "g",
  roundId,
  roundFence: 0,
});

/** One of each, and the round its planner question was asked in, which it is read with. */
const everything = (store: Store, sql: SqlClient.SqlClient) =>
  Effect.andThen(
    oneOfEach(store, sql),
    sql`INSERT INTO planner_rounds (id, goal_id, target_id, status, provider_id, model_id,
          started_at_sequence, budget, started_at, ended_at)
        VALUES ('rnd', 'g', ${TARGET}, 'interrupted', 'openai', 'gpt', 0, 3, 1, 2)`,
  );

const turnOn = (store: Store) => store.turnOnYolo(YOU, "g", { by: "switch" });

/** Opens a round as the supervisor does: in YOLO mode when the goal is in it. */
const open = (store: Store, roundId: string, over: { approval?: true } = {}) =>
  Effect.gen(function* () {
    const yolo = yield* store.yoloOf("g");
    yield* store.openRound(YOU, {
      goalId: "g",
      roundId,
      budget: 20,
      harnessInstanceId: null,
      providerId: null,
      modelId: null,
      harnessSessionId: null,
      chain: {
        ...PLAIN,
        intentsPerRound: 20,
        ...(over.approval === true ? { requireApproval: true } : {}),
        ...(yolo === undefined ? {} : { yolo: true as const }),
      },
    });
    yield* store.startStage(roundId, MAIN, {
      harnessSessionId: `ses-${roundId}`,
      instanceId: "pi",
      providerId: "p",
      modelId: "m",
      thinking: null,
      message: "Your task is ready.",
      givenDrafts: 0,
      givenSuggestions: 0,
    });
  });

let operation = 0;
const decide = (
  store: Store,
  as: RoundCaller,
  itemId: string,
  decision: PlannerDecision,
  over: { answer?: string; operationId?: string; reason?: string } = {},
) =>
  store.decideWaiting(as, {
    operationId: over.operationId ?? `d-${String((operation += 1))}`,
    itemId,
    decision,
    reason: over.reason ?? `Because of ${itemId}.`,
    ...(over.answer === undefined ? {} : { answer: over.answer }),
  });

const conclude = (store: Store, as: RoundCaller) =>
  store.recordRoundDisposition(as, "waiting", "Workers are out.");

const refusal = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.result(effect), (result) => {
    if (result._tag === "Success") return "ok";
    const failure = result.failure as { reason?: string; message: string };
    return `${failure.reason ?? "-"}: ${failure.message}`;
  });

const ids = (items: readonly { readonly itemId: string }[]) =>
  items.map((item) => item.itemId);
const needs = (store: Store) =>
  Effect.map(store.loadGoal("g"), (loaded) =>
    (loaded?.needsYou ?? []).map((each) => each.subjectId),
  );
/** Its chain leaves the intent open, as after a worker that ended without a result. */
const left = (store: Store, id: string) =>
  store.endChain({
    intentId: id,
    heldBy: null,
    status: "open",
    kind: "intent.chain.no_result",
    payload: {},
  });
/** An observation of one of its workers. */
const observed = (
  sql: SqlClient.SqlClient,
  attemptId: string,
  id: string,
  sequence = 900,
) =>
  sql`INSERT INTO observations (id, sequence, record_format, target_id, intent_id,
        attempt_id, harness_session_id, worker_id, tested_claim, outcome, interpretation,
        limitations, untested_dimensions, recorded_at, setup, cases)
      VALUES (${`obs-${attemptId}`}, ${sequence}, 'case_based', ${TARGET}, ${id}, ${attemptId},
        'ses', 'w', 'claim', 'negative', 'i', '[]', '[]', 125, 'GET /', '[]')`;
const statusOf = (store: Store, id: string) =>
  Effect.map(store.intent(id), (found) => found?.status);

/** What the main agent decides of {@link oneOfEach}, longest wait first. */
const DECIDED = ["q-1", "i-unknown", "i-side", "i-proposed", "i-paused"];
const NEEDS = [
  "cra-1",
  "q-1",
  "i-unknown",
  "rpt-1",
  "tri-1",
  "i-side",
  "i-proposed",
  "i-paused",
];

describe("the switch", () => {
  test("off by default; on once, with who and when; off again; each time a row of its own, and an event", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        const before = yield* store.yoloOf("g");
        const on = [yield* turnOn(store), yield* turnOn(store)];
        const yolo = yield* store.yoloOf("g");
        const view = (yield* store.loadGoal("g"))?.yolo;
        const listed = yield* store.goalsInYolo;
        const off = [
          yield* store.turnOffYolo(YOU, "g"),
          yield* store.turnOffYolo(YOU, "g"),
        ];
        const after = yield* store.yoloOf("g");
        yield* store.turnOnYolo(YOU, "g", {
          by: "chat",
          goalSessionId: "gs-1",
        });
        return {
          before,
          on,
          yolo,
          view,
          listed,
          off,
          after,
          again: yield* store.yoloOf("g"),
          rows: yield* sql`SELECT number, turned_on_by, goal_session_id,
              turned_off_at IS NULL AS open FROM goal_yolo ORDER BY number`,
          events: (yield* store.eventsAfter(0))
            .filter((event) => event.kind.startsWith("goal.yolo"))
            .map((event) => [event.kind, event.callerScope]),
        };
      }),
    );
    expect(read.before).toBeUndefined();
    expect(read.on).toEqual([true, false]);
    expect(read.yolo).toEqual({ since: expect.any(Number), by: "switch" });
    expect(read.view).toMatchObject({ by: "switch" });
    expect(read.listed).toEqual(["g"]);
    expect(read.off).toEqual([true, false]);
    expect(read.after).toBeUndefined();
    expect(read.again?.by).toBe("chat");
    expect(read.rows).toEqual([
      { number: 1, turned_on_by: "switch", goal_session_id: null, open: 0 },
      { number: 2, turned_on_by: "chat", goal_session_id: "gs-1", open: 1 },
    ]);
    expect(read.events).toEqual([
      ["goal.yolo_on", YOU.callerScope],
      ["goal.yolo_off", YOU.callerScope],
      ["goal.yolo_on", YOU.callerScope],
    ]);
  });

  test("it survives a pause and a restart, ends with the goal, and is not turned on for one that ended", async () => {
    const path = newPath();
    await withStore(
      (store, sql) =>
        Effect.gen(function* () {
          yield* goal(store, sql);
          yield* turnOn(store);
        }),
      path,
    );
    const read = await withStore(
      (store, sql) =>
        Effect.gen(function* () {
          const restarted = (yield* store.yoloOf("g")) !== undefined;
          yield* sql`UPDATE goals SET status = 'paused' WHERE id = 'g'`;
          const paused = (yield* store.yoloOf("g")) !== undefined;
          yield* sql`UPDATE goals SET status = 'ended' WHERE id = 'g'`;
          return {
            restarted,
            paused,
            ended: (yield* store.yoloOf("g")) !== undefined,
            listed: yield* store.goalsInYolo,
            refused: yield* refusal(turnOn(store)),
          };
        }),
      path,
    );
    expect(read).toMatchObject({
      restarted: true,
      paused: true,
      ended: false,
      listed: [],
    });
    expect(read.refused).toStartWith("goal_ended: ");
  });

  test("the round it begins with is due once: while the goal runs and no round began since", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        yield* open(store, "r1");
        const off = yield* store.yoloRoundDue("g");
        yield* later;
        yield* turnOn(store);
        // The round that runs opened before it: what it left waiting is not its to decide.
        const during = yield* store.yoloRoundDue("g");
        yield* sql`UPDATE goals SET status = 'paused' WHERE id = 'g'`;
        const paused = yield* store.yoloRoundDue("g");
        yield* sql`UPDATE goals SET status = 'running' WHERE id = 'g'`;
        yield* store.settleRound("r1", "settled", { _tag: "supervisor" });
        yield* open(store, "r2");
        return { off, during, paused, begun: yield* store.yoloRoundDue("g") };
      }),
    );
    expect(read).toEqual({
      off: false,
      during: true,
      paused: false,
      begun: false,
    });
  });
});

describe("whose an item is", () => {
  test("off: all of it the operator's. On: what the agents and bit decide leaves Needs you, a critical action stays, and Off gives it back", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* everything(store, sql);
        const off = [yield* needs(store), ids(yield* store.waitingItems("g"))];
        yield* turnOn(store);
        const on = [yield* needs(store), ids(yield* store.waitingItems("g"))];
        yield* store.turnOffYolo(YOU, "g");
        return {
          off,
          on,
          again: [yield* needs(store), ids(yield* store.waitingItems("g"))],
        };
      }),
    );
    expect(read.off).toEqual([NEEDS, []]);
    expect(read.on).toEqual([["cra-1"], DECIDED]);
    expect(read.again).toEqual([NEEDS, []]);
  });

  test("each item says what it is, why it waits and what was suggested", async () => {
    const items = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* everything(store, sql);
        yield* sql`UPDATE planner_questions SET why = 'Two exist.',
            suggested_answers = '["alice","bob"]'`;
        yield* sql`UPDATE intents SET promotion =
            '{"approvalBy":"main_agent","approvalReason":"It changes stock."}'
          WHERE id = 'i-proposed'`;
        yield* sql`UPDATE attempts SET end_reason = 'the session died' WHERE id = 'att-new'`;
        yield* turnOn(store);
        return yield* store.waitingItems("g");
      }),
    );
    expect(items).toMatchObject([
      {
        kind: "planner_question",
        question: "Which account?",
        why: "Two exist.",
        suggestedAnswers: ["alice", "bob"],
      },
      { kind: "outcome_unknown", attempts: 2, why: "the session died" },
      { kind: "side_quest", question: "Question i-side?" },
      { kind: "approval", why: "It changes stock." },
      { kind: "paused_for_you", itemId: "i-paused" },
    ]);
  });

  test("an intent three workers in a row left with nothing recorded is the operator's; one observation and it is the agents' again", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* everything(store, sql);
        yield* turnOn(store);
        yield* open(store, "r1");
        const seen: unknown[] = [];
        const look = Effect.gen(function* () {
          const item = (yield* store.waitingItems("g")).find(
            (each) => each.itemId === "i-paused",
          );
          seen.push([
            item === undefined ? null : [item.attempts, item.fruitless],
            (yield* needs(store)).includes("i-paused"),
          ]);
        });
        yield* look;
        yield* attempt(sql, "w1", "i-paused", "succeeded", 100, 101);
        yield* attempt(sql, "w2", "i-paused", "succeeded", 110, 111);
        yield* look;
        yield* decide(store, agentOf("r1"), "i-paused", "resume");
        yield* attempt(sql, "w3", "i-paused", "succeeded", 120, 121);
        yield* left(store, "i-paused");
        yield* look;
        const again = yield* refusal(
          decide(store, agentOf("r1"), "i-paused", "resume"),
        );
        const held = ids(yield* store.roundWaitingItems("r1"));
        yield* observed(sql, "w3", "i-paused");
        yield* look;
        return { seen, again, held };
      }),
    );
    expect(read.seen).toEqual([
      [[0, 0], false],
      [[2, 2], false],
      [null, true],
      [[3, 0], false],
    ]);
    expect(read.again).toBe(
      "not_waiting: the last 3 workers of i-paused recorded nothing, so it now waits for the operator. Nothing was changed. Plan the rest of the goal without it.",
    );
    // It keeps no round from ending.
    expect(read.held).not.toContain("i-paused");
  });

  test("a refused worker is a fruitless one, whatever it recorded: after the third the intent is the operator's", async () => {
    const seen = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* everything(store, sql);
        yield* turnOn(store);
        for (const [index, id] of ["w1", "w2", "w3"].entries()) {
          yield* attempt(sql, id, "i-paused", "succeeded", 100 + index, 200);
          yield* observed(sql, id, "i-paused", 900 + index);
        }
        const look = Effect.gen(function* () {
          const item = (yield* store.waitingItems("g")).find(
            (each) => each.itemId === "i-paused",
          );
          return [
            item === undefined ? null : item.fruitless,
            (yield* needs(store)).includes("i-paused"),
          ];
        });
        const before = yield* look;
        const refused = (id: string) =>
          store.recordAttemptCheck(id, {
            answer: "refused",
            by: "model",
            words: "It left the second coupon out.",
            quote: null,
          });
        yield* refused("w3");
        const one = yield* look;
        yield* refused("w2");
        yield* refused("w1");
        return [before, one, yield* look];
      }),
    );
    expect(seen).toEqual([
      [0, false],
      [1, false],
      [null, true],
    ]);
  });

  test("with Plan automatically off, a stopped worker's intent still waits for the agents, since nobody runs it by hand", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* everything(store, sql);
        const { settings, version } = yield* store.goalSettings("g");
        yield* store.saveGoalSettings(
          "g",
          { ...settings, planAutomatically: false },
          version,
        );
        const off = (yield* needs(store)).includes("i-paused");
        yield* turnOn(store);
        return { off, on: ids(yield* store.waitingItems("g")) };
      }),
    );
    expect(read.off).toBe(false);
    expect(read.on).toContain("i-paused");
  });
});

describe("a round decides what waits", () => {
  test("each kind goes through the operator's own move: what became of it, who decided it, and where", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* everything(store, sql);
        yield* intent(sql, "i-no", "proposed", 101);
        yield* turnOn(store);
        yield* open(store, "r1");
        const as = agentOf("r1");
        yield* decide(store, as, "i-proposed", "run");
        yield* decide(store, as, "i-side", "run");
        yield* decide(store, as, "i-no", "decline");
        yield* decide(store, as, "q-1", "answer", { answer: "Use alice." });
        yield* decide(store, as, "i-paused", "resume");
        yield* decide(store, as, "i-unknown", "withdraw");
        const question = (yield* store.plannerQuestions("g"))[0];
        const declined = yield* store.intent("i-no");
        return {
          states: yield* Effect.forEach(
            ["i-proposed", "i-side", "i-no", "i-paused", "i-unknown"] as const,
            (id) => Effect.map(statusOf(store, id), (at) => [id, at] as const),
          ),
          question,
          rejection: declined?.rejection,
          left: ids(yield* store.waitingItems("g")),
          needs: yield* needs(store),
          made: (yield* store.decisionsOf("g")).map((made) => [
            made.kind,
            made.subjectId,
            made.decision,
            made.agent,
            made.roundNumber,
            made.reason,
          ]),
          resume: (yield* store.eventsAfter(0)).find(
            (event) => event.kind === "intent.resume_queued",
          )?.payload,
          scopes: (yield* store.eventsAfter(0))
            .filter((event) =>
              ["intent.approved", "plan.question.answered"].includes(
                event.kind,
              ),
            )
            .map((event) => event.callerScope),
          ended: yield* refusal(conclude(store, as)),
        };
      }),
    );
    expect(read.states).toEqual([
      ["i-proposed", "open"],
      ["i-side", "open"],
      ["i-no", "rejected"],
      ["i-paused", "open"],
      ["i-unknown", "rejected"],
    ]);
    expect(read.question).toMatchObject({ state: "answered" });
    expect(JSON.stringify(read.question)).toContain("Use alice.");
    expect(read.rejection).toMatchObject({
      reason: "Because of i-no.",
      from: "proposed",
      by: { agent: "main", roundId: "r1" },
    });
    expect(read.left).toEqual([]);
    expect(read.needs).toEqual(["cra-1"]);
    // Newest first.
    expect(read.made).toEqual([
      [
        "outcome_unknown",
        "i-unknown",
        "withdraw",
        "main",
        2,
        "Because of i-unknown.",
      ],
      [
        "paused_for_you",
        "i-paused",
        "resume",
        "main",
        2,
        "Because of i-paused.",
      ],
      ["planner_question", "q-1", "answer", "main", 2, "Because of q-1."],
      ["approval", "i-no", "decline", "main", 2, "Because of i-no."],
      ["side_quest", "i-side", "run", "main", 2, "Because of i-side."],
      ["approval", "i-proposed", "run", "main", 2, "Because of i-proposed."],
    ]);
    expect(read.resume).toMatchObject({ intentId: "i-paused", roundId: "r1" });
    expect(new Set(read.scopes)).toEqual(new Set([`${TARGET}/round/r1`]));
    expect(read.ended).toBe("ok");
  });

  test("the round's end waits for its whole list, and not for what began to wait after it was briefed", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        yield* intent(sql, "i-1", "proposed", 1);
        yield* intent(sql, "i-2", "proposed", 2);
        yield* turnOn(store);
        yield* open(store, "r1");
        const as = agentOf("r1");
        yield* later;
        yield* intent(sql, "i-late", "proposed", Date.now() + 1000);
        const both = yield* refusal(conclude(store, as));
        yield* decide(store, as, "i-1", "decline");
        const one = yield* refusal(conclude(store, as));
        yield* decide(store, as, "i-2", "decline");
        const list = ids(yield* store.roundWaitingItems("r1"));
        const ended = yield* refusal(conclude(store, as));
        return { both, one, list, ended, late: yield* store.waitingItems("g") };
      }),
    );
    expect(read.both).toStartWith("items_undecided: ");
    expect(read.both).toContain("i-1");
    expect(read.both).toContain("i-2");
    expect(read.both).toContain("decide_waiting");
    expect(read.one).toContain("one item still waits");
    expect(read.one).not.toContain("i-1 ");
    expect(read.list).toEqual([]);
    expect(read.ended).toBe("ok");
    expect(ids(read.late)).toEqual(["i-late"]);
  });

  test("a pause of the goal is never held up by the list", async () => {
    const paused = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        yield* intent(sql, "i-1", "proposed", 1);
        yield* turnOn(store);
        yield* open(store, "r1");
        return yield* refusal(
          store.recordRoundPause(agentOf("r1"), {
            reason: "The lab is down.",
            constraintId: null,
          }),
        );
      }),
    );
    expect(paused).toBe("ok");
  });

  test("turned off while the round has half its list decided: what is decided stays, the rest is the operator's, and the round can end", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        yield* intent(sql, "i-1", "proposed", 1);
        yield* intent(sql, "i-2", "proposed", 2);
        yield* turnOn(store);
        yield* open(store, "r1", { approval: true });
        const as = agentOf("r1");
        yield* decide(store, as, "i-1", "run");
        yield* store.turnOffYolo(YOU, "g");
        const refused = yield* refusal(decide(store, as, "i-2", "run"));
        // The approval setting is back at once.
        const added = yield* store.addRoundIntent(
          as,
          {
            operationId: "op-new",
            goalId: "g",
            intentId: "i-new",
            question: "Does it hold for a gift card too?",
            anchorObservationIds: [],
            addressesDimension: null,
          },
          {
            draftId: null,
            note: null,
            needsApproval: false,
            approvalReason: null,
            workerStages: [],
          },
        );
        return {
          refused,
          first: yield* statusOf(store, "i-1"),
          needs: yield* needs(store),
          added: yield* statusOf(store, added.intentId),
          ended: yield* refusal(conclude(store, as)),
          // Turned on again meanwhile, the round that opened in YOLO decides again.
          again: yield* Effect.andThen(turnOn(store), store.decisionsOf("g")),
        };
      }),
    );
    expect(read.refused).toStartWith("not_in_yolo: ");
    expect(read.refused).toContain("the operator turned YOLO mode off");
    expect(read.first).toBe("open");
    expect(read.needs).toEqual(["i-2", "i-new"]);
    expect(read.added).toBe("proposed");
    expect(read.ended).toBe("ok");
    expect(read.again).toHaveLength(1);
  });

  test("a round that opened before YOLO went on decides nothing, and ends as ever", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        yield* intent(sql, "i-1", "proposed", 1);
        yield* open(store, "r1");
        yield* turnOn(store);
        return {
          decided: yield* refusal(decide(store, agentOf("r1"), "i-1", "run")),
          asked: yield* refusal(
            store.askOperator(agentOf("r1"), {
              operationId: "ask-1",
              question: "Which account?",
              suggestedAnswers: [],
              why: "Two exist.",
              intentIds: [],
            }),
          ),
          ended: yield* refusal(conclude(store, agentOf("r1"))),
        };
      }),
    );
    expect(read.decided).toStartWith("not_in_yolo: ");
    expect(read.asked).toBe("ok");
    expect(read.ended).toBe("ok");
  });

  test("what the operator settled while the round ran is not decided again, and holds nothing up", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        yield* intent(sql, "i-1", "proposed", 1);
        yield* turnOn(store);
        yield* open(store, "r1");
        yield* store.approveIntent(YOU, "i-1");
        return {
          decided: yield* refusal(
            decide(store, agentOf("r1"), "i-1", "decline"),
          ),
          status: yield* statusOf(store, "i-1"),
          ended: yield* refusal(conclude(store, agentOf("r1"))),
        };
      }),
    );
    expect(read.decided).toStartWith("not_waiting: ");
    expect(read.status).toBe("open");
    expect(read.ended).toBe("ok");
  });

  test("each wrong call says what to do, and changes nothing; a retry answers as before", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* everything(store, sql);
        yield* turnOn(store);
        yield* open(store, "r1");
        const as = agentOf("r1");
        const said = {
          unknown: yield* refusal(decide(store, as, "nope", "run")),
          bits: yield* refusal(decide(store, as, "tri-1", "run")),
          critical: yield* refusal(decide(store, as, "cra-1", "run")),
          wrong: yield* refusal(decide(store, as, "i-side", "resume")),
          reason: yield* refusal(
            decide(store, as, "i-side", "run", { reason: "  " }),
          ),
          long: yield* refusal(
            decide(store, as, "i-side", "run", { reason: "x".repeat(1001) }),
          ),
          noAnswer: yield* refusal(decide(store, as, "q-1", "answer")),
          stray: yield* refusal(
            decide(store, as, "i-side", "run", { answer: "Yes." }),
          ),
        };
        const nothing = yield* store.decisionsOf("g");
        const once = yield* decide(store, as, "i-side", "run", {
          operationId: "same",
        });
        const twice = yield* decide(store, as, "i-side", "run", {
          operationId: "same",
        });
        return {
          said,
          nothing,
          replayed: [once.replayed, twice.replayed],
          conflict: yield* refusal(
            decide(store, as, "i-side", "decline", { operationId: "same" }),
          ),
          anew: yield* refusal(decide(store, as, "i-side", "decline")),
        };
      }),
    );
    expect(read.said.unknown).toStartWith("not_waiting: ");
    expect(read.said.bits).toStartWith("not_waiting: ");
    expect(read.said.critical).toStartWith("not_waiting: ");
    expect(read.said.wrong).toContain('takes "run" or "decline"');
    expect(read.said.reason).toStartWith("reason_missing: ");
    expect(read.said.long).toContain("1001 characters");
    expect(read.said.noAnswer).toStartWith("answer: ");
    expect(read.said.stray).toStartWith("answer: ");
    expect(read.nothing).toEqual([]);
    expect(read.replayed).toEqual([false, true]);
    expect(read.conflict).toStartWith("conflict: ");
    expect(read.anew).toContain('was already decided: "run"');
  });

  test("asking the operator is refused in words that say what to do", async () => {
    const said = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        yield* turnOn(store);
        yield* open(store, "r1");
        return yield* refusal(
          store.askOperator(agentOf("r1"), {
            operationId: "ask-1",
            question: "Which account?",
            suggestedAnswers: [],
            why: "Two exist.",
            intentIds: [],
          }),
        );
      }),
    );
    expect(said).toStartWith("nobody_answers: ");
    expect(said).toContain("assumed");
  });

  test("the goal's approval setting is off meanwhile, and a flagged intent and a side-quest open with their decision", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        yield* turnOn(store);
        yield* open(store, "r1", { approval: true });
        const add = (id: string, needsApproval: boolean, sideQuest?: true) =>
          Effect.flatMap(
            store.addRoundIntent(
              agentOf("r1"),
              {
                operationId: `op-${id}`,
                goalId: "g",
                intentId: id,
                question: `Question ${id}?`,
                anchorObservationIds: [],
                addressesDimension: null,
              },
              {
                draftId: null,
                note: null,
                needsApproval,
                approvalReason: needsApproval ? "It changes stock." : null,
                workerStages: [],
                ...(sideQuest === undefined ? {} : { sideQuest }),
              },
            ),
            () => statusOf(store, id),
          );
        const side = yield* add("i-side", true, true);
        yield* later;
        const plain = yield* add("i-plain", false);
        yield* later;
        const flagged = yield* add("i-flagged", true);
        const queue = yield* store.dispatchableIntents("g");
        yield* store.turnOffYolo(YOU, "g");
        const queueOff = yield* store.dispatchableIntents("g");
        yield* turnOn(store);
        return {
          side,
          plain,
          flagged,
          queue,
          queueOff,
          made: (yield* store.decisionsOf("g")).map((made) => [
            made.kind,
            made.subjectId,
            made.decision,
            made.reason,
          ]),
          ended: yield* refusal(conclude(store, agentOf("r1"))),
        };
      }),
    );
    expect(read.plain).toBe("open");
    expect(read.flagged).toBe("open");
    expect(read.side).toBe("open");
    // The one that only the setting would have held was nobody's decision.
    expect(read.made).toEqual([
      ["approval", "i-flagged", "run", "It changes stock."],
      ["side_quest", "i-side", "run", "It changes stock."],
    ]);
    // Proposed first, a side-quest still runs after the goal's own; out of YOLO in its turn.
    expect(read.queue.map((each) => each.intentId)).toEqual([
      "i-plain",
      "i-flagged",
      "i-side",
    ]);
    expect(read.queueOff.map((each) => each.intentId)).toEqual([
      "i-side",
      "i-plain",
      "i-flagged",
    ]);
    expect(read.ended).toBe("ok");
  });
});

describe("the operator overrules", () => {
  test("each decision by its opposite; from then on the item is theirs, and no round decides it again", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* everything(store, sql);
        yield* intent(sql, "i-no", "proposed", 101);
        yield* turnOn(store);
        yield* open(store, "r1");
        const as = agentOf("r1");
        yield* decide(store, as, "i-proposed", "run");
        yield* decide(store, as, "i-no", "decline");
        yield* decide(store, as, "i-side", "decline");
        yield* decide(store, as, "i-unknown", "withdraw");
        yield* decide(store, as, "i-paused", "resume");
        yield* decide(store, as, "q-1", "answer", { answer: "Use alice." });
        yield* conclude(store, as);
        yield* store.settleRound("r1", "settled", { _tag: "supervisor" });
        yield* later;
        yield* store.rejectIntent(YOU, {
          operationId: "no",
          intentId: "i-proposed",
          reason: "Not on the live shop.",
        });
        yield* store.reopenIntent(YOU, "i-no");
        yield* store.reopenIntent(YOU, "i-unknown");
        yield* store.reopenQuestion({
          targetId: TARGET,
          goalId: "g",
          questionId: "q-1",
          callerScope: YOU.callerScope,
        });
        yield* open(store, "r2");
        return {
          made: (yield* store.decisionsOf("g")).map((made) => [
            made.subjectId,
            made.overruledBy,
          ]),
          // The question waits again: for them.
          needs: yield* needs(store),
          list: ids(yield* store.waitingItems("g")),
          again: yield* refusal(
            decide(store, agentOf("r2"), "q-1", "answer", { answer: "Bob." }),
          ),
          ended: yield* refusal(conclude(store, agentOf("r2"))),
        };
      }),
    );
    expect(read.made).toEqual([
      ["q-1", "plan.question.reopened"],
      ["i-paused", null],
      ["i-unknown", "intent.reopened"],
      ["i-side", null],
      ["i-no", "intent.reopened"],
      ["i-proposed", "intent.rejected"],
    ]);
    // Its unknown outcome is theirs again too, as its reopening left it.
    expect(read.needs).toEqual(["cra-1", "q-1", "i-unknown"]);
    expect(read.list).toEqual([]);
    expect(read.again).toContain("the operator has decided q-1 themselves");
    expect(read.ended).toBe("ok");
  });

  test("the operator's answer after the agent's stands, and the agent's stays as an earlier one", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* everything(store, sql);
        yield* turnOn(store);
        yield* open(store, "r1");
        yield* decide(store, agentOf("r1"), "q-1", "answer", {
          answer: "Use alice.",
        });
        yield* store.answerQuestion(
          {
            targetId: TARGET,
            goalId: "g",
            callerScope: `${TARGET}/goal/g/ses-1`,
          },
          { operationId: "ans-1", questionId: "q-1", answer: "Use bob." },
        );
        return {
          question: (yield* store.plannerQuestions("g"))[0],
          made: (yield* store.decisionsOf("g"))[0],
          list: ids(yield* store.waitingItems("g")).includes("q-1"),
          again: yield* refusal(
            decide(store, agentOf("r1"), "q-1", "answer", {
              answer: "Alice after all.",
            }),
          ),
        };
      }),
    );
    expect(read.question?.state).toBe("answered");
    expect(JSON.stringify(read.question)).toContain("Use bob.");
    expect(read.made).toMatchObject({
      decision: "answer",
      answer: "Use alice.",
      overruledBy: "plan.question.answered",
    });
    expect(read.list).toBe(false);
    expect(read.again).toStartWith("not_waiting: ");
  });

  test("an intent an agent approved and a later round withdraws is no operator's intent; one the operator reopened is", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        for (const id of ["i-1", "i-2"]) {
          yield* intent(sql, id, "proposed", 1);
          yield* sql`UPDATE intents SET promotion = '{"approvalBy":"main_agent"}'
              WHERE id = ${id}`;
        }
        yield* turnOn(store);
        yield* open(store, "r1");
        const as = agentOf("r1");
        yield* decide(store, as, "i-1", "run");
        yield* decide(store, as, "i-2", "decline");
        yield* store.reopenIntent(YOU, "i-2");
        const withdraw = (intentId: string) =>
          refusal(
            store.withdrawIntent(as, {
              operationId: `w-${intentId}`,
              intentId,
              attemptIds: [],
              reason: "Answered elsewhere.",
            }),
          );
        return [yield* withdraw("i-1"), yield* withdraw("i-2")];
      }),
    );
    expect(read[0]).not.toContain("operators_intent");
    expect(read[1]).toStartWith("operators_intent: ");
  });
});

describe("the fallback main agent", () => {
  test("decides what is left, and decides its main agent's item anew only while nothing began on it", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* everything(store, sql);
        yield* intent(sql, "i-run", "proposed", 102);
        yield* turnOn(store);
        yield* open(store, "r1");
        const main = agentOf("r1");
        const fallback = agentOf("r1", true);
        yield* decide(store, main, "i-proposed", "decline");
        yield* decide(store, main, "i-side", "run");
        yield* decide(store, main, "i-run", "run");
        yield* decide(store, main, "q-1", "decline");
        // One of them has started since.
        yield* sql`UPDATE intents SET status = 'claimed', claimed_by_attempt_id = 'att-x'
            WHERE id = 'i-run'`;
        const anew = {
          declined: yield* refusal(
            decide(store, fallback, "i-proposed", "run"),
          ),
          ran: yield* refusal(decide(store, fallback, "i-side", "decline")),
          started: yield* refusal(decide(store, fallback, "i-run", "decline")),
          same: yield* refusal(decide(store, fallback, "i-side", "decline")),
          question: yield* refusal(
            decide(store, fallback, "q-1", "answer", { answer: "Use bob." }),
          ),
          left: yield* refusal(decide(store, fallback, "i-paused", "withdraw")),
          mainAgain: yield* refusal(decide(store, main, "i-paused", "resume")),
        };
        return {
          anew,
          states: [
            yield* statusOf(store, "i-proposed"),
            yield* statusOf(store, "i-side"),
            yield* statusOf(store, "i-run"),
          ],
          question: (yield* store.plannerQuestions("g"))[0]?.state,
          made: (yield* store.decisionsOf("g")).map((made) => [
            made.subjectId,
            made.decision,
            made.agent,
          ]),
          kept: yield* sql`SELECT COUNT(*) AS n FROM waiting_decisions
              WHERE replaced_at IS NOT NULL`,
        };
      }),
    );
    expect(read.anew).toMatchObject({
      declined: "ok",
      ran: "ok",
      question: "ok",
      left: "ok",
    });
    expect(read.anew.started).toStartWith("already_started: ");
    // Its own decision is not decided twice.
    expect(read.anew.same).toStartWith("not_waiting: ");
    expect(read.anew.mainAgain).toStartWith("not_waiting: ");
    expect(read.states).toEqual(["open", "rejected", "claimed"]);
    expect(read.question).toBe("answered");
    expect(read.made).toEqual([
      ["i-paused", "withdraw", "fallback"],
      ["q-1", "answer", "fallback"],
      ["i-side", "decline", "fallback"],
      ["i-proposed", "run", "fallback"],
      ["i-run", "run", "main"],
    ]);
    expect(read.kept).toEqual([{ n: 3 }]);
  });

  test("what the operator overruled meanwhile, and what the main agent of an earlier round decided, is not its to decide anew", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* everything(store, sql);
        yield* turnOn(store);
        yield* open(store, "r1");
        for (const [id, what] of [
          ["i-proposed", "decline"],
          ["i-side", "run"],
          ["i-paused", "withdraw"],
          ["i-unknown", "withdraw"],
          ["q-1", "decline"],
        ] as const)
          yield* decide(store, agentOf("r1"), id, what);
        yield* store.reopenIntent(YOU, "i-proposed");
        const overruled = yield* refusal(
          decide(store, agentOf("r1", true), "i-proposed", "decline"),
        );
        yield* conclude(store, agentOf("r1"));
        yield* store.settleRound("r1", "settled", { _tag: "supervisor" });
        yield* later;
        yield* open(store, "r2");
        return {
          overruled,
          earlier: yield* refusal(
            decide(store, agentOf("r2", true), "i-side", "decline"),
          ),
          states: [
            yield* statusOf(store, "i-proposed"),
            yield* statusOf(store, "i-side"),
          ],
        };
      }),
    );
    expect(read.overruled).toStartWith("not_waiting: the operator has decided");
    expect(read.earlier).toStartWith("not_waiting: ");
    expect(read.states).toEqual(["open", "open"]);
  });
});

describe("a butler judges constraints itself", () => {
  const seedRule = (
    sql: SqlClient.SqlClient,
    id: string,
    status = "pending",
    kind = "policy",
  ) =>
    sql`INSERT INTO constraints (id, target_id, node_id, kind, rule, why, status, created_by,
          goal_id, intent_id, attempt_id, caller_scope, operation_id, created_at)
        VALUES (${id}, ${TARGET}, NULL, ${kind}, ${`Rule ${id}.`}, 'the page says so',
          ${status}, 'worker', 'g', 'i-1', 'att', 's', ${id}, 5)`;
  const judge = (
    store: Store,
    constraintId: string,
    decision: "approve" | "reject",
  ) =>
    store.judgeConstraint(butlerOf("r1"), {
      operationId: `j-${constraintId}`,
      constraintId,
      decision,
      duplicateOf: null,
      remark: `Because of ${constraintId}.`,
      inYolo: true,
    });

  test("a policy, and one an earlier butler had sent on: approved or rejected, listed, off Needs you, and the operator can turn each round", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        yield* intent(sql, "i-1", "open", 1);
        yield* seedRule(sql, "con-a");
        yield* seedRule(sql, "con-b", "operator_review");
        const waiting = yield* store.waitingConstraintCount(TARGET);
        yield* turnOn(store);
        const inYolo = yield* store.waitingConstraintCount(TARGET);
        yield* open(store, "r1");
        const a = yield* judge(store, "con-a", "approve");
        const b = yield* judge(store, "con-b", "reject");
        const made = (yield* store.decisionsOf("g")).map((each) => [
          each.subjectId,
          each.decision,
          each.agent,
          each.about,
        ]);
        yield* store.retireConstraint(TARGET, "con-a");
        yield* store.approveConstraint(TARGET, "con-b");
        return {
          waiting,
          inYolo,
          states: [a.status, b.status],
          made,
          after: (yield* store.decisionsOf("g")).map((each) => [
            each.subjectId,
            each.subjectState,
            each.overruledBy,
          ]),
        };
      }),
    );
    expect(read.waiting).toBe(1);
    expect(read.inYolo).toBe(0);
    expect(read.states).toEqual(["approved", "rejected"]);
    expect(read.made).toEqual([
      ["con-b", "reject", "butler", "Rule con-b."],
      ["con-a", "approve", "butler", "Rule con-a."],
    ]);
    expect(read.after).toEqual([
      ["con-b", "approved", "constraint.approved"],
      ["con-a", "retired", "constraint.retired"],
    ]);
  });

  test("turned off while it judges: the policy goes to the operator, and nothing is listed as decided", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        yield* intent(sql, "i-1", "open", 1);
        yield* seedRule(sql, "con-a");
        yield* seedRule(sql, "con-b");
        yield* turnOn(store);
        yield* open(store, "r1");
        yield* store.turnOffYolo(YOU, "g");
        const a = yield* judge(store, "con-a", "approve");
        const b = yield* judge(store, "con-b", "reject");
        return [a.status, b.status, (yield* store.decisionsOf("g")).length];
      }),
    );
    expect(read).toEqual(["operator_review", "operator_review", 0]);
  });
});

describe("what could not be checked", () => {
  test("one whose check runs is not given up: that check still settles it", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        yield* intent(sql, "i-1", "open", 1);
        yield* attempt(sql, "att", "i-1", "succeeded", 1, 2);
        yield* triage(sql, "tri-1", "i-1", "pending", 5);
        yield* turnOn(store);
        yield* sql`INSERT INTO triage_runs (id, triage_id, target_id, number, trigger, started_at)
            VALUES ('run-1', 'tri-1', ${TARGET}, 1, 'operator', 6)`;
        const claim = { kind: "triage_pending", id: "tri-1" } as const;
        const running = yield* store.markUnchecked(claim, "No verdict twice.");
        yield* sql`UPDATE triage_runs SET ended_at = 7 WHERE id = 'run-1'`;
        const ended = yield* store.markUnchecked(claim, "No verdict twice.");
        return [running, ended?.intentId];
      }),
    );
    expect(read).toEqual([undefined, "i-1"]);
  });

  test("marked unchecked it leaves every list of what waits, says so, and the operator can still settle it", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        yield* intent(sql, "i-1", "open", 1);
        yield* attempt(sql, "att", "i-1", "succeeded", 1, 2);
        yield* triage(sql, "tri-1", "i-1", "pending", 5);
        yield* report(sql, "rpt-1", "i-1", "review_failed", 6);
        const claim = { kind: "triage_pending", id: "tri-1" } as const;
        const review = { kind: "report_waiting", id: "rpt-1" } as const;
        // Off: the operator's, so nothing is given up.
        const off = yield* store.markUnchecked(claim, "No verdict twice.");
        const before = yield* needs(store);
        yield* turnOn(store);
        const lists = [
          (yield* store.pendingTriagesOfGoal("g")).length,
          (yield* store.failedReportsOfGoal("g")).length,
        ];
        const marked = [
          yield* store.markUnchecked(claim, "No verdict twice."),
          yield* store.markUnchecked(review, "No verdict twice."),
          yield* store.markUnchecked(claim, "No verdict twice."),
        ];
        const made = (yield* store.decisionsOf("g")).map((each) => [
          each.kind,
          each.decision,
          each.agent,
          each.roundNumber,
        ]);
        yield* store.turnOffYolo(YOU, "g");
        return {
          off,
          before,
          lists,
          marked,
          made,
          left: [
            (yield* store.pendingTriagesOfGoal("g")).length,
            (yield* store.failedReportsOfGoal("g")).length,
          ],
          // Turned off again, neither waits for anybody: what was given up stays so.
          needs: yield* needs(store),
          stays: yield* sql`SELECT status FROM observation_triage
              UNION ALL SELECT state FROM report_submissions`,
        };
      }),
    );
    expect(read.off).toBeUndefined();
    expect(read.before).toEqual(["tri-1", "rpt-1"]);
    expect(read.lists).toEqual([1, 1]);
    expect(read.marked).toEqual([
      { intentId: "i-1", goalId: "g" },
      { intentId: "i-1", goalId: "g" },
      undefined,
    ]);
    expect(read.made).toEqual([
      ["report_waiting", "unchecked", "bit", null],
      ["triage_pending", "unchecked", "bit", null],
    ]);
    expect(read.left).toEqual([0, 0]);
    expect(read.needs).toEqual([]);
    expect(read.stays).toEqual([
      { status: "pending" },
      { status: "review_failed" },
    ]);
  });
});

describe("two rounds in a row stopped", () => {
  const stopped = (store: Store, roundId: string) =>
    Effect.gen(function* () {
      yield* open(store, roundId);
      yield* store.recordSafetyStop(roundId, MAIN, {
        at: 5,
        words: "Flagged: shop.",
      });
      const settled = yield* store.settleRound(roundId, "settled", {
        _tag: "supervisor",
      });
      yield* later;
      return settled.pausedGoal === true;
    });
  const quiet = (store: Store, roundId: string) =>
    Effect.gen(function* () {
      yield* open(store, roundId);
      yield* conclude(store, agentOf(roundId));
      yield* store.settleRound(roundId, "settled", { _tag: "supervisor" });
      yield* later;
    });

  test("in YOLO mode bit pauses the goal at the second, as itself and with the reason; after a Resume it counts anew", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        // Stopped before YOLO went on: no part of it.
        const before = [
          yield* stopped(store, "r1"),
          yield* stopped(store, "r2"),
        ];
        yield* turnOn(store);
        const first = [yield* stopped(store, "r3")];
        yield* quiet(store, "r4");
        const after = [
          yield* stopped(store, "r5"),
          yield* stopped(store, "r6"),
        ];
        const paused = yield* store.loadGoal("g");
        const round = yield* store.loadRound("r6");
        yield* store.setGoalPaused(YOU, "g", false);
        yield* later;
        return {
          before,
          first,
          after,
          paused,
          round,
          needs: paused?.needsYou.map((each) => each.kind),
          resumed: [yield* stopped(store, "r7")],
        };
      }),
    );
    expect(STOPS_BEFORE_PAUSE).toBe(2);
    expect(read.before).toEqual([false, false]);
    expect(read.first).toEqual([false]);
    expect(read.after).toEqual([false, true]);
    expect(read.paused).toMatchObject({
      status: "paused",
      pausedByPlanner: { agent: "bit", roundId: "r6", constraint: null },
    });
    expect(read.paused?.pausedByPlanner?.reason).toContain(
      "The last 2 planner rounds were stopped",
    );
    expect(read.needs).toEqual(["goal_paused"]);
    // Still in YOLO mode: the pause is the goal's.
    expect(read.paused?.yolo).not.toBeNull();
    expect(read.resumed).toEqual([false]);
  });
});

describe("the goal agent's question", () => {
  const WRITER = {
    targetId: TARGET,
    goalId: "g",
    goalSessionId: "gs-1",
    callerScope: `${TARGET}/goal/g/gs-1`,
  };
  const ask = (
    store: Store,
    requestId: string,
    over: { operationId?: string; summary?: string } = {},
  ) =>
    store.openYoloRequest(WRITER, {
      requestId,
      operationId: over.operationId ?? `op-${requestId}`,
      summary: over.summary ?? "The logins are saved.",
    });

  test("one stands at a time; it settles once, is told once, and asks nothing while YOLO is on or the goal is over", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        const first = yield* ask(store, "yrq_1");
        const replay = yield* ask(store, "yrq_x", { operationId: "op-yrq_1" });
        const conflict = yield* refusal(
          ask(store, "yrq_x", { operationId: "op-yrq_1", summary: "Other." }),
        );
        const second = yield* refusal(ask(store, "yrq_2"));
        const standing = yield* store.openYoloRequestOf("gs-1");
        const settled = [
          (yield* store.settleYoloRequest("yrq_1", "not_yet", "Later."))?.state,
          yield* store.settleYoloRequest("yrq_1", "turned_on", null),
        ];
        const untold = (yield* store.untoldYoloRequests).length;
        yield* store.markYoloRequestTold("yrq_1");
        const told = (yield* store.untoldYoloRequests).length;
        yield* turnOn(store);
        const on = yield* refusal(ask(store, "yrq_3"));
        yield* sql`UPDATE goals SET status = 'ended' WHERE id = 'g'`;
        return {
          first,
          replay,
          conflict,
          second,
          standing,
          settled,
          untold,
          told,
          on,
          ended: yield* refusal(ask(store, "yrq_4")),
          pending: yield* store.pendingYoloRequests,
        };
      }),
    );
    expect(read.first.request.state).toBe("pending");
    expect([read.first.replayed, read.replay.replayed]).toEqual([false, true]);
    expect(read.replay.request.requestId).toBe("yrq_1");
    expect(read.conflict).toStartWith("conflict: ");
    expect(read.second).toStartWith("request_open: ");
    expect(read.standing?.requestId).toBe("yrq_1");
    expect(read.settled).toEqual(["not_yet", undefined]);
    expect([read.untold, read.told]).toEqual([1, 0]);
    expect(read.on).toStartWith("already_on: ");
    expect(read.ended).toStartWith("goal_ended: ");
    expect(read.pending).toEqual([]);
  });
});
