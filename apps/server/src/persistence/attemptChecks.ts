/**
 * What bit keeps of a worker's safety stops and of the look at its run (round workerfb1,
 * migration `0072`).
 *
 * - `attempts.safety_stops`: its answers a provider's safety filter stopped, as bit saw them.
 * - `attempts.checked`: whether its model refused, written **once**, by bit where it saw the
 *   refusal itself, else by the worker evaluator, else `not_checked`. What a refused attempt
 *   recorded then counts for nothing (`refused.ts`).
 * - `attempt_checks`: each run of the evaluator on it. A run cut off by a restart is closed
 *   by the next run, and the chain's own step asks again, since the attempt has no answer.
 */
import type { SafetyStop, AttemptCheck } from "@bit/contracts";
import { Clock, Effect, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { newAttemptCheckRunId } from "./identifier";
import {
  encodeSafetyStops,
  encodeStageCheck,
  SafetyStopsJson,
} from "./roundFallback";
import { DatabaseError, asDatabaseError } from "./sql";

type AppendEvent = (input: {
  readonly kind: string;
  readonly targetId: string;
  readonly callerScope: string | null;
  readonly intentId: string | null;
  readonly attemptId: string | null;
  readonly operation: string;
  readonly operationId: string | null;
  readonly subjectId: string;
  readonly payload: unknown;
  readonly recordedAt: number;
}) => Effect.Effect<unknown, unknown>;

/** What was found of a worker's run, in its intent's history. */
export const ATTEMPT_CHECKED_KIND = "intent.attempt_checked";

const failure =
  (operation: "query" | "transaction") =>
  (error: unknown): DatabaseError =>
    error instanceof DatabaseError
      ? error
      : (error as { _tag?: string })._tag === "SqlError"
        ? asDatabaseError(operation)(error as never)
        : new DatabaseError({
            operation,
            reason: "what was found of a worker could not be read or written",
            cause: error,
          });

/** One run of the worker evaluator, as stored. */
const CheckRunRow = Schema.Struct({
  id: Schema.String,
  attempt_id: Schema.String,
  target_id: Schema.String,
  number: Schema.Int,
  definition_id: Schema.String,
  harness_session_id: Schema.String,
  harness_instance_id: Schema.String,
  provider_id: Schema.String,
  model_id: Schema.String,
  thinking: Schema.NullOr(Schema.String),
  started_at: Schema.Finite,
  ended_at: Schema.NullOr(Schema.Finite),
  failure: Schema.NullOr(Schema.String),
});
export type AttemptCheckRun = typeof CheckRunRow.Type;

export const makeAttemptCheckOperations = Effect.fnUntraced(function* (deps: {
  readonly appendEvent: AppendEvent;
}) {
  const sql = yield* SqlClient.SqlClient;
  const inTx = <A>(effect: Effect.Effect<A, unknown>) =>
    effect.pipe(Effect.mapError(failure("transaction")));
  const transaction = <A>(effect: Effect.Effect<A, unknown>) =>
    sql.withTransaction(effect).pipe(Effect.mapError(failure("transaction")));

  const stopsOf = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ safety_stops: SafetyStopsJson }),
    execute: (attemptId) =>
      sql`SELECT safety_stops FROM attempts WHERE id = ${attemptId}`,
  });

  /** An answer of a worker a safety filter stopped, written as bit sees it. */
  const recordAttemptSafetyStop = Effect.fn(
    "ObservationStore.recordAttemptSafetyStop",
  )(function* (attemptId: string, stop: SafetyStop) {
    yield* transaction(
      Effect.gen(function* () {
        const found = (yield* stopsOf(attemptId))[0];
        if (found === undefined) return;
        yield* sql`UPDATE attempts
          SET safety_stops = ${encodeSafetyStops([...found.safety_stops, stop])}
          WHERE id = ${attemptId}`;
      }),
    );
  });

  /**
   * What was found of a settled attempt, once, in the caller's transaction. Answers whether
   * it was written.
   */
  const writeAttemptCheckWithin = Effect.fnUntraced(function* (
    attemptId: string,
    check: AttemptCheck,
    callerScope: string | null,
  ) {
    const at = yield* Clock.currentTimeMillis;
    const written = yield* inTx(sql<{
      intent_id: string;
      target_id: string;
      chain_index: number | null;
    }>`UPDATE attempts SET checked = ${encodeStageCheck(check)}
        WHERE id = ${attemptId} AND checked IS NULL AND status <> 'running'
        RETURNING intent_id, target_id, chain_index`);
    const row = written[0];
    if (row === undefined) return false;
    yield* inTx(
      deps.appendEvent({
        kind: ATTEMPT_CHECKED_KIND,
        targetId: row.target_id,
        callerScope,
        intentId: null,
        attemptId: null,
        operation: "worker_chain",
        operationId: null,
        subjectId: row.intent_id,
        payload: {
          intentId: row.intent_id,
          attemptId,
          index: row.chain_index,
          ...check,
        },
        recordedAt: at,
      }),
    );
    return true;
  });

  /** {@link writeAttemptCheckWithin}, for what bit saw itself or gave up asking. */
  const recordAttemptCheck = Effect.fn("ObservationStore.recordAttemptCheck")(
    (attemptId: string, check: AttemptCheck) =>
      transaction(writeAttemptCheckWithin(attemptId, check, null)),
  );

  /**
   * Opens a run of the evaluator on an attempt. An earlier one still open was cut off with
   * the server that ran it, and is closed as that.
   */
  const openAttemptCheckRun = Effect.fn("ObservationStore.openAttemptCheckRun")(
    function* (input: {
      readonly attemptId: string;
      readonly targetId: string;
      readonly definitionId: string;
      readonly harnessSessionId: string;
      readonly harnessInstanceId: string;
      readonly providerId: string;
      readonly modelId: string;
      readonly thinking: string | null;
    }) {
      const at = yield* Clock.currentTimeMillis;
      const id = newAttemptCheckRunId();
      yield* transaction(
        Effect.gen(function* () {
          yield* sql`UPDATE attempt_checks SET ended_at = ${at},
              failure = 'the server stopped while it ran'
            WHERE attempt_id = ${input.attemptId} AND ended_at IS NULL`;
          yield* sql`INSERT INTO attempt_checks (id, target_id, attempt_id, number,
              definition_id, harness_session_id, harness_instance_id, provider_id,
              model_id, thinking, started_at)
            SELECT ${id}, ${input.targetId}, ${input.attemptId}, COUNT(*) + 1,
              ${input.definitionId}, ${input.harnessSessionId},
              ${input.harnessInstanceId}, ${input.providerId}, ${input.modelId},
              ${input.thinking}, ${at}
            FROM attempt_checks WHERE attempt_id = ${input.attemptId}`;
        }),
      );
      return id;
    },
  );

  /** Closes a run, with why it gave no answer when it gave none. */
  const closeAttemptCheckRun = Effect.fn(
    "ObservationStore.closeAttemptCheckRun",
  )(function* (runId: string, why: string | null) {
    const at = yield* Clock.currentTimeMillis;
    yield* sql`UPDATE attempt_checks SET ended_at = ${at}, failure = ${why}
      WHERE id = ${runId} AND ended_at IS NULL`.pipe(
      Effect.mapError(failure("query")),
    );
  });

  const selectRuns = SqlSchema.findAll({
    Request: Schema.String,
    Result: CheckRunRow,
    execute: (attemptId) =>
      sql`SELECT id, attempt_id, target_id, number, definition_id,
          harness_session_id, harness_instance_id, provider_id, model_id, thinking,
          started_at, ended_at, failure
        FROM attempt_checks WHERE attempt_id = ${attemptId} ORDER BY number`,
  });

  /** The runs of the evaluator on an attempt, in order. */
  const attemptCheckRuns = Effect.fn("ObservationStore.attemptCheckRuns")(
    (attemptId: string) =>
      selectRuns(attemptId).pipe(Effect.mapError(failure("query"))),
  );

  return {
    recordAttemptSafetyStop,
    recordAttemptCheck,
    openAttemptCheckRun,
    closeAttemptCheckRun,
    attemptCheckRuns,
    writeAttemptCheckWithin,
  };
});

export type AttemptCheckOperations = Effect.Success<
  ReturnType<typeof makeAttemptCheckOperations>
>;
