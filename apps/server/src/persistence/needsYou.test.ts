/**
 * What waits on the operator, against a real SQLite file (round intentgroups): one entry per
 * thing to decide, which goal states ask for it, since when, and the number a goal gives.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { intentViewsOf } from "../http/intentViews";
import { openStartedGoal } from "./fixtures";
import type { StoredNeedsYou } from "./needsYou";
import { sqliteLayer } from "./sql";
import { ObservationStore, goalAttention } from "./store";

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
  use: (
    store: Store,
    sql: SqlClient.SqlClient,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), "bit-needs-you-"));
  directories.push(directory);
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const sql = yield* SqlClient.SqlClient;
        return yield* use(store, sql);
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

const TARGET = "shop";
const HOST = { callerScope: "host/shop", targetId: TARGET };

/** The goal `g`, running with Plan automatically on, and nothing in it yet. */
const goal = (store: Store, sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    // The rows below are written straight into their tables, without the rounds and sessions
    // a real one hangs under: what is read is their state and their time.
    yield* sql`PRAGMA foreign_keys = OFF`;
    yield* openStartedGoal(store, HOST, {
      operationId: "op-g",
      goalId: "g",
      title: "Coupons are single use.",
    });
  });

const intent = (
  sql: SqlClient.SqlClient,
  id: string,
  status: string,
  createdAt: number,
  sideQuest = false,
) =>
  sql`INSERT INTO intents (id, goal_id, target_id, question, created_at, status, promotion)
      VALUES (${id}, 'g', ${TARGET}, ${`Question ${id}?`}, ${createdAt}, ${status},
        ${sideQuest ? '{"approvalBy":"side_quest"}' : null})`;

const attempt = (
  sql: SqlClient.SqlClient,
  id: string,
  intentId: string,
  status: string,
  startedAt: number,
  endedAt: number | null,
) =>
  sql`INSERT INTO attempts (id, intent_id, target_id, worker_id, provider_id, model_id,
        status, started_at, ended_at)
      VALUES (${id}, ${intentId}, ${TARGET}, 'w', 'openai', 'gpt', ${status},
        ${startedAt}, ${endedAt})`;

const triage = (
  sql: SqlClient.SqlClient,
  id: string,
  intentId: string,
  status: string,
  updatedAt: number,
) =>
  sql`INSERT INTO observation_triage (id, target_id, intent_id, attempt_id, operation_key,
        operation_id, caller_scope, harness_session_id, worker_id, request_hash, claim_key,
        tested_claim, result_line, input, requests, observation_id, status, cause,
        created_at, updated_at)
      VALUES (${id}, ${TARGET}, ${intentId}, 'att', ${id}, ${id}, 's', 'ses', 'w', 'h', 'c',
        'claim', 'line', '{}', '[]', ${status === "running" ? null : `obs-${id}`}, ${status},
        ${status === "pending" ? "timed_out" : null}, 1, ${updatedAt})`;

const report = (
  sql: SqlClient.SqlClient,
  id: string,
  intentId: string,
  state: string,
  updatedAt: number,
) =>
  sql`INSERT INTO report_submissions (id, target_id, goal_id, intent_id, attempt_id,
        session_attempt_id, harness_session_id, operation_key, operation_id, caller_scope,
        request_hash, claim, impact, limitations, marker_results, cited_requests, body,
        proof_files, snapshot_folder, state, stage, stage_failures, failure, created_at,
        updated_at)
      VALUES (${id}, ${TARGET}, 'g', ${intentId}, 'att', 'att', 'ses', ${id}, ${id}, 's',
        'h', 'claim', 'impact', 'limits', '[]', '[]', 'body', '[]', '/nowhere', ${state},
        'review', 0, ${state === "review_failed" ? "no verdict" : null}, 1, ${updatedAt})`;

/** One of everything the operator can be asked, each on an intent of its own. */
const oneOfEach = (store: Store, sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* goal(store, sql);
    yield* intent(sql, "i-proposed", "proposed", 100);
    yield* intent(sql, "i-side", "proposed", 90, true);
    yield* intent(sql, "i-triage", "open", 1);
    yield* triage(sql, "tri-1", "i-triage", "pending", 80);
    yield* intent(sql, "i-report", "open", 1);
    yield* report(sql, "rpt-1", "i-report", "review_failed", 70);
    yield* intent(sql, "i-unknown", "open", 1);
    yield* attempt(sql, "att-old", "i-unknown", "succeeded", 10, 20);
    yield* attempt(sql, "att-new", "i-unknown", "uncertain", 30, 60);
    yield* intent(sql, "i-paused", "open", 1);
    yield* store.endChain({
      intentId: "i-paused",
      heldBy: null,
      status: "open",
      kind: "intent.chain.paused",
      payload: { why: "stopped by the operator" },
    });
    yield* sql`INSERT INTO planner_questions (id, goal_id, target_id, number, round_id, stage,
          caller_scope, operation_id, question, why, asked_at)
        VALUES ('q-1', 'g', ${TARGET}, 1, 'rnd', 1, 's', 'op', 'Which account?', '', 40)`;
    yield* sql`INSERT INTO goal_critical_actions (id, goal_id, target_id, goal_session_id,
          kind, attempt_id, intent_id, caller_scope, operation_id, why, requested_at)
        VALUES ('cra-1', 'g', ${TARGET}, 'gs', 'stop', 'att', 'i-unknown', 's', 'op', '', 30)`;
  });

const rows = (waiting: readonly StoredNeedsYou[] | undefined) =>
  (waiting ?? []).map((each) => [
    each.kind,
    each.subjectId,
    each.intentId,
    each.since,
  ]);

const TRIAGE = ["triage_pending", "tri-1", "i-triage", 80];
const REPORT = ["report_waiting", "rpt-1", "i-report", 70];
const SIDE_QUEST = ["side_quest", "i-side", "i-side", 90];
const OPEN_GOAL = [
  ["critical_action", "cra-1", null, 30],
  ["planner_question", "q-1", null, 40],
  ["outcome_unknown", "i-unknown", "i-unknown", 60],
  REPORT,
  TRIAGE,
  SIDE_QUEST,
  ["approval", "i-proposed", "i-proposed", 100],
];

describe("what waits on the operator", () => {
  test("a running goal: every kind, one entry each, longest wait first; a paused one all but what only the loop would have run", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* oneOfEach(store, sql);
        const running = yield* store.loadGoal("g");
        const stopped = yield* sql<{
          at: number;
        }>`SELECT recorded_at AS at FROM events
            WHERE subject_id = 'i-paused' AND kind = 'intent.chain.paused'`;
        yield* sql`UPDATE goals SET status = 'paused' WHERE id = 'g'`;
        return { running, stopped, paused: yield* store.loadGoal("g") };
      }),
    );
    // The paused one since its chain stopped: just now, after the small times above.
    expect(rows(read.running?.needsYou)).toEqual([
      ...OPEN_GOAL,
      ["paused_for_you", "i-paused", "i-paused", read.stopped[0]?.at ?? 0],
    ]);
    expect(read.running?.attention).toEqual({
      needed: true,
      count: 8,
      // The question and the critical action are the chat's: no intent.
      intents: 6,
      reasons: [
        { kind: "approval", count: 1 },
        { kind: "side_quest", count: 1 },
        { kind: "triage_pending", count: 1 },
        { kind: "report_waiting", count: 1 },
        { kind: "outcome_unknown", count: 1 },
        { kind: "paused_for_you", count: 1 },
        { kind: "planner_question", count: 1 },
        { kind: "critical_action", count: 1 },
      ],
    });
    expect(rows(read.paused?.needsYou)).toEqual(OPEN_GOAL);
  });

  test("an ended goal, however it ended: its side-quests, pending triages and failed reviews, and nothing else", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* oneOfEach(store, sql);
        const by: Record<string, unknown> = {};
        for (const status of ["ended", "completed_met", "completed_not_met"]) {
          yield* sql`UPDATE goals SET status = ${status} WHERE id = 'g'`;
          const ended = yield* store.loadGoal("g");
          by[status] = [rows(ended?.needsYou), ended?.attention.count];
        }
        return by;
      }),
    );
    const left = [[REPORT, TRIAGE, SIDE_QUEST], 3];
    expect(read).toEqual({
      ended: left,
      completed_met: left,
      completed_not_met: left,
    });
  });

  test("one proposal beside many open intents is enough, and a goal with nothing to decide needs nobody", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        for (const n of [1, 2, 3, 4, 5])
          yield* intent(sql, `i-${String(n)}`, "open", n);
        const quiet = yield* store.loadGoal("g");
        yield* intent(sql, "i-6", "proposed", 6);
        return { quiet, asked: yield* store.loadGoal("g") };
      }),
    );
    expect(read.quiet?.attention).toEqual({
      needed: false,
      count: 0,
      intents: 0,
      reasons: [],
    });
    expect(read.asked?.attention).toEqual({
      needed: true,
      count: 1,
      intents: 1,
      reasons: [{ kind: "approval", count: 1 }],
    });
  });

  test("bit's own work asks nothing: a triage still running, a pending one being checked again, a report under review", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        yield* intent(sql, "i-1", "open", 1);
        yield* triage(sql, "tri-run", "i-1", "running", 5);
        yield* triage(sql, "tri-valid", "i-1", "valid", 5);
        yield* triage(sql, "tri-again", "i-1", "pending", 5);
        yield* sql`INSERT INTO triage_runs (id, triage_id, target_id, number, trigger, started_at)
            VALUES ('run-1', 'tri-again', ${TARGET}, 1, 'operator', 6)`;
        for (const state of ["received", "triaging", "reviewing"])
          yield* report(sql, `rpt-${state}`, "i-1", state, 5);
        const working = yield* store.loadGoal("g");
        yield* sql`UPDATE triage_runs SET ended_at = 7 WHERE id = 'run-1'`;
        return { working, after: yield* store.loadGoal("g") };
      }),
    );
    expect(rows(read.working?.needsYou)).toEqual([]);
    // The second check came to nothing either: it is the operator's again.
    expect(rows(read.after?.needsYou)).toEqual([
      ["triage_pending", "tri-again", "i-1", 5],
    ]);
  });

  test("an unknown outcome counts on an unfinished intent's newest attempt only, and never under a parked worker", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        // Superseded: a later attempt ran.
        yield* intent(sql, "i-superseded", "open", 1);
        yield* attempt(sql, "a-1", "i-superseded", "uncertain", 1, 2);
        yield* attempt(sql, "a-2", "i-superseded", "succeeded", 3, 4);
        // Finished: its outcome came from elsewhere.
        yield* intent(sql, "i-done", "completed_negative", 1);
        yield* attempt(sql, "a-3", "i-done", "uncertain", 1, 2);
        // Parked on a report: nothing of it is unknown to the reviewer.
        yield* intent(sql, "i-parked", "claimed", 1);
        yield* attempt(sql, "a-4", "i-parked", "uncertain", 1, 2);
        yield* sql`UPDATE attempts SET parked_at = 2 WHERE id = 'a-4'`;
        yield* sql`UPDATE intents SET claimed_by_attempt_id = 'a-4' WHERE id = 'i-parked'`;
        return yield* store.loadGoal("g");
      }),
    );
    expect(rows(read?.needsYou)).toEqual([]);
  });

  test("paused for you: only while the goal runs with Plan automatically on, not once it may start again, and not beside an unknown outcome", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        yield* intent(sql, "i-1", "open", 1);
        const kinds = Effect.map(store.loadGoal("g"), (loaded) =>
          (loaded?.needsYou ?? []).map((each) => each.kind),
        );
        const fresh = yield* kinds;
        const stopped = store.endChain({
          intentId: "i-1",
          heldBy: null,
          status: "open" as const,
          kind: "intent.chain.no_result" as const,
          payload: {},
        });
        yield* stopped;
        const left = yield* kinds;
        const { settings, version } = yield* store.goalSettings("g");
        yield* store.saveGoalSettings(
          "g",
          { ...settings, planAutomatically: false },
          version,
        );
        const byHand = yield* kinds;
        yield* store.saveGoalSettings("g", settings, version + 1);
        yield* attempt(sql, "a-1", "i-1", "uncertain", 1, 2);
        const unknown = yield* kinds;
        yield* sql`UPDATE attempts SET status = 'failed' WHERE id = 'a-1'`;
        yield* sql`UPDATE intents SET status = 'proposed' WHERE id = 'i-1'`;
        yield* store.approveIntent(HOST, "i-1");
        return { fresh, left, byHand, unknown, approved: yield* kinds };
      }),
    );
    expect(read).toEqual({
      fresh: [],
      left: ["paused_for_you"],
      byHand: [],
      unknown: ["outcome_unknown"],
      approved: [],
    });
  });

  test("two things waiting on one intent are one intent and two decisions; its view carries both, longest wait first", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store, sql);
        yield* intent(sql, "i-1", "open", 1);
        yield* intent(sql, "i-2", "open", 1);
        yield* triage(sql, "tri-1", "i-1", "pending", 9);
        yield* triage(sql, "tri-2", "i-1", "pending", 5);
        const views = yield* intentViewsOf(
          store,
          yield* store.intentsForGoal("g"),
        );
        return {
          goal: yield* store.loadGoal("g"),
          views: views.map((view) => [view.intentId, view.needsYou]),
        };
      }),
    );
    expect(read.goal?.attention).toEqual({
      needed: true,
      count: 2,
      intents: 1,
      reasons: [{ kind: "triage_pending", count: 2 }],
    });
    expect(read.views).toEqual([
      [
        "i-1",
        [
          { kind: "triage_pending", subjectId: "tri-2", since: 5 },
          { kind: "triage_pending", subjectId: "tri-1", since: 9 },
        ],
      ],
      ["i-2", undefined],
    ]);
  });

  test("the number is the entries', whatever they are", () => {
    expect(goalAttention([])).toEqual({
      needed: false,
      count: 0,
      intents: 0,
      reasons: [],
    });
    expect(
      goalAttention([
        { kind: "planner_question", subjectId: "q", intentId: null, since: 1 },
        { kind: "approval", subjectId: "i", intentId: "i", since: 2 },
      ]),
    ).toEqual({
      needed: true,
      count: 2,
      intents: 1,
      reasons: [
        { kind: "approval", count: 1 },
        { kind: "planner_question", count: 1 },
      ],
    });
  });
});
