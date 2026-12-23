/**
 * A goal's definition and how a planner ends it, against a real SQLite file (round goaldef).
 *
 * - The definition: "Ends on a finding" (ticked unless said otherwise) and the two optional
 *   criteria are stored with the goal, read back with it, and edited by the goal agent.
 * - A met close states its basis. A goal that ends on a finding closes met only on an
 *   accepted finding of its own; a knowledge goal may close met with no finding and the
 *   reason.
 * - A ruled-out close ends the goal Not met on negative observations of its own, and only
 *   once no intent is open or claimed and no positive is unsettled.
 * - `no_useful_next_action` ends nothing.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer } from "effect";

import { multiCaseInput, openStartedGoal } from "./fixtures";
import { sqliteLayer } from "./sql";
import {
  ObservationStore,
  callerScopeOf,
  type AttemptCaller,
  type GoalCaller,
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
  const directory = mkdtempSync(join(tmpdir(), "bit-goal-definition-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const onStore = <A, E>(
  path: string,
  use: (store: Store) => Effect.Effect<A, E>,
): Promise<A> =>
  Effect.runPromise(
    Effect.flatMap(ObservationStore, use).pipe(
      Effect.scoped,
      Effect.provide(
        ObservationStore.layerWithClient.pipe(
          Layer.provideMerge(sqliteLayer(path)),
        ),
      ),
    ),
  );

/** A statement no store operation makes: a row another part of bit would have written. */
const raw = (path: string, statement: string, ...values: unknown[]) =>
  Effect.sync(() => {
    const db = new Database(path);
    try {
      db.query(statement).run(...(values as never[]));
    } finally {
      db.close();
    }
  });

const TARGET = "shop";
const HOST = { callerScope: "host/shop", targetId: TARGET };
const GOAL = "g";
const ROUND = "rnd-1";

const roundCaller = (goalId = GOAL, roundId = ROUND): RoundCaller => ({
  _tag: "round",
  callerScope: callerScopeOf({ _tag: "round", targetId: TARGET, roundId }),
  targetId: TARGET,
  goalId,
  roundId,
  roundFence: 0,
});

const goalCaller = (goalId = GOAL): GoalCaller => ({
  _tag: "goal",
  callerScope: callerScopeOf({
    _tag: "goal",
    targetId: TARGET,
    goalId,
    goalSessionId: "gs-1",
  }),
  targetId: TARGET,
  goalId,
  goalSessionId: "gs-1",
});

const attemptCaller = (name: string): AttemptCaller => ({
  _tag: "attempt",
  callerScope: `${TARGET}/att-${name}`,
  targetId: TARGET,
  intentId: `i-${name}`,
  attemptId: `att-${name}`,
  harnessSessionId: `ses_${name}`,
  workerId: "w",
  attemptFence: 0,
});

const TITLE = "Can a coupon be applied twice to one order?";

const open = (
  store: Store,
  definition: {
    endsOnFinding?: boolean;
    positiveCriterion?: string;
    negativeCriterion?: string;
  } = {},
  goalId = GOAL,
) =>
  openStartedGoal(store, HOST, {
    operationId: `op-${goalId}`,
    goalId,
    title: TITLE,
    ...definition,
  });

const openRound = (store: Store, goalId = GOAL, roundId = ROUND) =>
  store.openRound(HOST, {
    goalId,
    roundId,
    budget: 3,
    harnessInstanceId: null,
    providerId: null,
    modelId: null,
    harnessSessionId: null,
  });

/**
 * One intent of the goal, worked by one attempt that recorded one observation; the intent
 * is then left `status` (a worker's run would have completed it, which is not this suite's
 * subject).
 */
const observed = (
  store: Store,
  path: string,
  name: string,
  outcome: "positive" | "negative",
  status: "open" | "claimed" | "completed_negative" | "completed_positive",
  goalId = GOAL,
) =>
  Effect.gen(function* () {
    yield* store.addIntent(HOST, {
      operationId: `op-i-${name}`,
      goalId,
      intentId: `i-${name}`,
      question: `Twice? (${name})`,
      anchorObservationIds: [],
      addressesDimension: null,
    });
    yield* store.seedAttempt({
      targetId: TARGET,
      goalId,
      goal: TITLE,
      intentId: `i-${name}`,
      question: `Twice? (${name})`,
      attemptId: `att-${name}`,
      workerId: "w",
      harnessInstanceId: "pi",
      providerId: "openai",
      modelId: "gpt",
      modelOptions: null,
      harnessSessionId: `ses_${name}`,
    });
    const recorded = yield* store.recordObservation(
      attemptCaller(name),
      multiCaseInput({ operationId: `op-o-${name}`, outcome }),
    );
    yield* raw(
      path,
      `UPDATE intents SET status = ?, claimed_by_attempt_id = CASE WHEN ? = 'claimed'
         THEN claimed_by_attempt_id ELSE NULL END WHERE id = ?`,
      status,
      status,
      `i-${name}`,
    );
    return recorded.observationId;
  });

/** An accepted finding of the goal, as an accepted report leaves it. */
const acceptedFinding = (
  path: string,
  number: number,
  intentId: string,
  goalId = GOAL,
) =>
  raw(
    path,
    `INSERT INTO findings (id, number, target_id, source_goal_id, source_intent_id,
       source_settled_at, revision, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, 1)`,
    `F-${String(number)}`,
    number,
    TARGET,
    goalId,
    intentId,
    number,
  );

/** A positive of the goal whose check has not settled: `running`, or `pending` on the operator. */
const unsettledTriage = (
  path: string,
  name: string,
  status: "running" | "pending",
  observationId: string | null,
) =>
  raw(
    path,
    `INSERT INTO observation_triage (id, target_id, intent_id, attempt_id, operation_key,
       operation_id, caller_scope, harness_session_id, worker_id, request_hash, claim_key,
       tested_claim, result_line, input, requests, observation_id, status, cause,
       created_at, updated_at, subject)
     VALUES (?, ?, ?, ?, ?, 'op', 'sc', 'ses', 'w', 'h', 'ck', 'claim', 'rl', '{}', '[]',
       ?, ?, ?, 1, 1, 'observation')`,
    `tri-${name}`,
    TARGET,
    `i-${name}`,
    `att-${name}`,
    `k-${name}`,
    status === "running" ? null : observationId,
    status,
    status === "pending" ? "triager_failed" : null,
  );

const RATIONALE =
  "Paths covered: the coupon field on checkout and on the cart API. Untested: none.";

/** A refused close, as the planner reads it. */
const refusal = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.flip(effect).pipe(
    Effect.map(
      (error) => error as { _tag?: string; reason?: string; detail?: string },
    ),
  );

describe("a goal's definition is stored with it", () => {
  test("a goal opened with no definition ends on a finding and has no criteria", async () => {
    const path = newDatabasePath();
    const goal = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* open(store);
        return yield* store.loadGoal(GOAL);
      }),
    );
    expect(goal?.endsOnFinding).toBe(true);
    expect(goal?.positiveCriterion).toBeNull();
    expect(goal?.negativeCriterion).toBeNull();
    expect(goal?.endBasis).toBeNull();
  });

  test("a goal written before the definition existed reads as ticked, with no criteria", async () => {
    const path = newDatabasePath();
    const goal = await onStore(path, (store) =>
      Effect.gen(function* () {
        // Migrate, then write the row as 0061's code did: no definition column named.
        yield* store.loadGoal("none");
        yield* raw(
          path,
          `INSERT INTO goals (id, target_id, title, created_at, status)
           VALUES ('old', ?, 'An older goal', 1, 'running')`,
          TARGET,
        );
        return yield* store.loadGoal("old");
      }),
    );
    expect(goal?.endsOnFinding).toBe(true);
    expect(goal?.positiveCriterion).toBeNull();
    expect(goal?.negativeCriterion).toBeNull();
  });

  test("the checkbox and both criteria are stored, trimmed, and a blank criterion is none", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* open(store, {
          endsOnFinding: false,
          positiveCriterion: "  Two orders show the same coupon applied.  ",
          negativeCriterion: "   ",
        });
        return {
          goal: yield* store.loadGoal(GOAL),
          listed: yield* store.goals(),
        };
      }),
    );
    expect(read.goal?.endsOnFinding).toBe(false);
    expect(read.goal?.positiveCriterion).toBe(
      "Two orders show the same coupon applied.",
    );
    expect(read.goal?.negativeCriterion).toBeNull();
    expect(read.listed.map((goal) => goal.endsOnFinding)).toEqual([false]);
  });
});

describe("the goal agent edits the definition", () => {
  test("only the fields given change, and the saved goal is what is answered", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* open(store, {
          positiveCriterion: "A second redemption succeeds.",
        });
        const first = yield* store.editGoal(goalCaller(), {
          negativeCriterion: "Every redemption path refuses the second use.",
        });
        const second = yield* store.editGoal(goalCaller(), {
          title: "  Can one coupon be redeemed twice?  ",
          endsOnFinding: false,
          positiveCriterion: "",
        });
        return { first, second, stored: yield* store.loadGoal(GOAL) };
      }),
    );
    expect(read.first.title).toBe(TITLE);
    expect(read.first.endsOnFinding).toBe(true);
    expect(read.first.positiveCriterion).toBe("A second redemption succeeds.");
    expect(read.first.negativeCriterion).toBe(
      "Every redemption path refuses the second use.",
    );
    expect(read.second.title).toBe("Can one coupon be redeemed twice?");
    expect(read.second.endsOnFinding).toBe(false);
    // An empty criterion clears it; the one not named is kept.
    expect(read.second.positiveCriterion).toBeNull();
    expect(read.second.negativeCriterion).toBe(
      "Every redemption path refuses the second use.",
    );
    expect(read.stored?.title).toBe(read.second.title);
    expect(read.stored?.endsOnFinding).toBe(false);
  });

  test("an edit writes no event and keeps no earlier version", async () => {
    const path = newDatabasePath();
    await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* open(store);
        yield* store.editGoal(goalCaller(), { title: "A new title" });
      }),
    );
    const db = new Database(path);
    try {
      const kinds = (
        db.query("SELECT kind FROM events ORDER BY sequence").all() as {
          kind: string;
        }[]
      ).map((row) => row.kind);
      expect(kinds.filter((kind) => kind.startsWith("goal."))).toEqual([
        "goal.added",
        "goal.resumed",
      ]);
      const titles = db.query("SELECT title FROM goals").all() as {
        title: string;
      }[];
      expect(titles.map((row) => row.title)).toEqual(["A new title"]);
    } finally {
      db.close();
    }
  });

  test("refused: an empty title, an ended goal, and any caller but the goal agent", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* open(store);
        yield* openRound(store);
        const empty = yield* refusal(
          store.editGoal(goalCaller(), { title: "   " }),
        );
        const planner = yield* refusal(
          store.editGoal(roundCaller(), { title: "Planner's title" }),
        );
        yield* store.endGoal(HOST, {
          operationId: "op-end",
          goalId: GOAL,
          status: "ended",
          endedBy: "operator",
          reason: "done",
        });
        const ended = yield* refusal(
          store.editGoal(goalCaller(), { title: "Too late" }),
        );
        return { empty, planner, ended, stored: yield* store.loadGoal(GOAL) };
      }),
    );
    expect(read.empty.reason).toBe("invalid");
    expect(read.planner.reason).toBe("unauthorized");
    expect(read.ended.reason).toBe("stale");
    expect(read.stored?.title).toBe(TITLE);
  });
});

describe("a met close states its basis", () => {
  test("a goal that ends on a finding is NOT closed met with no accepted finding, and says why", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* open(store);
        const positive = yield* observed(
          store,
          path,
          "p",
          "positive",
          "completed_positive",
        );
        yield* openRound(store);
        const refused = yield* refusal(
          store.recordRoundDisposition(
            roundCaller(),
            "objective_met",
            RATIONALE,
            {
              observationIds: [positive],
            },
          ),
        );
        // Saying why there is no finding is a knowledge goal's close, not this one's.
        const withReason = yield* refusal(
          store.recordRoundDisposition(
            roundCaller(),
            "objective_met",
            RATIONALE,
            {
              observationIds: [positive],
              noFindingReason: "The positive is enough.",
            },
          ),
        );
        return {
          refused,
          withReason,
          goal: yield* store.loadGoal(GOAL),
          round: yield* store.loadRound(ROUND),
        };
      }),
    );
    expect(read.refused._tag).toBe("GoalCloseRefused");
    expect(read.refused.reason).toBe("no_accepted_finding");
    expect(read.refused.detail).toContain("NOT recorded");
    expect(read.refused.detail).toContain("create_finding_intent");
    expect(read.withReason.reason).toBe("no_accepted_finding");
    // Nothing was written: the goal is open and the round may answer again.
    expect(read.goal?.status).toBe("running");
    expect(read.round?.disposition).toBeNull();
  });

  test("with an accepted finding it closes met, on the finding it names", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* open(store, {
          positiveCriterion: "A second redemption succeeds.",
        });
        const positive = yield* observed(
          store,
          path,
          "p",
          "positive",
          "completed_positive",
        );
        yield* acceptedFinding(path, 1, "i-p");
        yield* openRound(store);
        const unnamed = yield* refusal(
          store.recordRoundDisposition(
            roundCaller(),
            "objective_met",
            RATIONALE,
          ),
        );
        const unknown = yield* refusal(
          store.recordRoundDisposition(
            roundCaller(),
            "objective_met",
            RATIONALE,
            {
              findingIds: ["F-9"],
            },
          ),
        );
        const met = yield* store.recordRoundDisposition(
          roundCaller(),
          "objective_met",
          RATIONALE,
          { findingIds: ["F-1"], observationIds: [positive] },
        );
        return {
          unnamed,
          unknown,
          met,
          goal: yield* store.loadGoal(GOAL),
          positive,
        };
      }),
    );
    expect(read.unnamed.reason).toBe("close_basis");
    expect(read.unnamed.detail).toContain("F-1");
    expect(read.unknown.reason).toBe("close_basis");
    expect(read.unknown.detail).toContain("F-9");
    expect(read.met.goalEnded).toBe(true);
    expect(read.goal?.status).toBe("completed_met");
    expect(read.goal?.endedBy).toBe("planner");
    expect(read.goal?.endBasis).toEqual({
      kind: "finding",
      findingIds: ["F-1"],
      observationIds: [read.positive],
      criterion: "A second redemption succeeds.",
    });
  });

  test("a withdrawn finding and another goal's finding are not this goal's accepted finding", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* open(store);
        yield* open(store, {}, "other");
        yield* observed(store, path, "p", "positive", "completed_positive");
        yield* observed(
          store,
          path,
          "q",
          "positive",
          "completed_positive",
          "other",
        );
        yield* acceptedFinding(path, 1, "i-p");
        yield* raw(
          path,
          `UPDATE findings SET withdrawn_at = 2, withdraw_reason = 'not real' WHERE id = 'F-1'`,
        );
        yield* acceptedFinding(path, 2, "i-q", "other");
        yield* openRound(store);
        return yield* refusal(
          store.recordRoundDisposition(
            roundCaller(),
            "objective_met",
            RATIONALE,
            {
              findingIds: ["F-2"],
            },
          ),
        );
      }),
    );
    expect(read.reason).toBe("close_basis");
    expect(read.detail).toContain("it has none");
  });

  test("a knowledge goal closes met with no finding and the reason; without either it is refused", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* open(store, { endsOnFinding: false });
        yield* openRound(store);
        const bare = yield* refusal(
          store.recordRoundDisposition(
            roundCaller(),
            "objective_met",
            RATIONALE,
          ),
        );
        const met = yield* store.recordRoundDisposition(
          roundCaller(),
          "objective_met",
          RATIONALE,
          {
            noFindingReason:
              "  The question is answered: the limiter is per account.  ",
          },
        );
        return { bare, met, goal: yield* store.loadGoal(GOAL) };
      }),
    );
    expect(read.bare.reason).toBe("close_basis");
    expect(read.bare.detail).toContain("no_finding_reason");
    expect(read.met.goalEnded).toBe(true);
    expect(read.goal?.status).toBe("completed_met");
    expect(read.goal?.endBasis).toEqual({
      kind: "no_finding",
      findingIds: [],
      observationIds: [],
      noFindingReason: "The question is answered: the limiter is per account.",
    });
  });

  test("a knowledge goal's met close naming a finding that is not its own accepted one is refused, reason or not", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* open(store, { endsOnFinding: false });
        yield* open(store, {}, "other");
        yield* observed(store, path, "p", "positive", "completed_positive");
        yield* observed(
          store,
          path,
          "q",
          "positive",
          "completed_positive",
          "other",
        );
        // F-1 is the knowledge goal's own, and withdrawn; F-2 is accepted, on another goal.
        yield* acceptedFinding(path, 1, "i-p");
        yield* raw(
          path,
          `UPDATE findings SET withdrawn_at = 2, withdraw_reason = 'not real' WHERE id = 'F-1'`,
        );
        yield* acceptedFinding(path, 2, "i-q", "other");
        yield* openRound(store);
        const foreign = yield* refusal(
          store.recordRoundDisposition(
            roundCaller(),
            "objective_met",
            RATIONALE,
            { findingIds: ["F-2"] },
          ),
        );
        // A reason beside it does not make the finding this goal's.
        const withReason = yield* refusal(
          store.recordRoundDisposition(
            roundCaller(),
            "objective_met",
            RATIONALE,
            { findingIds: ["F-2"], noFindingReason: "Answered." },
          ),
        );
        const withdrawn = yield* refusal(
          store.recordRoundDisposition(
            roundCaller(),
            "objective_met",
            RATIONALE,
            { findingIds: ["F-1"] },
          ),
        );
        return {
          foreign,
          withReason,
          withdrawn,
          goal: yield* store.loadGoal(GOAL),
          round: yield* store.loadRound(ROUND),
        };
      }),
    );
    expect(read.foreign._tag).toBe("GoalCloseRefused");
    expect(read.foreign.reason).toBe("close_basis");
    expect(read.foreign.detail).toContain(
      "finding_ids names F-2, which is not an accepted finding of this goal (it has none)",
    );
    expect(read.withReason.reason).toBe("close_basis");
    expect(read.withReason.detail).toContain("F-2");
    expect(read.withdrawn.reason).toBe("close_basis");
    expect(read.withdrawn.detail).toContain("F-1");
    // Nothing was written: the goal is open and the round may answer again.
    expect(read.goal?.status).toBe("running");
    expect(read.goal?.endBasis).toBeNull();
    expect(read.round?.disposition).toBeNull();
  });

  test("a positive criterion needs evidence cited, and only the goal's own observations count", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* open(store, {
          endsOnFinding: false,
          positiveCriterion: "The limiter's key is named.",
        });
        yield* open(store, {}, "other");
        const own = yield* observed(
          store,
          path,
          "n",
          "negative",
          "completed_negative",
        );
        const foreign = yield* observed(
          store,
          path,
          "f",
          "negative",
          "completed_negative",
          "other",
        );
        yield* openRound(store);
        const uncited = yield* refusal(
          store.recordRoundDisposition(
            roundCaller(),
            "objective_met",
            RATIONALE,
            {
              noFindingReason: "Answered.",
            },
          ),
        );
        const notOwn = yield* refusal(
          store.recordRoundDisposition(
            roundCaller(),
            "objective_met",
            RATIONALE,
            {
              noFindingReason: "Answered.",
              observationIds: [foreign],
            },
          ),
        );
        const met = yield* store.recordRoundDisposition(
          roundCaller(),
          "objective_met",
          RATIONALE,
          { noFindingReason: "Answered.", observationIds: [own] },
        );
        return {
          uncited,
          notOwn,
          met,
          foreign,
          goal: yield* store.loadGoal(GOAL),
        };
      }),
    );
    expect(read.uncited.reason).toBe("close_basis");
    expect(read.uncited.detail).toContain("The limiter's key is named.");
    expect(read.notOwn.reason).toBe("close_basis");
    expect(read.notOwn.detail).toContain(read.foreign);
    expect(read.met.goalEnded).toBe(true);
    expect(read.goal?.endBasis?.criterion).toBe("The limiter's key is named.");
  });
});

describe("a ruled-out close ends the goal Not met", () => {
  test("on the goal's own negative observations, with nothing open and nothing unsettled", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* open(store, {
          negativeCriterion: "Every redemption path refuses the second use.",
        });
        const one = yield* observed(
          store,
          path,
          "a",
          "negative",
          "completed_negative",
        );
        const two = yield* observed(
          store,
          path,
          "b",
          "negative",
          "completed_negative",
        );
        yield* openRound(store);
        const closed = yield* store.recordRoundDisposition(
          roundCaller(),
          "ruled_out",
          RATIONALE,
          { observationIds: [one, two, one] },
        );
        return {
          closed,
          one,
          two,
          goal: yield* store.loadGoal(GOAL),
          round: yield* store.loadRound(ROUND),
        };
      }),
    );
    expect(read.closed.goalEnded).toBe(true);
    expect(read.closed.disposition).toBe("ruled_out");
    expect(read.goal?.status).toBe("completed_not_met");
    expect(read.goal?.endedBy).toBe("planner");
    expect(read.goal?.endReason).toBe(RATIONALE);
    expect(read.goal?.endBasis).toEqual({
      kind: "ruled_out",
      findingIds: [],
      observationIds: [read.one, read.two],
      criterion: "Every redemption path refuses the second use.",
    });
    expect(read.round?.disposition).toBe("ruled_out");
  });

  test("refused with no observation cited, with a positive cited, and with another goal's observation", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* open(store);
        yield* open(store, {}, "other");
        const negative = yield* observed(
          store,
          path,
          "a",
          "negative",
          "completed_negative",
        );
        const positive = yield* observed(
          store,
          path,
          "p",
          "positive",
          "completed_positive",
        );
        const foreign = yield* observed(
          store,
          path,
          "f",
          "negative",
          "completed_negative",
          "other",
        );
        yield* openRound(store);
        const close = (observationIds: string[]) =>
          refusal(
            store.recordRoundDisposition(
              roundCaller(),
              "ruled_out",
              RATIONALE,
              {
                observationIds,
              },
            ),
          );
        return {
          none: yield* close([]),
          withPositive: yield* close([negative, positive]),
          withForeign: yield* close([negative, foreign]),
          positive,
          goal: yield* store.loadGoal(GOAL),
          round: yield* store.loadRound(ROUND),
        };
      }),
    );
    expect(read.none.reason).toBe("close_basis");
    expect(read.withPositive.reason).toBe("close_basis");
    expect(read.withPositive.detail).toContain(`${read.positive} is positive`);
    expect(read.withForeign.reason).toBe("close_basis");
    expect(read.goal?.status).toBe("running");
    expect(read.round?.disposition).toBeNull();
  });

  test("refused while an intent of the goal is open or claimed", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* open(store);
        const negative = yield* observed(
          store,
          path,
          "a",
          "negative",
          "completed_negative",
        );
        yield* observed(store, path, "c", "negative", "claimed");
        yield* openRound(store);
        const close = refusal(
          store.recordRoundDisposition(roundCaller(), "ruled_out", RATIONALE, {
            observationIds: [negative],
          }),
        );
        const claimed = yield* close;
        yield* raw(path, `UPDATE intents SET status = 'open' WHERE id = 'i-c'`);
        const open_ = yield* close;
        return { claimed, open: open_, goal: yield* store.loadGoal(GOAL) };
      }),
    );
    expect(read.claimed.reason).toBe("open_work");
    expect(read.claimed.detail).toContain("i-c claimed");
    expect(read.open.reason).toBe("open_work");
    expect(read.open.detail).toContain("i-c open");
    expect(read.goal?.status).toBe("running");
  });

  test("refused while a positive of the goal is unsettled: its check running, or waiting for the operator", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* open(store);
        const negative = yield* observed(
          store,
          path,
          "a",
          "negative",
          "completed_negative",
        );
        const positive = yield* observed(
          store,
          path,
          "p",
          "positive",
          "completed_positive",
        );
        yield* openRound(store);
        const close = refusal(
          store.recordRoundDisposition(roundCaller(), "ruled_out", RATIONALE, {
            observationIds: [negative],
          }),
        );
        yield* unsettledTriage(path, "p", "running", null);
        const running = yield* close;
        yield* raw(path, `DELETE FROM observation_triage`);
        yield* unsettledTriage(path, "p", "pending", positive);
        const pending = yield* close;
        // Settled as dismissed, it no longer stands in the way.
        yield* raw(
          path,
          `UPDATE observation_triage SET status = 'dismissed', cause = NULL,
             verdict_reason = 'no', decided_by = 'operator', dismissal = 1`,
        );
        // Dismissed, it is not evidence either: a close reads the counted observations.
        const citesDismissed = yield* refusal(
          store.recordRoundDisposition(roundCaller(), "ruled_out", RATIONALE, {
            observationIds: [negative, positive],
          }),
        );
        const closed = yield* store.recordRoundDisposition(
          roundCaller(),
          "ruled_out",
          RATIONALE,
          { observationIds: [negative] },
        );
        return { running, pending, citesDismissed, positive, closed };
      }),
    );
    expect(read.running.reason).toBe("unsettled_positive");
    expect(read.running.detail).toContain("its check is running");
    expect(read.pending.reason).toBe("unsettled_positive");
    expect(read.pending.detail).toContain("waits for the operator");
    expect(read.citesDismissed.reason).toBe("close_basis");
    expect(read.citesDismissed.detail).toContain(
      `${read.positive}, which is not an observation of this goal`,
    );
    expect(read.citesDismissed.detail).toContain("dismissed does not count");
    expect(read.closed.goalEnded).toBe(true);
  });
});

describe("out of ideas is not an ending", () => {
  test("no_useful_next_action records the round's answer and leaves the goal running", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* open(store);
        yield* openRound(store);
        const recorded = yield* store.recordRoundDisposition(
          roundCaller(),
          "no_useful_next_action",
          "Nothing the graph does not already answer.",
        );
        return { recorded, goal: yield* store.loadGoal(GOAL) };
      }),
    );
    expect(read.recorded.goalEnded).toBe(false);
    expect(read.goal?.status).toBe("running");
    expect(read.goal?.endBasis).toBeNull();
  });

  test("a close on a goal the operator already ended is still recorded, unchecked", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* open(store);
        yield* openRound(store);
        yield* store.endGoal(HOST, {
          operationId: "op-end",
          goalId: GOAL,
          status: "ended",
          endedBy: "operator",
          reason: "enough",
        });
        const recorded = yield* store.recordRoundDisposition(
          roundCaller(),
          "objective_met",
          RATIONALE,
        );
        return { recorded, goal: yield* store.loadGoal(GOAL) };
      }),
    );
    expect(read.recorded.goalEnded).toBe(false);
    expect(read.goal?.status).toBe("ended");
  });
});
