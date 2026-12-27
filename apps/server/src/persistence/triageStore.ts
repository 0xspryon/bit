/**
 * Triage, as the store reads and writes it beyond a claim's two halves (findings loop F4).
 *
 * `store.ts` holds the two writes that touch an observation — `beginTriage`, which
 * persists a positive's claim as triage running, and `settleTriage`, which records what its
 * first triage came to. Everything else is here, merged into the target's
 * `ObservationStore` the way `factStore.ts` is:
 *
 * - **Reads**: one claim with its runs, an attempt's and an intent's claims, what holds an
 *   intent open, and the claim a triager is sent.
 * - **Runs**: each run of the triager on a claim is a row — a harness session of its own —
 *   opened before the session is, closed with what it answered.
 * - **A verdict**: `submit_verdict` writes onto its run's row, once, and only while that run
 *   is open; the triage service reads it from there. A triager can write nothing else.
 * - **A claim already recorded** (triage pending): a later check, or the operator, makes it
 *   valid, dismisses it — its observation then leaves every read, through the
 *   `counted_observations` view — or leaves it pending under a new cause.
 * - **The hold**: an intent whose chain reached its outcome while a positive of it was
 *   still unchecked is left open under `intent.chain.triage_pending`; once nothing of it is
 *   unchecked, its claim goes back to the attempt that held it and the chain step runs
 *   again, as if the verdict had come in the call.
 * - **A restart**: the claims a stopped server left running, and the runs it left open.
 *
 * Every write is one transaction with its event, and none does harness work.
 */
import {
  MAX_TRIAGE_REASON_CHARS,
  StoredCitedRequest,
  type RecordObservationInput,
  type TriageCause,
  type TriageDecider,
  type TriageStatus,
  type TriageTrigger,
  type TriageVerdict,
} from "@bit/contracts";
import { Clock, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

import type { TriagerCaller } from "./store";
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

/** The intent event that holds an intent open for a positive nobody has checked yet. */
export const TRIAGE_HOLD_KIND = "intent.chain.triage_pending";

/** One run of the triager on a claim, as stored. */
export interface StoredTriageRun {
  readonly runId: string;
  readonly triageId: string;
  readonly targetId: string;
  readonly number: number;
  readonly trigger: TriageTrigger;
  readonly definitionId: string | null;
  readonly harnessSessionId: string | null;
  readonly instanceId: string | null;
  /**
   * The driver of the harness it ran on (`claude-code`, `pi`), recorded at its start (F4
   * review 2, N2; migration 0036): what says whether the check was confined, even after
   * its instance left the instances file. Null for a run from before the column.
   */
  readonly driver: string | null;
  /**
   * What the session ran with: its role's `ROLE_PERMISSIONS` entry on its driver, recorded
   * at its start (`full`, `preapproved`, `reads`; Follow-ups L, migration 0058). Null for a
   * run from before the column, read by the map as it stood then (`ranWithFullAccess`).
   */
  readonly permissions: string | null;
  readonly providerId: string | null;
  readonly modelId: string | null;
  /** The model as it was chosen: the catalogue's id. */
  readonly model: string | null;
  readonly thinking: string | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly verdict: TriageVerdict | null;
  readonly cause: TriageCause | null;
  readonly reason: string | null;
}

/** One triaged claim, as stored. */
export interface StoredTriage {
  readonly triageId: string;
  readonly targetId: string;
  readonly intentId: string;
  readonly goalId: string | null;
  readonly attemptId: string;
  /** An `observation`'s claim, or a positive `result` checked in `end_attempt` (F5). */
  readonly subject: "observation" | "result";
  readonly observationId: string | null;
  readonly status: TriageStatus;
  readonly cause: TriageCause | null;
  readonly reason: string | null;
  readonly decidedBy: TriageDecider | null;
  readonly dismissal: number | null;
  readonly testedClaim: string;
  readonly resultLine: string;
  readonly requests: readonly StoredCitedRequest[];
  readonly runCount: number;
  readonly autoRetriaged: boolean;
  /** Since when bit has given up checking it (round yolo1), while it is pending; else null. */
  readonly uncheckedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly runs: readonly StoredTriageRun[];
}

/** A claim that is not what a write needs it to be, in a sentence. */
export class TriageRefused extends Schema.TaggedError<TriageRefused>()(
  "TriageRefused",
  {
    reason: Schema.Literals([
      "not_found",
      "not_pending",
      "check_running",
      "reason_required",
      "run_closed",
      "invalid",
      "nothing_under_it",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

interface TriageRow {
  readonly id: string;
  readonly target_id: string;
  readonly intent_id: string;
  readonly goal_id: string | null;
  readonly attempt_id: string;
  readonly subject: string;
  readonly observation_id: string | null;
  readonly status: string;
  readonly cause: string | null;
  readonly verdict_reason: string | null;
  readonly decided_by: string | null;
  readonly dismissal: number | null;
  readonly tested_claim: string;
  readonly result_line: string;
  readonly requests: string;
  readonly runs: number;
  readonly auto_retriaged: number;
  readonly unchecked_at: number | null;
  readonly created_at: number;
  readonly updated_at: number;
}

interface RunRow {
  readonly id: string;
  readonly triage_id: string;
  readonly target_id: string;
  readonly number: number;
  readonly trigger: string;
  readonly definition_id: string | null;
  readonly harness_session_id: string | null;
  readonly harness_instance_id: string | null;
  readonly driver: string | null;
  readonly permissions: string | null;
  readonly provider_id: string | null;
  readonly model_id: string | null;
  readonly model: string | null;
  readonly thinking: string | null;
  readonly started_at: number;
  readonly ended_at: number | null;
  readonly verdict: string | null;
  readonly cause: string | null;
  readonly reason: string | null;
}

const decodeRequests = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(StoredCitedRequest)),
);

const runOf = (row: RunRow): StoredTriageRun => ({
  runId: row.id,
  triageId: row.triage_id,
  targetId: row.target_id,
  number: Number(row.number),
  trigger: row.trigger as TriageTrigger,
  definitionId: row.definition_id,
  harnessSessionId: row.harness_session_id,
  instanceId: row.harness_instance_id,
  driver: row.driver,
  permissions: row.permissions,
  providerId: row.provider_id,
  modelId: row.model_id,
  model: row.model,
  thinking: row.thinking,
  startedAt: Number(row.started_at),
  endedAt: row.ended_at === null ? null : Number(row.ended_at),
  verdict: row.verdict as TriageVerdict | null,
  cause: row.cause as TriageCause | null,
  reason: row.reason,
});

/** The attempt a triage hold's event names; `undefined` for a payload that does not read. */
const heldByOf = (payload: string): string | undefined => {
  try {
    const parsed = JSON.parse(payload) as { attemptId?: unknown };
    return typeof parsed.attemptId === "string" ? parsed.attemptId : undefined;
  } catch {
    return undefined;
  }
};

const triageOf = (
  row: TriageRow,
  runs: readonly StoredTriageRun[],
): StoredTriage => {
  let requests: readonly StoredCitedRequest[];
  try {
    requests = decodeRequests(row.requests);
  } catch {
    // A row whose citations no longer read shows none rather than failing every view.
    requests = [];
  }
  return {
    triageId: row.id,
    targetId: row.target_id,
    intentId: row.intent_id,
    goalId: row.goal_id,
    attemptId: row.attempt_id,
    subject: row.subject === "result" ? "result" : "observation",
    observationId: row.observation_id,
    status: row.status as TriageStatus,
    cause: row.cause as TriageCause | null,
    reason: row.verdict_reason,
    decidedBy: row.decided_by as TriageDecider | null,
    dismissal: row.dismissal === null ? null : Number(row.dismissal),
    testedClaim: row.tested_claim,
    resultLine: row.result_line,
    requests,
    runCount: Number(row.runs),
    autoRetriaged: Number(row.auto_retriaged) === 1,
    uncheckedAt:
      row.unchecked_at === null || row.status !== "pending"
        ? null
        : Number(row.unchecked_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    runs: runs.filter((run) => run.triageId === row.id),
  };
};

const dbFailure =
  (operation: "query" | "transaction") =>
  (error: unknown): DatabaseError =>
    error instanceof DatabaseError
      ? error
      : (error as { _tag?: string })._tag === "SqlError"
        ? asDatabaseError(operation)(error as never)
        : new DatabaseError({
            operation,
            reason: "a triage record could not be read or written",
            cause: error,
          });

/** What a run reads when it ends without a verdict of its own. */
export const RUN_STOPPED_BY_SERVER =
  "The server stopped while the triager ran.";

/** A reason cut to what a row holds, one paragraph. */
const reasonText = (reason: string | null | undefined): string | null => {
  const text = (reason ?? "").trim();
  return text === "" ? null : text.slice(0, MAX_TRIAGE_REASON_CHARS);
};

export const makeTriageOperations = Effect.fnUntraced(function* (deps: {
  readonly appendEvent: AppendEvent;
}) {
  const sql = yield* SqlClient.SqlClient;

  const query = <A>(
    effect: Effect.Effect<A, unknown>,
  ): Effect.Effect<A, DatabaseError> =>
    effect.pipe(Effect.mapError(dbFailure("query")));
  const inTx = <A, E>(
    effect: Effect.Effect<A, E>,
  ): Effect.Effect<A, DatabaseError | Extract<E, TriageRefused>> =>
    effect.pipe(
      Effect.mapError((error) =>
        error instanceof TriageRefused
          ? (error as Extract<E, TriageRefused>)
          : dbFailure("transaction")(error),
      ),
    );
  const transaction = <A, E>(
    effect: Effect.Effect<A, E>,
  ): Effect.Effect<A, DatabaseError | Extract<E, TriageRefused>> =>
    inTx(sql.withTransaction(effect));

  const TRIAGE_COLUMNS = `observation_triage.id AS id,
    observation_triage.target_id AS target_id,
    observation_triage.intent_id AS intent_id,
    (SELECT intents.goal_id FROM intents
      WHERE intents.id = observation_triage.intent_id) AS goal_id,
    observation_triage.attempt_id AS attempt_id,
    observation_triage.subject AS subject,
    observation_triage.observation_id AS observation_id,
    observation_triage.status AS status, observation_triage.cause AS cause,
    observation_triage.verdict_reason AS verdict_reason,
    observation_triage.decided_by AS decided_by,
    observation_triage.dismissal AS dismissal,
    observation_triage.tested_claim AS tested_claim,
    observation_triage.result_line AS result_line,
    observation_triage.requests AS requests, observation_triage.runs AS runs,
    observation_triage.auto_retriaged AS auto_retriaged,
    observation_triage.unchecked_at AS unchecked_at,
    observation_triage.created_at AS created_at,
    observation_triage.updated_at AS updated_at`;

  const RUN_COLUMNS = `triage_runs.id AS id, triage_runs.triage_id AS triage_id,
    triage_runs.target_id AS target_id, triage_runs.number AS number,
    triage_runs.trigger AS trigger, triage_runs.definition_id AS definition_id,
    triage_runs.harness_session_id AS harness_session_id,
    triage_runs.harness_instance_id AS harness_instance_id,
    triage_runs.driver AS driver, triage_runs.permissions AS permissions,
    triage_runs.provider_id AS provider_id, triage_runs.model_id AS model_id,
    triage_runs.model AS model, triage_runs.thinking AS thinking,
    triage_runs.started_at AS started_at, triage_runs.ended_at AS ended_at,
    triage_runs.verdict AS verdict, triage_runs.cause AS cause,
    triage_runs.reason AS reason`;

  /** Rows with their runs, in the rows' own order. */
  const withRuns = Effect.fnUntraced(function* (rows: readonly TriageRow[]) {
    if (rows.length === 0) return [] as StoredTriage[];
    const runs =
      yield* sql<RunRow>`SELECT ${sql.literal(RUN_COLUMNS)} FROM triage_runs
        WHERE triage_runs.triage_id IN ${sql.in(rows.map((row) => row.id))}
        ORDER BY triage_runs.triage_id, triage_runs.number`;
    const read = runs.map(runOf);
    return rows.map((row) => triageOf(row, read));
  });

  /** One claim with its runs, or `undefined`. */
  const triage = Effect.fn("ObservationStore.triage")(function* (
    triageId: string,
  ) {
    return yield* query(
      Effect.gen(function* () {
        const rows = yield* sql<TriageRow>`SELECT ${sql.literal(TRIAGE_COLUMNS)}
            FROM observation_triage WHERE observation_triage.id = ${triageId}`;
        return (yield* withRuns(rows))[0];
      }),
    );
  });

  /** An attempt's claims, in the order it recorded them. */
  const triagesForAttempt = Effect.fn("ObservationStore.triagesForAttempt")(
    function* (attemptId: string) {
      return yield* query(
        Effect.gen(function* () {
          const rows =
            yield* sql<TriageRow>`SELECT ${sql.literal(TRIAGE_COLUMNS)}
              FROM observation_triage
              WHERE observation_triage.attempt_id = ${attemptId}
              ORDER BY observation_triage.created_at, observation_triage.id`;
          return yield* withRuns(rows);
        }),
      );
    },
  );

  /** Every claim of one goal's intents, oldest first. */
  const triagesForGoal = Effect.fn("ObservationStore.triagesForGoal")(
    function* (goalId: string) {
      return yield* query(
        Effect.gen(function* () {
          const rows =
            yield* sql<TriageRow>`SELECT ${sql.literal(TRIAGE_COLUMNS)}
              FROM observation_triage
              INNER JOIN intents ON intents.id = observation_triage.intent_id
              WHERE intents.goal_id = ${goalId}
              ORDER BY observation_triage.created_at, observation_triage.id`;
          return yield* withRuns(rows);
        }),
      );
    },
  );

  /** Every claim of one intent, oldest first. */
  const triagesForIntent = Effect.fn("ObservationStore.triagesForIntent")(
    function* (intentId: string) {
      return yield* query(
        Effect.gen(function* () {
          const rows =
            yield* sql<TriageRow>`SELECT ${sql.literal(TRIAGE_COLUMNS)}
              FROM observation_triage
              WHERE observation_triage.intent_id = ${intentId}
              ORDER BY observation_triage.created_at, observation_triage.id`;
          return yield* withRuns(rows);
        }),
      );
    },
  );

  /**
   * The triage state of every recorded observation of a target that has one, by
   * observation id: what an observation's chip and line read.
   */
  const observationTriages = Effect.fn("ObservationStore.observationTriages")(
    function* (targetId: string) {
      const rows = yield* query(
        sql<{
          id: string;
          observation_id: string;
          status: string;
          cause: string | null;
          decided_by: string | null;
          unchecked_at: number | null;
        }>`SELECT id, observation_id, status, cause, decided_by, unchecked_at
            FROM observation_triage
            WHERE target_id = ${targetId} AND observation_id IS NOT NULL
              -- A result's row (F5) rests on an observation; it is not that
              -- observation's own triage.
              AND subject = 'observation'
              AND status IN ('valid', 'pending')`,
      );
      return new Map(
        rows.map((row) => [
          row.observation_id,
          {
            triageId: row.id,
            status: row.status as "valid" | "pending",
            cause: row.cause as TriageCause | null,
            decidedBy: row.decided_by as TriageDecider | null,
            ...(row.status === "pending" && row.unchecked_at !== null
              ? { unchecked: true as const }
              : {}),
          },
        ]),
      );
    },
  );

  /**
   * What of an intent nobody has finished checking yet: a positive whose triage is running
   * or pending, and — findings loop F6b-1 — a report still under review or waiting for the
   * operator (`report: true`; its id in `triageId`). While there is one the intent cannot
   * reach an outcome: a report's verdict decides whether a finding intent is confirmed,
   * even when its worker is gone.
   *
   * What bit gave up checking (`unchecked_at`, round yolo1) holds nothing.
   */
  const uncheckedPositives = Effect.fn("ObservationStore.uncheckedPositives")(
    function* (intentId: string) {
      const rows = yield* query(
        sql<{
          id: string;
          observation_id: string | null;
          report: number;
          with_operator: number;
        }>`SELECT id, observation_id, 0 AS report, 0 AS with_operator, created_at
            FROM observation_triage
            WHERE intent_id = ${intentId}
              AND (status = 'running' OR (status = 'pending' AND unchecked_at IS NULL))
          UNION ALL
          SELECT id, NULL AS observation_id, 1 AS report,
                 (state = 'review_failed') AS with_operator, created_at
            FROM report_submissions
            WHERE intent_id = ${intentId}
              AND (state IN ('received', 'triaging', 'reviewing')
                   OR (state = 'review_failed' AND unchecked_at IS NULL))
          ORDER BY created_at, id`,
      );
      return rows.map((row) => ({
        triageId: row.id,
        observationId: row.observation_id,
        report: Number(row.report) === 1,
        // A report whose review failed: the operator's to decide, not a check still
        // running (F6b-2 review 1, L4).
        withOperator: Number(row.with_operator) === 1,
      }));
    },
  );

  /** The claim a triager is sent: its id, and the worker's input as it was stored. */
  const triageClaim = Effect.fn("ObservationStore.triageClaim")(function* (
    triageId: string,
  ) {
    const rows = yield* query(
      sql<{
        id: string;
        observation_id: string | null;
        input: string;
        status: string;
        subject: string;
        tested_claim: string;
        result_line: string;
        requests: string;
      }>`SELECT id, observation_id, input, status, subject, tested_claim, result_line,
            requests
          FROM observation_triage WHERE id = ${triageId}`,
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    let requests: readonly StoredCitedRequest[];
    try {
      requests = decodeRequests(row.requests);
    } catch {
      requests = [];
    }
    return {
      triageId: row.id,
      observationId: row.observation_id,
      status: row.status as TriageStatus,
      /**
       * What the claim is (findings loop F5): an observation as it was sent — `input` is
       * then the stored JSON `store.ts`'s `TriageInputJson` decodes — or a positive result,
       * whose claim is these three fields and nothing else.
       */
      subject: row.subject === "result" ? ("result" as const) : "observation",
      testedClaim: row.tested_claim,
      resultLine: row.result_line,
      requests,
      input: row.input,
    };
  });

  /** Every run of one target, newest first: its triager sessions. */
  const triageRuns = Effect.fn("ObservationStore.triageRuns")(function* (
    targetId: string,
    limit: number,
  ) {
    const rows = yield* query(
      sql<
        RunRow & {
          readonly triage_status: string;
          readonly triage_cause: string | null;
          readonly triage_unchecked_at: number | null;
          readonly observation_id: string | null;
          readonly attempt_id: string;
          readonly intent_id: string;
          readonly goal_id: string | null;
          readonly question: string | null;
          readonly dismissal: number | null;
          readonly subject: string;
        }
      >`SELECT ${sql.literal(RUN_COLUMNS)},
            observation_triage.status AS triage_status,
            observation_triage.subject AS subject,
            observation_triage.cause AS triage_cause,
            observation_triage.unchecked_at AS triage_unchecked_at,
            observation_triage.observation_id AS observation_id,
            observation_triage.attempt_id AS attempt_id,
            observation_triage.intent_id AS intent_id,
            observation_triage.dismissal AS dismissal,
            intents.goal_id AS goal_id, intents.question AS question
          FROM triage_runs
          INNER JOIN observation_triage
            ON observation_triage.id = triage_runs.triage_id
          LEFT JOIN intents ON intents.id = observation_triage.intent_id
          WHERE triage_runs.target_id = ${targetId}
          ORDER BY triage_runs.started_at DESC, triage_runs.id DESC
          LIMIT ${limit}`,
    );
    return rows.map((row) => ({
      run: runOf(row),
      triageStatus: row.triage_status as TriageStatus,
      unchecked:
        row.triage_status === "pending" && row.triage_unchecked_at !== null,
      subject:
        row.subject === "result"
          ? ("result" as const)
          : ("observation" as const),
      observationId: row.observation_id,
      attemptId: row.attempt_id,
      intentId: row.intent_id,
      goalId: row.goal_id,
      question: row.question,
      dismissal: row.dismissal === null ? null : Number(row.dismissal),
    }));
  });

  /** How many runs a target has, for a list that reads only the newest. */
  const triageRunCount = Effect.fn("ObservationStore.triageRunCount")(
    function* (targetId: string) {
      const rows = yield* query(
        sql<{ value: number }>`SELECT COUNT(*) AS value FROM triage_runs
            WHERE target_id = ${targetId}`,
      );
      return Number(rows[0]?.value ?? 0);
    },
  );

  /** How many runs each claim of a target has had, by claim id. */
  const triageRunCountsByClaim = Effect.fn(
    "ObservationStore.triageRunCountsByClaim",
  )(function* (targetId: string) {
    const rows = yield* query(
      sql<{ id: string; runs: number }>`SELECT id, runs FROM observation_triage
          WHERE target_id = ${targetId}`,
    );
    return new Map(rows.map((row) => [row.id, Number(row.runs)]));
  });

  /** One run with its claim's ids, or `undefined`. */
  const triageRun = Effect.fn("ObservationStore.triageRun")(function* (
    runId: string,
  ) {
    const rows = yield* query(
      sql<RunRow>`SELECT ${sql.literal(RUN_COLUMNS)} FROM triage_runs
          WHERE triage_runs.id = ${runId}`,
    );
    const row = rows[0];
    return row === undefined ? undefined : runOf(row);
  });

  /**
   * Opens one run of the triager on a claim, before its session is: the row first, then
   * the session it names. Refused for a claim that is settled (valid or dismissed), and for
   * one whose earlier run is still open — one check at a time. `restart` marks the claim's
   * one automatic re-triage as used, in the same transaction.
   */
  const startTriageRun = Effect.fn("ObservationStore.startTriageRun")(
    function* (input: {
      readonly runId: string;
      readonly triageId: string;
      readonly trigger: TriageTrigger;
      readonly definitionId: string | null;
      readonly harnessSessionId: string | null;
      readonly instanceId: string | null;
      /** The instance's driver, kept with the run (F4 review 2, N2). */
      readonly driver: string | null;
      /** What the session is started with (Follow-ups L). Absent: null, read as before 0058. */
      readonly permissions?: string | null | undefined;
      readonly providerId: string | null;
      readonly modelId: string | null;
      readonly model: string | null;
      readonly thinking: string | null;
    }) {
      const at = yield* Clock.currentTimeMillis;
      return yield* transaction(
        Effect.gen(function* () {
          const rows = yield* sql<{
            status: string;
            runs: number;
            target_id: string;
            auto_retriaged: number;
          }>`SELECT status, runs, target_id, auto_retriaged FROM observation_triage
              WHERE id = ${input.triageId}`;
          const row = rows[0];
          if (row === undefined)
            return yield* new TriageRefused({
              reason: "not_found",
              detail: `no triage ${input.triageId} is recorded`,
            });
          if (row.status !== "running" && row.status !== "pending")
            return yield* new TriageRefused({
              reason: "not_pending",
              detail: `triage ${input.triageId} is ${row.status}: there is nothing left to check`,
            });
          if (input.trigger === "restart" && Number(row.auto_retriaged) === 1)
            return yield* new TriageRefused({
              reason: "invalid",
              detail: `triage ${input.triageId} already had its one automatic re-triage`,
            });
          const open = yield* sql<{ id: string }>`SELECT id FROM triage_runs
              WHERE triage_id = ${input.triageId} AND ended_at IS NULL`;
          if (open.length > 0)
            return yield* new TriageRefused({
              reason: "check_running",
              detail: `a check of triage ${input.triageId} is already running`,
            });
          const number = Number(row.runs) + 1;
          yield* sql`INSERT INTO triage_runs (
              id, triage_id, target_id, number, trigger, definition_id,
              harness_session_id, harness_instance_id, driver, permissions, provider_id,
              model_id, model, thinking, started_at
            ) VALUES (
              ${input.runId}, ${input.triageId}, ${row.target_id}, ${number},
              ${input.trigger}, ${input.definitionId}, ${input.harnessSessionId},
              ${input.instanceId}, ${input.driver}, ${input.permissions ?? null},
              ${input.providerId}, ${input.modelId}, ${input.model}, ${input.thinking},
              ${at}
            )`;
          yield* sql`UPDATE observation_triage
              SET runs = ${number}, triage_session_id = ${input.harnessSessionId},
                  auto_retriaged = CASE WHEN ${input.trigger} = 'restart' THEN 1
                                        ELSE auto_retriaged END,
                  updated_at = ${at}
              WHERE id = ${input.triageId}`;
          return { runId: input.runId, number, startedAt: at };
        }),
      );
    },
  );

  /** The session a run's harness actually opened, when it is not the one asked for. */
  const bindTriageRunSession = Effect.fn(
    "ObservationStore.bindTriageRunSession",
  )(function* (runId: string, harnessSessionId: string) {
    yield* query(
      sql`UPDATE triage_runs SET harness_session_id = ${harnessSessionId}
          WHERE id = ${runId}`,
    );
    yield* query(
      sql`UPDATE observation_triage SET triage_session_id = ${harnessSessionId}
          WHERE id = (SELECT triage_id FROM triage_runs WHERE id = ${runId})`,
    );
  });

  /**
   * A triager's `submit_verdict`, written onto its run: once, and only while the run is
   * open. A second call is answered with the first verdict and changes nothing. The claim
   * itself is settled by the triage service, which reads the verdict from here: a triager
   * writes nothing but this.
   */
  const recordTriageVerdict = Effect.fn("ObservationStore.recordTriageVerdict")(
    function* (
      caller: TriagerCaller,
      input: {
        readonly observationId: string;
        readonly verdict: TriageVerdict;
        readonly reason: string;
        readonly cause: TriageCause | null;
      },
    ) {
      return yield* transaction(
        Effect.gen(function* () {
          const rows = yield* sql<{
            triage_id: string;
            ended_at: number | null;
            verdict: string | null;
            cause: string | null;
            reason: string | null;
            observation_id: string | null;
          }>`SELECT triage_runs.triage_id AS triage_id,
                triage_runs.ended_at AS ended_at, triage_runs.verdict AS verdict,
                triage_runs.cause AS cause, triage_runs.reason AS reason,
                observation_triage.observation_id AS observation_id
              FROM triage_runs
              INNER JOIN observation_triage
                ON observation_triage.id = triage_runs.triage_id
              WHERE triage_runs.id = ${caller.runId}
                AND triage_runs.triage_id = ${caller.triageId}`;
          const row = rows[0];
          if (row === undefined)
            return yield* new TriageRefused({
              reason: "not_found",
              detail:
                "this session's check is not recorded, so no verdict was taken",
            });
          if (
            input.observationId !== caller.triageId &&
            input.observationId !== row.observation_id
          )
            return yield* new TriageRefused({
              reason: "invalid",
              detail: `observation_id '${input.observationId}' is not the one you were sent (${caller.triageId}). No verdict was taken: call submit_verdict again with that id`,
            });
          if (row.verdict !== null)
            return {
              triageId: row.triage_id,
              verdict: row.verdict as TriageVerdict,
              cause: row.cause as TriageCause | null,
              reason: row.reason ?? "",
              replayed: true,
            };
          if (row.ended_at !== null)
            return yield* new TriageRefused({
              reason: "run_closed",
              detail:
                "this check has ended, so the verdict was not taken: the claim was left for the operator",
            });
          const reason = reasonText(input.reason);
          if (reason === null)
            return yield* new TriageRefused({
              reason: "reason_required",
              detail:
                "reason is empty. No verdict was taken: call submit_verdict again with one or two sentences saying what the cited requests show",
            });
          if (input.verdict === "couldnt_check" && input.cause === null)
            return yield* new TriageRefused({
              reason: "invalid",
              detail:
                "a couldnt_check verdict names its cause. No verdict was taken: call submit_verdict again with cause 'proxy_unreachable' (the proxy's tools fail, or are still missing after you looked them up with your tool search, where you have one) or 'request_not_found' (the history you can read does not hold the cited ids)",
            });
          if (input.verdict !== "couldnt_check" && input.cause !== null)
            return yield* new TriageRefused({
              reason: "invalid",
              detail: `cause goes only with a couldnt_check verdict, and this one is ${input.verdict}. No verdict was taken: call submit_verdict again without cause`,
            });
          yield* sql`UPDATE triage_runs
              SET verdict = ${input.verdict}, cause = ${input.cause},
                  reason = ${reason}
              WHERE id = ${caller.runId} AND verdict IS NULL`;
          return {
            triageId: row.triage_id,
            verdict: input.verdict,
            cause: input.cause,
            reason,
            replayed: false,
          };
        }),
      );
    },
  );

  /**
   * Closes a run: when it ended, and — for one that gave no verdict of its own — why the
   * claim was left unchecked. A run already closed is left as it is.
   */
  const finishTriageRun = Effect.fn("ObservationStore.finishTriageRun")(
    function* (
      runId: string,
      ended?: {
        readonly cause: TriageCause;
        readonly reason: string | null;
      },
    ) {
      const at = yield* Clock.currentTimeMillis;
      yield* query(
        sql`UPDATE triage_runs
            SET ended_at = ${at},
                cause = CASE WHEN verdict IS NULL THEN ${ended?.cause ?? null}
                             ELSE cause END,
                reason = CASE WHEN verdict IS NULL THEN ${reasonText(ended?.reason)}
                              ELSE reason END
            WHERE id = ${runId} AND ended_at IS NULL`,
      );
    },
  );

  /**
   * What a later check, or the operator, makes of a positive that was recorded **pending**.
   *
   * - `valid` — it stands: by the triager's re-check, or marked by the operator.
   * - `dismissed` — it never counted: the row becomes its triage record and its observation
   *   leaves every read (`counted_observations`). A reason is required.
   * - `pending` — a re-check could not check it either: the cause and the reason move.
   *
   * Refused for a claim that is not pending, so two decisions racing settle it once.
   */
  const resolvePendingTriage = Effect.fn(
    "ObservationStore.resolvePendingTriage",
  )(function* (
    triageId: string,
    outcome:
      | {
          readonly status: "valid";
          readonly decidedBy: TriageDecider;
          readonly reason: string | null;
        }
      | {
          readonly status: "dismissed";
          readonly decidedBy: TriageDecider;
          readonly reason: string;
        }
      | {
          readonly status: "pending";
          readonly cause: TriageCause;
          readonly reason: string | null;
        },
  ) {
    const at = yield* Clock.currentTimeMillis;
    return yield* transaction(
      Effect.gen(function* () {
        const rows = yield* sql<{
          status: string;
          target_id: string;
          intent_id: string;
          attempt_id: string;
          observation_id: string | null;
          tested_claim: string;
          subject: string;
        }>`SELECT status, target_id, intent_id, attempt_id, observation_id,
              tested_claim, subject
            FROM observation_triage WHERE id = ${triageId}`;
        const row = rows[0];
        if (row === undefined)
          return yield* new TriageRefused({
            reason: "not_found",
            detail: `no triage ${triageId} is recorded`,
          });
        if (row.status !== "pending")
          return yield* new TriageRefused({
            reason: "not_pending",
            detail: `this positive is no longer waiting for a check: its triage is ${row.status}`,
          });
        /*
         * A result is never made valid over nothing (F5 review 1, N9). A pending result
         * rests on a positive observation of its attempt; once every one was dismissed,
         * Mark valid — or a re-check's valid — used to be accepted and change nothing:
         * the chain already counts the attempt's Positive as void. Refused, saying what
         * is true and what is left to do; Dismiss still closes the claim.
         */
        if (row.subject === "result" && outcome.status === "valid") {
          const standing = yield* sql<{ n: number }>`SELECT COUNT(*) AS n
              FROM counted_observations
              WHERE attempt_id = ${row.attempt_id} AND outcome = 'positive'`;
          if (Number(standing[0]?.n ?? 0) === 0)
            return yield* new TriageRefused({
              reason: "nothing_under_it",
              detail:
                "This result has nothing under it: the positive observation it rested on was dismissed, so marking it valid would confirm nothing. Dismiss it, with the reason, to close it.",
            });
        }
        const reason = reasonText(outcome.reason);
        if (outcome.status === "dismissed" && reason === null)
          return yield* new TriageRefused({
            reason: "reason_required",
            detail:
              "A dismissal needs a reason: it is what the next worker is told.",
          });
        const operator =
          outcome.status !== "pending" && outcome.decidedBy === "operator";
        if (outcome.status === "pending")
          yield* sql`UPDATE observation_triage
              SET cause = ${outcome.cause}, verdict_reason = ${reason},
                  updated_at = ${at}
              WHERE id = ${triageId}`;
        else
          yield* sql`UPDATE observation_triage
              SET status = ${outcome.status}, cause = NULL,
                  verdict_reason = ${reason}, decided_by = ${outcome.decidedBy},
                  updated_at = ${at}
              WHERE id = ${triageId}`;
        yield* deps.appendEvent({
          kind:
            outcome.status === "pending"
              ? "observation.triage.pending"
              : outcome.status === "valid"
                ? operator
                  ? "observation.triage.marked_valid"
                  : "observation.triage.valid"
                : operator
                  ? "observation.triage.operator_dismissed"
                  : "observation.triage.dismissed",
          targetId: row.target_id,
          callerScope: operator ? `${row.target_id}/operator` : null,
          intentId: row.intent_id,
          attemptId: row.attempt_id,
          operation: "triage",
          operationId: null,
          subjectId: triageId,
          payload: {
            triageId,
            observationId: row.observation_id,
            testedClaim: row.tested_claim,
            ...(outcome.status === "pending"
              ? { cause: outcome.cause }
              : { decidedBy: outcome.decidedBy, late: true }),
            ...(reason === null ? {} : { reason }),
          },
          recordedAt: at,
        });
        return {
          triageId,
          targetId: row.target_id,
          intentId: row.intent_id,
          attemptId: row.attempt_id,
          observationId: row.observation_id,
          status: outcome.status,
        };
      }),
    );
  });

  /** The operator asked for a re-triage: its Event-log entry (the run row is the record). */
  const recordRetriageRequested = Effect.fn(
    "ObservationStore.recordRetriageRequested",
  )(function* (triageId: string) {
    const at = yield* Clock.currentTimeMillis;
    return yield* transaction(
      Effect.gen(function* () {
        const rows = yield* sql<{
          status: string;
          target_id: string;
          intent_id: string;
          attempt_id: string;
          observation_id: string | null;
        }>`SELECT status, target_id, intent_id, attempt_id, observation_id
            FROM observation_triage WHERE id = ${triageId}`;
        const row = rows[0];
        if (row === undefined)
          return yield* new TriageRefused({
            reason: "not_found",
            detail: `no triage ${triageId} is recorded`,
          });
        if (row.status !== "pending")
          return yield* new TriageRefused({
            reason: "not_pending",
            detail: `this positive is no longer waiting for a check: its triage is ${row.status}`,
          });
        const open = yield* sql<{ id: string }>`SELECT id FROM triage_runs
            WHERE triage_id = ${triageId} AND ended_at IS NULL`;
        if (open.length > 0)
          return yield* new TriageRefused({
            reason: "check_running",
            detail: "A check of this positive is already running.",
          });
        yield* deps.appendEvent({
          kind: "observation.triage.retriage_requested",
          targetId: row.target_id,
          callerScope: `${row.target_id}/operator`,
          intentId: row.intent_id,
          attemptId: row.attempt_id,
          operation: "triage",
          operationId: null,
          subjectId: triageId,
          payload: { triageId, observationId: row.observation_id },
          recordedAt: at,
        });
        return { targetId: row.target_id, intentId: row.intent_id };
      }),
    );
  });

  /**
   * What a stopped server left of triage (startup, before anything runs): the runs it left
   * open are closed — no session of theirs survived it — and the claims it left `running`
   * are named for the caller to record pending. A claim is offered **one** automatic
   * re-triage: `retriage` lists the pending ones a stop interrupted that never had theirs.
   */
  const interruptedTriages = Effect.fn("ObservationStore.interruptedTriages")(
    function* (targetId: string) {
      const at = yield* Clock.currentTimeMillis;
      return yield* transaction(
        Effect.gen(function* () {
          const open = yield* sql<{
            id: string;
            triage_id: string;
          }>`SELECT id, triage_id FROM triage_runs
              WHERE target_id = ${targetId} AND ended_at IS NULL`;
          if (open.length > 0)
            yield* sql`UPDATE triage_runs
                SET ended_at = ${at},
                    cause = CASE WHEN verdict IS NULL THEN 'triager_failed'
                                 ELSE cause END,
                    reason = CASE WHEN verdict IS NULL THEN ${RUN_STOPPED_BY_SERVER}
                                  ELSE reason END
                WHERE target_id = ${targetId} AND ended_at IS NULL`;
          const running = yield* sql<{ id: string }>`SELECT id
              FROM observation_triage
              WHERE target_id = ${targetId} AND status = 'running'
              ORDER BY created_at, id`;
          // A re-check a stop cut short leaves its claim pending under the old cause; it
          // counts as interrupted too, and is offered the automatic one if it had none.
          const cut = [...new Set(open.map((run) => run.triage_id))];
          const pending =
            cut.length === 0
              ? []
              : yield* sql<{ id: string }>`SELECT id FROM observation_triage
                  WHERE id IN ${sql.in(cut)} AND status = 'pending'
                    AND auto_retriaged = 0`;
          return {
            running: running.map((row) => row.id),
            retriage: pending.map((row) => row.id),
          };
        }),
      );
    },
  );

  /**
   * The claims of a target a server stop interrupted that may still have their one
   * automatic re-triage: pending, never auto-retriaged, and with no check running.
   */
  const autoRetriageable = Effect.fn("ObservationStore.autoRetriageable")(
    function* (triageIds: readonly string[]) {
      if (triageIds.length === 0) return [] as string[];
      const rows = yield* query(
        sql<{ id: string }>`SELECT id FROM observation_triage
            WHERE id IN ${sql.in(triageIds)} AND status = 'pending'
              AND auto_retriaged = 0
            ORDER BY created_at, id`,
      );
      return rows.map((row) => row.id);
    },
  );

  /**
   * An attempt's claims still `running`: what a Stop, a Pause or the attempt's own end has
   * to wind down with it.
   */
  const runningTriagesOf = Effect.fn("ObservationStore.runningTriagesOf")(
    function* (attemptId: string) {
      const rows = yield* query(
        sql<{ id: string }>`SELECT id FROM observation_triage
            WHERE attempt_id = ${attemptId} AND status = 'running'`,
      );
      return rows.map((row) => row.id);
    },
  );

  /**
   * What the triager dismissed **after** a positive of this attempt had been recorded — a
   * re-triage, or the operator's Dismiss — oldest first: what the next worker's handoff
   * says, one line each — and what bit could not check and gave up on. A dismissal in the call is the worker's own failed tool result
   * and is not here.
   */
  const lateDismissalsOf = Effect.fn("ObservationStore.lateDismissalsOf")(
    function* (attemptId: string) {
      const rows = yield* query(
        sql<{
          tested_claim: string;
          verdict_reason: string | null;
          decided_by: string | null;
          subject: string;
          unchecked_at: number | null;
        }>`SELECT tested_claim, verdict_reason, decided_by, subject,
              CASE WHEN status = 'pending' THEN unchecked_at END AS unchecked_at
            FROM observation_triage
            WHERE attempt_id = ${attemptId}
              AND (status = 'dismissed'
                   OR (status = 'pending' AND unchecked_at IS NOT NULL))
              AND observation_id IS NOT NULL
            ORDER BY updated_at, id`,
      );
      return rows.map((row) => ({
        testedClaim: row.tested_claim,
        reason: row.verdict_reason ?? "",
        decidedBy: (row.decided_by ?? "triager") as TriageDecider,
        // One bit gave up checking in YOLO mode (round yolo1): it counts no more either.
        uncheckedAt: row.unchecked_at,
        // A result the attempt ended with (findings loop F5), not a positive it recorded.
        ...(row.subject === "result" ? { subject: "result" as const } : {}),
      }));
    },
  );

  /**
   * Gives an intent a triage hold left open back to the attempt that held it, once nothing
   * of it is unchecked: `open`, last left by {@link TRIAGE_HOLD_KIND}, and no claim of it
   * running or pending. Answers that attempt, for the caller to run its chain step again —
   * or `undefined` when the intent is not held that way (any more), which changes nothing.
   *
   * `leaveKinds` is the goal loop's list of the events that say what last put an open
   * intent where it is, so "last left by" means here what it means to the loop.
   */
  const reclaimTriageHeld = Effect.fn("ObservationStore.reclaimTriageHeld")(
    function* (intentId: string, leaveKinds: readonly string[]) {
      return yield* transaction(
        Effect.gen(function* () {
          // A report under review holds it too (findings loop F6b-1).
          const unchecked = yield* sql<{ id: string }>`SELECT id
              FROM observation_triage
              WHERE intent_id = ${intentId}
                AND (status = 'running'
                     OR (status = 'pending' AND unchecked_at IS NULL))
            UNION ALL
            SELECT id FROM report_submissions
              WHERE intent_id = ${intentId}
                AND (state IN ('received', 'triaging', 'reviewing')
                     OR (state = 'review_failed' AND unchecked_at IS NULL))
            LIMIT 1`;
          if (unchecked.length > 0) return undefined;
          const last = yield* sql<{
            kind: string;
            payload: string;
          }>`SELECT kind, payload FROM events
              WHERE subject_id = ${intentId} AND kind IN ${sql.in(leaveKinds)}
              ORDER BY sequence DESC LIMIT 1`;
          if (last[0]?.kind !== TRIAGE_HOLD_KIND) return undefined;
          const attemptId = heldByOf(last[0].payload);
          if (attemptId === undefined) return undefined;
          const claimed = yield* sql<{ target_id: string }>`UPDATE intents
              SET status = 'claimed', claimed_by_attempt_id = ${attemptId}
              WHERE id = ${intentId} AND status = 'open'
                AND chain_run = (SELECT chain_run FROM attempts
                                  WHERE id = ${attemptId})
              RETURNING target_id`;
          return claimed[0] === undefined
            ? undefined
            : { attemptId, targetId: claimed[0].target_id };
        }),
      );
    },
  );

  /** The intents of a target a triage hold left open, for the startup pass. */
  const triageHeldIntents = Effect.fn("ObservationStore.triageHeldIntents")(
    function* (targetId: string, leaveKinds: readonly string[]) {
      const rows = yield* query(
        sql<{
          id: string;
          last_kind: string | null;
        }>`SELECT id, last_kind FROM (
            SELECT intents.id AS id,
              (SELECT events.kind FROM events
                WHERE events.subject_id = intents.id
                  AND events.kind IN ${sql.in(leaveKinds)}
                ORDER BY events.sequence DESC LIMIT 1) AS last_kind
            FROM intents
            WHERE intents.target_id = ${targetId} AND intents.status = 'open')
          WHERE last_kind = ${TRIAGE_HOLD_KIND}`,
      );
      return rows.map((row) => row.id);
    },
  );

  /**
   * The claims of a goal nobody has checked and no check runs on, with whether bit's one more
   * try in YOLO mode was made (round yolo1): those are marked, the others tried.
   */
  const pendingTriagesOfGoal = Effect.fn(
    "ObservationStore.pendingTriagesOfGoal",
  )(function* (goalId: string) {
    const rows = yield* query(
      sql<{ id: string; tried: number; verdict_reason: string | null }>`
          SELECT observation_triage.id AS id,
              observation_triage.verdict_reason AS verdict_reason,
              EXISTS (SELECT 1 FROM triage_runs
                WHERE triage_runs.triage_id = observation_triage.id
                  AND triage_runs.trigger = 'yolo') AS tried
            FROM observation_triage
            INNER JOIN intents ON intents.id = observation_triage.intent_id
            WHERE intents.goal_id = ${goalId}
              AND observation_triage.status = 'pending'
              AND observation_triage.unchecked_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM triage_runs
                WHERE triage_runs.triage_id = observation_triage.id
                  AND triage_runs.ended_at IS NULL)
            ORDER BY observation_triage.created_at, observation_triage.id`,
    );
    return rows.map((row) => ({
      triageId: row.id,
      tried: Number(row.tried) === 1,
      reason: row.verdict_reason,
    }));
  });

  return {
    pendingTriagesOfGoal,
    triage,
    triagesForAttempt,
    triagesForGoal,
    triagesForIntent,
    observationTriages,
    uncheckedPositives,
    triageClaim,
    triageRuns,
    triageRunCount,
    triageRunCountsByClaim,
    triageRun,
    startTriageRun,
    bindTriageRunSession,
    recordTriageVerdict,
    finishTriageRun,
    resolvePendingTriage,
    recordRetriageRequested,
    interruptedTriages,
    autoRetriageable,
    runningTriagesOf,
    lateDismissalsOf,
    reclaimTriageHeld,
    triageHeldIntents,
  };
});

export type TriageOperations = Effect.Success<
  ReturnType<typeof makeTriageOperations>
>;

/** A claim's input, decoded: what a triager is told of it. */
export type TriageClaimInput = RecordObservationInput;
