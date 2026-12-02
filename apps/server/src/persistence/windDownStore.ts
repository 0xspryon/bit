/**
 * The wind-down's records (slice 6d, bug-forge B; migration `0024`).
 *
 * Pause, End goal, Mark as complete and the planner's Met / Not met start a goal's wind-down
 * in the transaction that changes the goal's status (`store.ts`, `startWindDownWithin`).
 * What follows is driven by `plan/goalWindDown.ts` and recorded here: each running agent
 * asked (with the full message it got), each one force-stopped when the window ran out on
 * it, and the wind-down finished once nothing of it runs any more. Everything a restart has
 * to settle is on a row, so the next start finishes a wind-down the last process left.
 *
 * Writes are single statements, and none of them holds the write lock across harness work:
 * the driver delivers first and records after, or records and then stops.
 */
import { Clock, Effect, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { DatabaseError, asDatabaseError } from "./sql";

/** Why a goal's agents wind down: its event, as the request and the attempt cards say it. */
export const WindDownWhy = Schema.Literals(["paused", "ended", "completed"]);
export type WindDownWhy = typeof WindDownWhy.Type;

/**
 * Why one attempt winds down: its goal's reason, or — the one that is the attempt's own
 * (findings loop PC, migration 0037) — `compactions`: it was asked to hand off after its
 * goal's number of compactions and was still running at the next one.
 */
export const AttemptWindDownWhy = Schema.Literals([
  ...WindDownWhy.literals,
  "compactions",
]);
export type AttemptWindDownWhy = typeof AttemptWindDownWhy.Type;

/**
 * How an asked attempt's run ended (bug-forge B fix 1, migration 0025): `answered` — its turn
 * ended, its answer is in its transcript; `force_stopped` — its window ran out; `stopped` —
 * stopped while it started, or by the operator; `server_stopped` — the server stopped while
 * it wound down (a shutdown, or a killed process the next start's sweep found); `lost` — its
 * session ended or our wait for it broke. Only the first two are a wind-down that ran its
 * course; the last two leave whatever it had in flight uncertain.
 */
export const WindDownEnd = Schema.Literals([
  "answered",
  "force_stopped",
  "stopped",
  "server_stopped",
  "lost",
]);
export type WindDownEnd = typeof WindDownEnd.Type;

/**
 * How an asked attempt's run ended, from its settled row (bug-forge B fix 1, M1): what its
 * settlement recorded, or — a row whose end nobody recorded — the server stopping under it,
 * since only a process that went away leaves that.
 */
export const windDownEndOfRow = (attempt: {
  readonly wind_down_end: WindDownEnd | null;
  readonly force_stopped_at: number | null;
}): WindDownEnd =>
  attempt.wind_down_end ??
  (attempt.force_stopped_at !== null ? "force_stopped" : "server_stopped");

/** Whether a wind-down's end left what was in flight uncertain: the run was cut off. */
export const windDownCutOff = (end: WindDownEnd): boolean =>
  end === "server_stopped" || end === "lost";

/** Several tool calls as one column: one per line (`uncertain_call`, `wind_down_open_calls`). */
export const callLines = (calls: readonly string[]): string | null =>
  calls.length === 0
    ? null
    : calls.map((call) => call.replace(/\s*\n\s*/gu, " ")).join("\n");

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

/** One goal's wind-down in progress, as the driver reads it. */
export interface WindDownInProgress {
  readonly goalId: string;
  readonly targetId: string;
  readonly goalStatus: string;
  /** Its clock: End during a pause's wind-down keeps it. */
  readonly startedAt: number;
  readonly why: WindDownWhy;
  /** The round that is not asked: its main agent recorded the goal Met. */
  readonly roundId: string | null;
}

const InProgressRow = Schema.Struct({
  id: Schema.String,
  target_id: Schema.String,
  status: Schema.String,
  wind_down_started_at: Schema.Finite,
  wind_down_why: WindDownWhy,
  wind_down_round_id: Schema.NullOr(Schema.String),
});

const toInProgress = (row: typeof InProgressRow.Type): WindDownInProgress => ({
  goalId: row.id,
  targetId: row.target_id,
  goalStatus: row.status,
  startedAt: row.wind_down_started_at,
  why: row.wind_down_why,
  roundId: row.wind_down_round_id,
});

/** A round's wind-down, as its row records it. */
export interface StoredRoundWindDown {
  readonly at: number | null;
  readonly why: string | null;
  readonly message: string | null;
  readonly forceStoppedAt: number | null;
}

const dbFailure =
  (operation: "query" | "transaction") =>
  (error: unknown): DatabaseError =>
    error instanceof DatabaseError
      ? error
      : (error as { _tag?: string })._tag === "SqlError"
        ? asDatabaseError(operation)(error as never)
        : new DatabaseError({
            operation,
            reason: "a wind-down record could not be read or written",
            cause: error,
          });

/** The wind-down's operations, on the target's one connection. */
export const makeWindDownOperations = Effect.fnUntraced(function* (deps: {
  readonly appendEvent: AppendEvent;
}) {
  const sql = yield* SqlClient.SqlClient;
  const query = <A>(
    effect: Effect.Effect<A, unknown>,
  ): Effect.Effect<A, DatabaseError> =>
    effect.pipe(Effect.mapError(dbFailure("query")));

  const selectInProgress = SqlSchema.findAll({
    Request: Schema.Void,
    Result: InProgressRow,
    execute: () =>
      sql`SELECT id, target_id, status, wind_down_started_at, wind_down_why,
            wind_down_round_id
          FROM goals
          WHERE wind_down_started_at IS NOT NULL
            AND wind_down_finished_at IS NULL
            AND wind_down_why IS NOT NULL
          ORDER BY wind_down_started_at, id`,
  });

  /** Every goal of this file whose wind-down has not finished, oldest first. */
  const unfinishedWindDowns = Effect.fn("ObservationStore.unfinishedWindDowns")(
    function* () {
      const rows = yield* query(selectInProgress(undefined));
      return rows.map(toInProgress);
    },
  );

  /** One goal's wind-down in progress, or `undefined`. */
  const windDownOf = Effect.fn("ObservationStore.windDownOf")(function* (
    goalId: string,
  ) {
    const rows = yield* query(selectInProgress(undefined));
    const row = rows.find((candidate) => candidate.id === goalId);
    return row === undefined ? undefined : toInProgress(row);
  });

  /**
   * Finishes a goal's wind-down: nothing of it runs any more, and its sessions are ended.
   * Only the wind-down that started at `startedAt` — a Pause after it started a new one, which
   * this must not finish. Answers whether it finished it.
   */
  const finishWindDown = Effect.fn("ObservationStore.finishWindDown")(
    function* (input: {
      readonly goalId: string;
      readonly startedAt: number;
      /** How it ended: `drained` — every agent ended; `restart` — settled at a start. */
      readonly settledBy: "drained" | "restart";
      readonly forceStopped: number;
    }) {
      const at = yield* Clock.currentTimeMillis;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const finished = yield* sql<{
              id: string;
              target_id: string;
              wind_down_why: string;
            }>`UPDATE goals SET wind_down_finished_at = ${at}
              WHERE id = ${input.goalId}
                AND wind_down_started_at = ${input.startedAt}
                AND wind_down_finished_at IS NULL
              RETURNING id, target_id, wind_down_why`;
            const row = finished[0];
            if (row === undefined) return false;
            yield* deps.appendEvent({
              kind: "goal.wound_down",
              targetId: row.target_id,
              callerScope: null,
              intentId: null,
              attemptId: null,
              operation: "wind_down",
              operationId: null,
              subjectId: input.goalId,
              payload: {
                goalId: input.goalId,
                why: row.wind_down_why,
                startedAt: input.startedAt,
                settledBy: input.settledBy,
                forceStopped: input.forceStopped,
              },
              recordedAt: at,
            });
            return true;
          }),
        )
        .pipe(Effect.mapError(dbFailure("transaction")));
    },
  );

  /**
   * Records that a running attempt was asked to wind down, with the message it was sent.
   * Once per attempt: a second ask (End after Pause) keeps the first, whose clock it is.
   * Answers when it was asked — the existing time when it already was.
   */
  const recordAttemptWindDown = Effect.fn(
    "ObservationStore.recordAttemptWindDown",
  )(function* (input: {
    readonly attemptId: string;
    readonly why: AttemptWindDownWhy;
    readonly message: string;
    /**
     * The harness would not take the request (review 1, L1): its answer. The attempt is
     * recorded as asked all the same, so its chain step holds the intent in place.
     */
    readonly refused?: string | undefined;
    /** Its tool calls without a result at the ask, one per line. */
    readonly openCalls?: string | null | undefined;
  }) {
    const at = yield* Clock.currentTimeMillis;
    yield* query(
      sql`UPDATE attempts SET wind_down_at = ${at}, wind_down_why = ${input.why},
            wind_down_message = ${input.message},
            wind_down_refused = ${input.refused ?? null},
            wind_down_open_calls = ${input.openCalls ?? null}
          WHERE id = ${input.attemptId} AND wind_down_at IS NULL`,
    );
    const rows = yield* query(
      sql<{
        wind_down_at: number | null;
      }>`SELECT wind_down_at FROM attempts WHERE id = ${input.attemptId}`,
    );
    return Number(rows[0]?.wind_down_at ?? at);
  });

  /**
   * Records that the window ran out on an attempt and it was force-stopped, with the tool
   * call that was in flight when it was, if any: an uncertain outcome, said as one. Written
   * before the stop, so the settlement and the chain step read it.
   */
  const recordAttemptForceStop = Effect.fn(
    "ObservationStore.recordAttemptForceStop",
  )(function* (input: {
    readonly attemptId: string;
    readonly uncertainCall: string | null;
  }) {
    const at = yield* Clock.currentTimeMillis;
    yield* query(
      sql`UPDATE attempts SET force_stopped_at = ${at},
            uncertain_call = COALESCE(uncertain_call, ${input.uncertainCall})
          WHERE id = ${input.attemptId} AND force_stopped_at IS NULL`,
    );
    return at;
  });

  /**
   * Keeps an asked attempt's open tool calls current while it winds down (bug-forge B fix 1),
   * so a run the server's stop cuts off still names what was in flight. Not once it ended.
   */
  const recordAttemptOpenCalls = Effect.fn(
    "ObservationStore.recordAttemptOpenCalls",
  )(function* (input: {
    readonly attemptId: string;
    readonly openCalls: string | null;
  }) {
    yield* query(
      sql`UPDATE attempts SET wind_down_open_calls = ${input.openCalls}
          WHERE id = ${input.attemptId} AND wind_down_at IS NOT NULL
            AND wind_down_end IS NULL`,
    );
  });

  /**
   * Records how an asked attempt's run ended (bug-forge B fix 1, M1), with the tool calls it
   * left in flight — an uncertain outcome — when it did not end its own way. The first end
   * recorded is kept, and so is an uncertain call a force-stop wrote.
   */
  const recordAttemptWindDownEnd = Effect.fn(
    "ObservationStore.recordAttemptWindDownEnd",
  )(function* (input: {
    readonly attemptId: string;
    readonly end: WindDownEnd;
    readonly uncertainCalls: string | null;
  }) {
    yield* query(
      sql`UPDATE attempts SET wind_down_end = COALESCE(wind_down_end, ${input.end}),
            uncertain_call = COALESCE(uncertain_call, ${input.uncertainCalls})
          WHERE id = ${input.attemptId} AND wind_down_at IS NOT NULL`,
    );
  });

  /** A round's stage was asked to wind down: once per round, the first ask kept. */
  const recordRoundWindDown = Effect.fn("ObservationStore.recordRoundWindDown")(
    function* (input: {
      readonly roundId: string;
      readonly why: WindDownWhy;
      readonly message: string;
    }) {
      const at = yield* Clock.currentTimeMillis;
      yield* query(
        sql`UPDATE planner_rounds SET wind_down_at = ${at},
              wind_down_why = ${input.why}, wind_down_message = ${input.message}
            WHERE id = ${input.roundId} AND wind_down_at IS NULL`,
      );
      const rows = yield* query(
        sql<{
          wind_down_at: number | null;
        }>`SELECT wind_down_at FROM planner_rounds WHERE id = ${input.roundId}`,
      );
      return Number(rows[0]?.wind_down_at ?? at);
    },
  );

  /** The window ran out on a round's stage and the round was stopped by force. */
  const recordRoundForceStop = Effect.fn(
    "ObservationStore.recordRoundForceStop",
  )(function* (roundId: string) {
    const at = yield* Clock.currentTimeMillis;
    yield* query(
      sql`UPDATE planner_rounds SET force_stopped_at = ${at}
          WHERE id = ${roundId} AND force_stopped_at IS NULL`,
    );
    return at;
  });

  /** A round's wind-down as recorded, for its view. */
  const roundWindDown = Effect.fn("ObservationStore.roundWindDown")(function* (
    roundId: string,
  ) {
    const rows = yield* query(
      sql<{
        wind_down_at: number | null;
        wind_down_why: string | null;
        wind_down_message: string | null;
        force_stopped_at: number | null;
      }>`SELECT wind_down_at, wind_down_why, wind_down_message, force_stopped_at
          FROM planner_rounds WHERE id = ${roundId}`,
    );
    const row = rows[0];
    return {
      at:
        row?.wind_down_at === null || row === undefined
          ? null
          : Number(row.wind_down_at),
      why: row?.wind_down_why ?? null,
      message: row?.wind_down_message ?? null,
      forceStoppedAt:
        row?.force_stopped_at === null || row === undefined
          ? null
          : Number(row.force_stopped_at),
    } satisfies StoredRoundWindDown;
  });

  return {
    unfinishedWindDowns,
    windDownOf,
    finishWindDown,
    recordAttemptWindDown,
    recordAttemptForceStop,
    recordAttemptOpenCalls,
    recordAttemptWindDownEnd,
    recordRoundWindDown,
    recordRoundForceStop,
    roundWindDown,
  };
});

export type WindDownOperations = Effect.Success<
  ReturnType<typeof makeWindDownOperations>
>;
