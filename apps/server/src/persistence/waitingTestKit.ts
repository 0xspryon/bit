/**
 * What can wait for the operator, seeded into a real SQLite file for the tests that read it
 * (`needsYou.test.ts`, `yoloStore.test.ts`): one row each, written straight into its table.
 */
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";

import { openStartedGoal } from "./fixtures";
import type { ObservationStore } from "./store";

type Store = ObservationStore["Service"];

export const TARGET = "shop";
export const HOST = { callerScope: "host/shop", targetId: TARGET };

/** The goal `g`, running with Plan automatically on, and nothing in it yet. */
export const goal = (store: Store, sql: SqlClient.SqlClient) =>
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

export const intent = (
  sql: SqlClient.SqlClient,
  id: string,
  status: string,
  createdAt: number,
  sideQuest = false,
) =>
  sql`INSERT INTO intents (id, goal_id, target_id, question, created_at, status, promotion)
      VALUES (${id}, 'g', ${TARGET}, ${`Question ${id}?`}, ${createdAt}, ${status},
        ${sideQuest ? '{"approvalBy":"side_quest"}' : null})`;

export const attempt = (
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

export const triage = (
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

export const report = (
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
export const oneOfEach = (store: Store, sql: SqlClient.SqlClient) =>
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
