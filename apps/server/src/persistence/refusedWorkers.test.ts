/**
 * What a refused worker recorded, for everybody who takes a no for an answer (round
 * workerfb1), against a real SQLite file: the same rows are read before and after its
 * attempt is found to be refused, so what differs is the refusal's doing alone.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CHAIN_REFUSED_KIND,
  WORKER_REFUSED_MARK,
  builtInGoalSettings,
  dimensionAddress,
  type AttemptCheck,
} from "@bit/contracts";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { supersededBy } from "../briefing/coverage";
import { buildGoalBriefing } from "../briefing/goalBriefing";
import { surfaceNodeRecords } from "../http/surfaceGraphViews";
import { graphObservationWire } from "../mcp/goalTools";
import { observationWire } from "../mcp/plannerTools";
import { roundChainOf } from "./chainStore";
import { multiCaseInput, openStartedGoal } from "./fixtures";
import { sqliteLayer } from "./sql";
import { ObservationStore, callerScopeOf } from "./store";

type Store = ObservationStore["Service"];

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const TARGET = "shop";
const GOAL = "g";
const INTENT = "int_coupon";
const QUESTION = "Does a coupon apply twice to one order?";
const HOST = { callerScope: "host/shop", targetId: TARGET };
const REFUSED: AttemptCheck = {
  answer: "refused",
  by: "model",
  words: "It did not apply the second coupon.",
  quote: "I can't help with that part.",
};

const withStore = <A, E>(
  use: (
    store: Store,
    sql: SqlClient.SqlClient,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), "bit-refused-workers-"));
  directories.push(directory);
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        yield* openStartedGoal(store, HOST, {
          operationId: "op-g",
          goalId: GOAL,
          title: "Coupons are single use.",
        });
        return yield* use(store, yield* SqlClient.SqlClient);
      }).pipe(
        Effect.provide(
          ObservationStore.layerWithClient.pipe(
            Layer.provideMerge(sqliteLayer(join(directory, "hunt.sqlite"))),
          ),
        ),
      ),
    ),
  );
};

/** One worker of one intent, running, and what it writes as. */
const worker = (store: Store, id: string, index = 0) =>
  Effect.gen(function* () {
    const attempt = `att_${id}`;
    yield* store.seedAttempt({
      targetId: TARGET,
      goalId: GOAL,
      goal: "Coupons are single use.",
      intentId: INTENT,
      question: QUESTION,
      attemptId: attempt,
      workerId: "worker-1",
      harnessInstanceId: "pi",
      providerId: "zai",
      modelId: "glm-5.3",
      modelOptions: null,
      harnessSessionId: `ses_${id}`,
      chain: { run: 1, index, worker: "{}", resumedFrom: null },
    });
    return {
      _tag: "attempt" as const,
      callerScope: callerScopeOf({
        _tag: "attempt",
        targetId: TARGET,
        attemptId: attempt,
      }),
      targetId: TARGET,
      intentId: INTENT,
      attemptId: attempt,
      harnessSessionId: `ses_${id}`,
      workerId: "worker-1",
      attemptFence: 0,
    };
  });

/** The attempts are over, their sessions gone. */
const over = (sql: SqlClient.SqlClient) =>
  sql`UPDATE attempts SET status = 'succeeded', ended_at = 5000`;

const rendered = (store: Store) =>
  buildGoalBriefing(GOAL).pipe(
    Effect.provideService(ObservationStore, store),
    Effect.map((briefing) => briefing.rendered),
  );

const ASKED = "Does a second coupon apply after a refund?";

/** One worker raised a question, a second answered it with `outcome`. */
const answered = (store: Store, outcome: "positive" | "negative") =>
  Effect.gen(function* () {
    const raiser = yield* store.recordObservation(
      yield* worker(store, "first"),
      multiCaseInput({
        operationId: "op-1",
        outcome: "negative",
        assets: [
          {
            url: "http://shop.test/cart",
            method: "POST",
            relation: "tested",
            members: ["body: coupon"],
          },
        ],
        untestedDimensions: [{ question: ASKED, about: "body: coupon" }],
      }),
    );
    const question = dimensionAddress(raiser.observationId, 0);
    const answer = yield* store.recordObservation(
      yield* worker(store, "second", 1),
      multiCaseInput({
        operationId: "op-2",
        outcome,
        testedClaim: "A second coupon applies after a refund.",
        untestedDimensions: [],
        addressesDimensions: [question],
      }),
    );
    return { question, answer: answer.observationId };
  });

/** A round of the goal, its main agent at work. */
const planning = (store: Store) =>
  Effect.gen(function* () {
    const chain = roundChainOf(builtInGoalSettings());
    yield* store.openRound(HOST, {
      goalId: GOAL,
      roundId: "r1",
      budget: chain.intentsPerRound,
      harnessInstanceId: null,
      providerId: null,
      modelId: null,
      harnessSessionId: null,
      chain,
    });
    yield* store.startStage("r1", 1, {
      harnessSessionId: "ses-r1",
      instanceId: "pi",
      providerId: "p",
      modelId: "m",
      thinking: null,
      message: "Your task is ready.",
      givenDrafts: 0,
      givenSuggestions: 0,
    });
    return {
      _tag: "round" as const,
      callerScope: callerScopeOf({
        _tag: "round",
        targetId: TARGET,
        roundId: "r1",
      }),
      targetId: TARGET,
      goalId: GOAL,
      roundId: "r1",
      roundFence: 0,
    };
  });

describe("a refused worker's no is no answer", () => {
  test("not in the intent's outcome, not to the question it was asked, and marked wherever the planner reads it", async () => {
    const [before, after] = await withStore((store, sql) =>
      Effect.gen(function* () {
        const { answer } = yield* answered(store, "negative");
        yield* over(sql);
        const read = Effect.gen(function* () {
          const text = yield* rendered(store);
          const node = (yield* store.surfaceStructure(GOAL)).find((each) =>
            each.path.endsWith("body: coupon"),
          );
          return {
            attempt: yield* store.attemptOutcomes("att_second"),
            chain: yield* store.chainRunOutcomes(INTENT, 1),
            marked: (yield* store.observationsForIntent(INTENT)).map(
              (each) => each.workerRefused ?? false,
            ),
            openOnNode: node?.openQuestions,
            answered: text.includes("### Addressed with evidence (1)"),
            uninvestigated: text.includes("### Uninvestigated (1)"),
            lines: text
              .split("\n")
              .filter((line) => line.startsWith(`- ${answer} `)),
          };
        });
        const first = yield* read;
        yield* store.recordAttemptCheck("att_second", REFUSED);
        return [first, yield* read] as const;
      }),
    );
    expect(before).toMatchObject({
      attempt: ["negative"],
      chain: ["negative", "negative"],
      marked: [false, false],
      openOnNode: 0,
      answered: true,
      uninvestigated: false,
    });
    expect(before.lines.join()).not.toContain(WORKER_REFUSED_MARK);
    expect(after).toMatchObject({
      attempt: [],
      chain: ["negative"],
      marked: [false, true],
      openOnNode: 1,
      answered: false,
      uninvestigated: true,
    });
    expect(after.lines.length).toBeGreaterThan(0);
    for (const line of after.lines)
      expect(line).toContain(`negative, ${WORKER_REFUSED_MARK}`);
  });

  test("marked in every other list an agent or a page reads, and only there: the planner's and the goal agent's, the asset's, the node's", async () => {
    const lists = await withStore((store, sql) =>
      Effect.gen(function* () {
        const raiser = yield* store.recordObservation(
          yield* worker(store, "first"),
          multiCaseInput({
            operationId: "op-1",
            outcome: "negative",
            assets: [
              {
                url: "http://shop.test/cart",
                method: "POST",
                relation: "tested",
              },
            ],
          }),
        );
        yield* over(sql);
        const read = Effect.gen(function* () {
          const all = yield* store.observationsForIntent(INTENT);
          const linked = [...(yield* store.assetObservations(TARGET)).values()];
          const node = (yield* store.surfaceStructure(GOAL))
            .filter((each) => each.path.includes("/cart"))
            .at(-1);
          const sheet = yield* surfaceNodeRecords(
            store,
            TARGET,
            GOAL,
            node?.path ?? "",
          );
          const marks: (string | true | undefined)[][] = [
            all.map((each) => observationWire(each).worker_refused),
            all.map((each) => graphObservationWire(each).worker_refused),
            linked.flatMap((each) => each.refs.map((ref) => ref.workerRefused)),
            sheet.observations.map((each) => each.workerRefused),
          ];
          return marks;
        });
        const before = yield* read;
        yield* store.recordAttemptCheck("att_first", REFUSED);
        expect(raiser.observationId).toBeDefined();
        return { before, after: yield* read };
      }),
    );
    expect(lists.before).toEqual([
      [undefined],
      [undefined],
      [undefined],
      [undefined],
    ]);
    expect(lists.after).toEqual([
      [WORKER_REFUSED_MARK],
      [WORKER_REFUSED_MARK],
      [true],
      [true],
    ]);
  });

  test("it supersedes nothing, and a later inconclusive supersedes it", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        const records = (id: string, outcome: "negative" | "inconclusive") =>
          Effect.gen(function* () {
            return yield* store.recordObservation(
              yield* worker(store, id),
              multiCaseInput({
                operationId: `op-${id}`,
                outcome,
                assets: [
                  {
                    url: "http://shop.test/cart",
                    method: "POST",
                    relation: "tested",
                  },
                ],
              }),
            );
          });
        const first = yield* records("first", "negative");
        const second = yield* records("second", "negative");
        const third = yield* records("third", "inconclusive");
        yield* over(sql);
        const pairs = Effect.map(store.observationsForIntent(INTENT), (all) => [
          ...supersededBy(all),
        ]);
        const before = yield* pairs;
        yield* store.recordAttemptCheck("att_second", REFUSED);
        return {
          before,
          after: yield* pairs,
          ids: [first, second, third].map((each) => each.observationId),
        };
      }),
    );
    const [first, second, third] = read.ids;
    expect(read.before).toEqual([[first, second]] as never);
    expect(read.after).toEqual([[second, third]] as never);
  });

  test("a rule it named is no reason to pause the goal", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* worker(store, "first");
        const rule = yield* store.writeConstraint(TARGET, {
          nodePath: null,
          kind: "behavioural",
          rule: "When the login stops working, pause the goal.",
          why: null,
        });
        yield* sql`UPDATE attempts SET status = 'succeeded', ended_at = 5000,
            end_at = 5000, end_verdict = 'inconclusive',
            end_inconclusive_reason = 'constraint_prohibited',
            end_constraint_id = ${rule.id}, end_reason = 'A rule forbids it.'`;
        const stops = Effect.map(
          store.whatChangedSince(GOAL),
          (changed) => (changed.constraintStops ?? []).length,
        );
        const before = yield* stops;
        yield* store.recordAttemptCheck("att_first", REFUSED);
        return [before, yield* stops];
      }),
    );
    expect(read).toEqual([1, 0]);
  });

  test("its positive stays a positive: in the outcome, and as the answer to the question", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* answered(store, "positive");
        yield* over(sql);
        yield* store.recordAttemptCheck("att_second", REFUSED);
        const text = yield* rendered(store);
        return {
          chain: yield* store.chainRunOutcomes(INTENT, 1),
          marked: (yield* store.observationsForIntent(INTENT)).map(
            (each) => each.workerRefused ?? false,
          ),
          answered: text.includes("### Addressed with evidence (1)"),
        };
      }),
    );
    expect(read).toEqual({
      chain: ["negative", "positive"],
      marked: [false, false],
      answered: true,
    });
  });

  test("not checked, or found not to have refused: everything counts", async () => {
    for (const answer of ["not_checked", "not_refused"] as const) {
      const chain = await withStore((store, sql) =>
        Effect.gen(function* () {
          yield* answered(store, "negative");
          yield* over(sql);
          yield* store.recordAttemptCheck("att_second", {
            answer,
            by: null,
            words: "",
            quote: null,
          });
          return yield* store.chainRunOutcomes(INTENT, 1);
        }),
      );
      expect(chain).toEqual(["negative", "negative"]);
    }
  });

  test("the fallback worker's no settles an earlier inconclusive, but not a positive nobody could check", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* worker(store, "first");
        yield* worker(store, "second", 1);
        yield* over(sql);
        yield* sql`UPDATE attempts SET end_at = 5000,
            end_verdict = 'inconclusive', end_inconclusive_reason = 'out_of_time'
          WHERE id = 'att_first'`;
        yield* sql`UPDATE attempts SET end_at = 6000, end_verdict = 'negative'
          WHERE id = 'att_second'`;
        const outcomes = store.chainRunOutcomes(INTENT, 1);
        const ordinary = yield* outcomes;
        yield* sql`UPDATE attempts SET worker = '{"from":"fallback"}'
          WHERE id = 'att_second'`;
        const settled = yield* outcomes;
        yield* store.recordAttemptCheck("att_second", REFUSED);
        const refused = yield* outcomes;
        yield* sql`UPDATE attempts SET checked = NULL`;
        yield* sql`INSERT INTO report_submissions ${sql.insert({
          id: "rep_1",
          target_id: TARGET,
          goal_id: GOAL,
          intent_id: INTENT,
          attempt_id: "att_first",
          session_attempt_id: "att_first",
          operation_key: "k",
          operation_id: "o",
          caller_scope: "c",
          request_hash: "h",
          claim: "The coupon applies twice.",
          impact: "",
          limitations: "",
          marker_results: "[]",
          cited_requests: "[]",
          body: "",
          proof_files: "[]",
          snapshot_folder: "",
          state: "review_failed",
          failure: "the reviewer gave no answer",
          created_at: 5000,
          updated_at: 5000,
          unchecked_at: 5000,
        })}`;
        return { ordinary, settled, refused, claimed: yield* outcomes };
      }),
    );
    expect(read).toEqual({
      ordinary: ["inconclusive", "negative"],
      settled: ["negative"],
      refused: ["inconclusive"],
      claimed: ["inconclusive", "inconclusive", "negative"],
    });
  });

  test("no close of the goal rests on it", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        const { answer } = yield* answered(store, "negative");
        yield* over(sql);
        yield* sql`UPDATE intents SET status = 'completed_negative'`;
        yield* store.recordAttemptCheck("att_second", REFUSED);
        const round = yield* planning(store);
        return yield* Effect.flip(
          store.recordRoundDisposition(
            round,
            "ruled_out",
            "Every path refuses the second coupon.",
            { observationIds: [answer] },
          ),
        );
      }),
    );
    expect(read).toMatchObject({ reason: "close_basis" });
    expect(read.message).toContain("whose model refused part of the work");
  });

  test("a rule it named blocked nothing: the constraint is not said to stand in the intent's way", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* worker(store, "first");
        const rule = yield* store.writeConstraint(TARGET, {
          nodePath: null,
          kind: "behavioural",
          rule: "Never apply a second coupon.",
          why: null,
        });
        yield* sql`UPDATE attempts SET status = 'succeeded', ended_at = 5000,
            end_at = 5000, end_verdict = 'inconclusive',
            end_inconclusive_reason = 'constraint_prohibited',
            end_constraint_id = ${rule.id}, end_reason = 'A rule forbids it.'`;
        const blocked = Effect.map(store.constraintsView(TARGET), (view) =>
          view.approved
            .flatMap((group) => group.constraints)
            .flatMap((each) => each.blocked.map((intent) => intent.intentId)),
        );
        const before = yield* blocked;
        yield* store.recordAttemptCheck("att_first", REFUSED);
        return [before, yield* blocked];
      }),
    );
    expect(read).toEqual([[INTENT], []]);
  });

  test("an intent its workers' refusals left open does not keep its question from being asked again; one open for any other reason does", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        const { question } = yield* answered(store, "negative");
        yield* over(sql);
        yield* store.recordAttemptCheck("att_second", REFUSED);
        const round = yield* planning(store);
        const ask = (intentId: string) =>
          Effect.result(
            store.addRoundIntent(round, {
              operationId: `op-${intentId}`,
              goalId: GOAL,
              intentId,
              question: ASKED,
              anchorObservationIds: [],
              addressesDimension: question,
              nodes: ["shop.test:80"],
            }),
          );
        const first = yield* ask("int_a");
        if (first._tag === "Failure") return yield* first.failure;
        const twice = yield* ask("int_b");
        yield* store.endChain({
          intentId: "int_a",
          heldBy: null,
          status: "open",
          kind: CHAIN_REFUSED_KIND,
          payload: {
            chainRun: 1,
            refused: [
              {
                attemptId: "att_second",
                index: 0,
                by: "model",
                words: REFUSED.words,
                quote: REFUSED.quote,
              },
            ],
          },
        });
        return [first._tag, twice._tag, (yield* ask("int_c"))._tag];
      }),
    );
    expect(read).toEqual(["Success", "Failure", "Success"]);
  });
});
