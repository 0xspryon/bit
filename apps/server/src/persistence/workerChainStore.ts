/**
 * The worker chain's records (goal-loop slice 5a): what one intent's workers did one after
 * another, kept so the chain survives a restart.
 *
 * ## What is stored, and where
 *
 * - **The chain's position is the intent's.** `chain_run` counts how often its chain was
 *   started ("Run this intent"), `chain_next` is the next worker of the running chain
 *   (0-based), and the claim (`claimed_by_attempt_id`) names the attempt that holds it. A
 *   chain attempt keeps the claim after it settles (`store.ts`, `releaseClaim`), so between
 *   two workers the intent is never free; the next worker takes the claim over
 *   (`claimIntent`'s `handover`).
 * - **Each attempt's place and handoff are the attempt's**: `chain_run`, `chain_index`,
 *   `worker`, then `handoff_state` / `handoff_summary` / `handoff_reason`, the operator's stop
 *   (`stopped_at`, `stop_reason`), a technical `failure` and `resumed_from`.
 * - **The intent's history is the event log**: every chain step appends an `intent.*` event
 *   with the intent as its subject, which is what the Intents tab's History reads.
 * - **Steers the main agent delivered into an attempt** are `attempt_steers` rows, written
 *   only once the harness accepted the message (deliver, then record), one per attempt and
 *   round.
 *
 * Every write here is one transaction with its event. None does harness work: the chain's
 * driver (`run/workerChain.ts`) asks the harness first and records what it got.
 */
import type { IntentOutcomeStatus, IntentWorker } from "@bit/contracts";
import { Clock, Effect, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { INTENT_WORKER_PARKED_SQL } from "./parked";
import { REFUSED_ATTEMPT_SQL, SETTLED_BY_FALLBACK_SQL } from "./refused";
import { UNCHECKED_ATTEMPT_SQL, UNCHECKED_OBSERVATION_SQL } from "./unchecked";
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

/** A chain write the store would not make. */
export class ChainStepRefused extends Schema.TaggedError<ChainStepRefused>()(
  "ChainStepRefused",
  {
    reason: Schema.Literals([
      "unknown_intent",
      "not_allowed",
      "not_held",
      "unknown_attempt",
      "already_steered",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/** One steer the main agent delivered into an attempt, as stored. */
export interface StoredAttemptSteer {
  readonly messageId: string;
  readonly attemptId: string;
  readonly roundId: string;
  readonly goalId: string;
  readonly message: string;
  readonly deliveredAt: number;
}

/** One line of an intent's history, as the event log holds it. */
export interface StoredIntentEvent {
  readonly kind: string;
  readonly payload: unknown;
  readonly recordedAt: number;
  readonly callerScope: string | null;
}

/** The handoff an attempt left, as the chain records it. */
export interface HandoffRecord {
  readonly state: "pending" | "stored" | "missing" | "not_asked";
  readonly summary: string | null;
  readonly reason: string | null;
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
            reason: "a worker chain record could not be read or written",
            cause: error,
          });

const SteerRow = Schema.Struct({
  message_id: Schema.String,
  attempt_id: Schema.String,
  round_id: Schema.String,
  goal_id: Schema.String,
  message: Schema.String,
  delivered_at: Schema.Finite,
});

const toSteer = (row: typeof SteerRow.Type): StoredAttemptSteer => ({
  messageId: row.message_id,
  attemptId: row.attempt_id,
  roundId: row.round_id,
  goalId: row.goal_id,
  message: row.message,
  deliveredAt: row.delivered_at,
});

const EventRow = Schema.Struct({
  kind: Schema.String,
  payload: Schema.String,
  recorded_at: Schema.Finite,
  caller_scope: Schema.NullOr(Schema.String),
});

/** The chain operations, on the target's one connection. */
/** Who an `attempt.settled` payload says settled the attempt; none when it does not say. */
const settledByOf = (
  payload: string,
): "supervisor" | "recovery" | undefined => {
  try {
    const by: unknown = (JSON.parse(payload) as { settledBy?: unknown })
      .settledBy;
    return by === "supervisor" || by === "recovery" ? by : undefined;
  } catch {
    return undefined;
  }
};

export const makeWorkerChainOperations = Effect.fnUntraced(function* (deps: {
  readonly appendEvent: AppendEvent;
}) {
  const sql = yield* SqlClient.SqlClient;
  /** "This intent's worker is parked now" (`parked.ts`), over a row of `intents`. */
  const PARKED = sql.literal(INTENT_WORKER_PARKED_SQL);

  const query = <A>(
    effect: Effect.Effect<A, unknown>,
  ): Effect.Effect<A, DatabaseError> =>
    effect.pipe(Effect.mapError(dbFailure("query")));
  const transaction = <A, E>(
    effect: Effect.Effect<A, E>,
  ): Effect.Effect<A, Exclude<E, { _tag: "SqlError" }> | DatabaseError> =>
    sql
      .withTransaction(effect)
      .pipe(
        Effect.mapError((error) =>
          (error as { _tag?: string })._tag === "SqlError"
            ? asDatabaseError("transaction")(error as never)
            : (error as Exclude<E, { _tag: "SqlError" }>),
        ),
      );
  const inTx = <A>(
    effect: Effect.Effect<A, unknown>,
  ): Effect.Effect<A, DatabaseError> =>
    effect.pipe(Effect.mapError(dbFailure("transaction")));

  const event = (input: {
    readonly kind: string;
    readonly targetId: string;
    readonly intentId: string;
    readonly callerScope?: string | null;
    readonly operation: string;
    readonly payload: Record<string, unknown>;
    readonly at: number;
  }) =>
    inTx(
      deps.appendEvent({
        kind: input.kind,
        targetId: input.targetId,
        callerScope: input.callerScope ?? null,
        intentId: null,
        attemptId: null,
        operation: input.operation,
        operationId: null,
        subjectId: input.intentId,
        payload: { intentId: input.intentId, ...input.payload },
        recordedAt: input.at,
      }),
    );

  const intentRow = (intentId: string) =>
    inTx(
      sql<{
        id: string;
        target_id: string;
        goal_id: string;
        status: string;
        claimed_by_attempt_id: string | null;
        suggested_workers: string | null;
        chain_run: number;
      }>`SELECT id, target_id, goal_id, status, claimed_by_attempt_id,
            suggested_workers, chain_run
          FROM intents WHERE id = ${intentId}`,
    ).pipe(Effect.map((rows) => rows[0]));

  /**
   * Suggest a worker… (H4f): appends a worker to the end of a proposed, open or claimed
   * intent's chain, with an `intent.worker_suggested` event.
   */
  const suggestWorker = Effect.fn("ObservationStore.suggestWorker")(function* (
    host: { readonly callerScope: string; readonly targetId: string },
    intentId: string,
    worker: IntentWorker,
  ) {
    const at = yield* Clock.currentTimeMillis;
    return yield* transaction(
      Effect.gen(function* () {
        const row = yield* intentRow(intentId);
        if (row === undefined || row.target_id !== host.targetId) {
          return yield* new ChainStepRefused({
            reason: "unknown_intent",
            detail: `no intent ${intentId} exists in target ${host.targetId}`,
          });
        }
        if (!["proposed", "open", "claimed"].includes(row.status)) {
          return yield* new ChainStepRefused({
            reason: "not_allowed",
            detail: `intent ${intentId} is ${row.status}; a worker can be suggested only for an intent still to be tested (proposed, open or claimed). Reopen it first.`,
          });
        }
        const before: unknown[] =
          row.suggested_workers === null
            ? []
            : (JSON.parse(row.suggested_workers) as unknown[]);
        const added = { ...worker, from: "operator" as const, suggestedAt: at };
        yield* inTx(sql`UPDATE intents
          SET suggested_workers = ${JSON.stringify([...before, added])}
          WHERE id = ${intentId}`);
        yield* event({
          kind: "intent.worker_suggested",
          targetId: host.targetId,
          intentId,
          callerScope: host.callerScope,
          operation: "suggest_worker",
          payload: { worker: added },
          at,
        });
      }),
    );
  });

  /** Records what became of an attempt's handoff summary. */
  const recordHandoff = Effect.fn("ObservationStore.recordHandoff")(function* (
    attemptId: string,
    handoff: HandoffRecord,
  ) {
    yield* query(sql`UPDATE attempts
      SET handoff_state = ${handoff.state}, handoff_summary = ${handoff.summary},
          handoff_reason = ${handoff.reason}
      WHERE id = ${attemptId}`);
  });

  /**
   * Marks a running attempt as stopped by the operator, with the optional reason (Stop
   * worker…, H4g). Written **before** the fiber is interrupted, so the settlement that
   * follows, and the chain after it, read it as the operator's stop. **The first stop
   * wins** (slice 6a fix 3): a second one racing it — the operator's own Stop worker and a
   * goal agent's approved stop request — does not rewrite whose stop it was.
   */
  const recordAttemptStop = Effect.fn("ObservationStore.recordAttemptStop")(
    function* (attemptId: string, reason: string | null) {
      const at = yield* Clock.currentTimeMillis;
      yield* query(sql`UPDATE attempts
        SET stopped_at = ${at}, stop_reason = ${reason}, stopped_by = 'operator'
        WHERE id = ${attemptId} AND status = 'running' AND stopped_at IS NULL`);
    },
  );

  /**
   * Parks a settled attempt on its intent (findings loop F6c): its turn ended while a
   * report of the intent is in flight, or settled with its verdict undelivered. The intent
   * stays claimed by it — as a chain attempt holds it between workers — and
   * `intent.chain.parked` says so in the intent's history. Only an attempt that has
   * settled and still holds the claim is parked, and only once: answers whether this call
   * parked it.
   */
  const parkAttempt = Effect.fn("ObservationStore.parkAttempt")(
    function* (input: {
      readonly intentId: string;
      readonly attemptId: string;
      readonly reportId: string;
      /** The report's review failed: it is with the operator, not the reviewer. */
      readonly withOperator: boolean;
      /** A verdict is already in: the wake is due at once. */
      readonly decided: boolean;
    }) {
      const at = yield* Clock.currentTimeMillis;
      return yield* transaction(
        Effect.gen(function* () {
          const row = yield* intentRow(input.intentId);
          if (row === undefined) return false;
          const parked = yield* inTx(sql<{
            chain_index: number | null;
            status: string;
          }>`UPDATE attempts SET parked_at = ${at}
            WHERE id = ${input.attemptId} AND parked_at IS NULL
              AND status <> 'running'
              AND EXISTS (SELECT 1 FROM intents
                WHERE intents.id = ${input.intentId} AND intents.status = 'claimed'
                  AND intents.claimed_by_attempt_id = ${input.attemptId})
            RETURNING chain_index, status`);
          if (parked[0] === undefined) return false;
          yield* event({
            kind: "intent.chain.parked",
            targetId: row.target_id,
            intentId: input.intentId,
            operation: "worker_chain",
            payload: {
              attemptId: input.attemptId,
              index: parked[0].chain_index,
              // How its run settled (F6c fix 1, n1): a turn that ended to wait, or a
              // session that died — the history says which.
              status: parked[0].status,
              reportId: input.reportId,
              withOperator: input.withOperator,
              decided: input.decided,
            },
            at,
          });
          return true;
        }),
      );
    },
  );

  /**
   * The operator's Stop worker… on a **parked** attempt (F6c): nothing of it runs, so there
   * is no fiber to interrupt — the stop is recorded on its row, as a running attempt's is,
   * and its chain's step then releases the claim by the stop's own rules. Only for an
   * attempt that is parked and still holds its intent's claim; the first stop wins.
   * Answers whether this call recorded it.
   */
  const recordParkedStop = Effect.fn("ObservationStore.recordParkedStop")(
    function* (attemptId: string, reason: string | null) {
      const at = yield* Clock.currentTimeMillis;
      const stopped = yield* query(sql<{ id: string }>`UPDATE attempts
        SET stopped_at = ${at}, stop_reason = ${reason}, stopped_by = 'operator'
        WHERE id = ${attemptId} AND stopped_at IS NULL
          AND EXISTS (SELECT 1 FROM intents
            WHERE intents.claimed_by_attempt_id = ${attemptId} AND ${PARKED})
        RETURNING id`);
      return stopped.length > 0;
    },
  );

  /**
   * The attempts parked under a goal (F6c), with their intents: every attempt that still
   * holds its intent's claim with `parked_at` set. What a goal's end releases.
   */
  const parkedOfGoal = Effect.fn("ObservationStore.parkedOfGoal")(function* (
    goalId: string,
  ) {
    return yield* query(
      sql<{
        intent_id: string;
        attempt_id: string;
      }>`SELECT intents.id AS intent_id, intents.claimed_by_attempt_id AS attempt_id
        FROM intents
        WHERE intents.goal_id = ${goalId} AND ${PARKED}
        ORDER BY intents.id`,
    );
  });

  /**
   * Who settled an attempt (F6c fix 1, n1), from its `attempt.settled` event: the
   * `supervisor` that watched its run end, or the `recovery` sweep that found its row
   * after the server had died under it. `undefined` when it has not settled, or was
   * settled before the event said.
   */
  const attemptSettledBy = Effect.fn("ObservationStore.attemptSettledBy")(
    function* (attemptId: string) {
      const rows = yield* query(
        sql<{ payload: string }>`SELECT payload FROM events
          WHERE subject_id = ${attemptId} AND kind = 'attempt.settled'
          ORDER BY sequence DESC LIMIT 1`,
      );
      return rows[0] === undefined ? undefined : settledByOf(rows[0].payload);
    },
  );

  /** Records why an attempt failed for a technical reason. */
  const recordAttemptFailure = Effect.fn(
    "ObservationStore.recordAttemptFailure",
  )(function* (attemptId: string, failure: string) {
    yield* query(sql`UPDATE attempts SET failure = ${failure}
      WHERE id = ${attemptId} AND failure IS NULL`);
  });

  /**
   * A chain's next worker could not start (fix 3, F2): the claim goes straight back to the
   * attempt that held it, so the intent is never open between two workers of a running
   * chain. Only a claim the refused start still holds moves.
   */
  const handBackClaim = Effect.fn("ObservationStore.handBackClaim")(function* (
    intentId: string,
    from: string,
    to: string,
  ) {
    yield* query(sql`UPDATE intents SET claimed_by_attempt_id = ${to}
      WHERE id = ${intentId} AND status = 'claimed'
        AND claimed_by_attempt_id = ${from}`);
  });

  /**
   * An operator's start that was refused after it claimed (fix 3, F2): the intent goes back
   * to open exactly as it was — a "Run this intent" gives back the chain run it took, so a
   * refused Run changes nothing about the chain. Only a claim the refused start still holds
   * is undone.
   *
   * `stopped` is a start the operator stopped (goal port D1, W1 review L1): the intent goes
   * back to open with an `intent.chain.paused` event in the same transaction, so Plan
   * automatically leaves it for the operator rather than starting it again the moment its
   * place under the target's cap comes free.
   */
  const undoClaim = Effect.fn("ObservationStore.undoClaim")(function* (
    intentId: string,
    attemptId: string,
    newRun: boolean,
    stopped?: { readonly stopReason: string | null },
  ) {
    const at = yield* Clock.currentTimeMillis;
    const statement = newRun
      ? sql<{
          id: string;
          target_id: string;
        }>`UPDATE intents SET status = 'open',
              claimed_by_attempt_id = NULL,
              chain_next = NULL, chain_run = MAX(chain_run - 1, 0)
            WHERE id = ${intentId} AND status = 'claimed'
              AND claimed_by_attempt_id = ${attemptId}
            RETURNING id, target_id`
      : sql<{
          id: string;
          target_id: string;
        }>`UPDATE intents SET status = 'open',
              claimed_by_attempt_id = NULL, chain_next = NULL
            WHERE id = ${intentId} AND status = 'claimed'
              AND claimed_by_attempt_id = ${attemptId}
            RETURNING id, target_id`;
    if (stopped === undefined) {
      yield* query(statement);
      return;
    }
    yield* transaction(
      Effect.gen(function* () {
        const undone = yield* inTx(statement);
        const row = undone[0];
        if (row === undefined) return;
        yield* event({
          kind: "intent.chain.paused",
          targetId: row.target_id,
          intentId,
          operation: "worker_chain",
          payload: {
            attemptId,
            why: "stopped by the operator while its worker started",
            status: "interrupted",
            startStopped: true,
            ...(stopped.stopReason === null
              ? {}
              : { stopReason: stopped.stopReason }),
          },
          at,
        });
      }),
    );
  });

  /**
   * Marks an attempt as one that never ran (fix 2, M-1): its start failed after its row was
   * written. The caller settles it `failed` first; this says why, on the row and as its
   * failure.
   */
  const recordStartRefusal = Effect.fn("ObservationStore.recordStartRefusal")(
    function* (attemptId: string, detail: string) {
      yield* query(sql`UPDATE attempts SET start_refusal = ${detail},
          failure = COALESCE(failure, ${`could not start: ${detail}`})
        WHERE id = ${attemptId}`);
    },
  );

  /**
   * Ends a chain: the intent leaves `claimed` held by `heldBy`, into `status` — an outcome
   * (`completed_*`, with `completed_at`) or `open` (a stop, an uncertain attempt, a chain that
   * recorded nothing) — with one event saying why. Refused `not_held` when the claim moved on.
   */
  const endChain = Effect.fn("ObservationStore.endChain")(function* (input: {
    readonly intentId: string;
    /** The attempt holding the claim, or `null` for an intent its chain left open. */
    readonly heldBy: string | null;
    readonly status: IntentOutcomeStatus | "open";
    /** The history event, or `undefined` for a release the caller words itself. */
    readonly kind: string | undefined;
    readonly payload: Record<string, unknown>;
  }) {
    const at = yield* Clock.currentTimeMillis;
    return yield* transaction(
      Effect.gen(function* () {
        const row = yield* intentRow(input.intentId);
        if (row === undefined) {
          return yield* new ChainStepRefused({
            reason: "unknown_intent",
            detail: `no intent ${input.intentId}`,
          });
        }
        const ended = yield* inTx(sql<{ id: string }>`UPDATE intents
          SET status = ${input.status},
              claimed_by_attempt_id = NULL, chain_next = NULL,
              completed_at = ${input.status === "open" ? null : at}
          WHERE id = ${input.intentId}
            AND ((status = 'claimed' AND claimed_by_attempt_id = ${input.heldBy})
                 OR (${input.heldBy} IS NULL AND status = 'open'))
          RETURNING id`);
        if (ended.length === 0) {
          return yield* new ChainStepRefused({
            reason: "not_held",
            detail: `intent ${input.intentId} is no longer held by ${input.heldBy === null ? "nothing" : `attempt ${input.heldBy}`}`,
          });
        }
        if (input.kind !== undefined)
          yield* event({
            kind: input.kind,
            targetId: row.target_id,
            intentId: input.intentId,
            operation: "worker_chain",
            payload: { attemptId: input.heldBy, ...input.payload },
            at,
          });
        // A finding intent's finding is not stored here (findings loop F6b-1): it is stored
        // when its report is accepted (`reportStore.ts`), which is what completes it.
        return { targetId: row.target_id, goalId: row.goal_id };
      }),
    );
  });

  /** Appends one chain event to an intent's history (a worker skipped, a handoff). */
  const recordChainEvent = Effect.fn("ObservationStore.recordChainEvent")(
    function* (input: {
      readonly intentId: string;
      readonly kind: string;
      readonly payload: Record<string, unknown>;
    }) {
      const at = yield* Clock.currentTimeMillis;
      yield* transaction(
        Effect.gen(function* () {
          const row = yield* intentRow(input.intentId);
          if (row === undefined) return;
          yield* event({
            kind: input.kind,
            targetId: row.target_id,
            intentId: input.intentId,
            operation: "worker_chain",
            payload: input.payload,
            at,
          });
        }),
      );
    },
  );

  /**
   * Intents whose chain is waiting for its next step: claimed by a chain attempt that has
   * settled. What the startup sweep and the in-process chain both pick up.
   */
  const chainsWaiting = Effect.fn("ObservationStore.chainsWaiting")(
    function* () {
      return yield* query(
        sql<{
          intent_id: string;
          attempt_id: string;
        }>`SELECT intents.id AS intent_id, attempts.id AS attempt_id
          FROM intents
          JOIN attempts ON attempts.id = intents.claimed_by_attempt_id
          WHERE intents.status = 'claimed'
            AND attempts.status <> 'running'
            AND attempts.chain_run IS NOT NULL
          ORDER BY intents.id`,
      );
    },
  );

  const UNCHECKED_OBSERVATION = sql.literal(
    UNCHECKED_OBSERVATION_SQL("observations.id"),
  );
  /** Over what an attempt came to: its model refused (round workerfb1). */
  const REFUSED = sql.literal(REFUSED_ATTEMPT_SQL("came_to.attempt_id"));
  /** Over what an attempt came to: a later fallback worker's own No settles it. */
  const SETTLED = sql.literal(SETTLED_BY_FALLBACK_SQL("came_to.attempt_id"));

  /**
   * What a chain run's attempts came to: what the intent's outcome is derived from when its
   * chain ends. An attempt its worker ended with a verdict (bug-forge C3, `end_attempt`)
   * counts as that verdict alone; any other, as the observations it recorded.
   *
   * A Positive verdict whose positives triage took away counts as nothing (findings loop
   * F4): the attempt has a dismissed claim and no positive observation left standing, so
   * its verdict rests on nothing. Seen live: an operator's Dismiss of a held positive
   * completed its intent Positive on the worker's own word. So does one whose **result**
   * was dismissed (findings loop F5) — a fact check "confirmed" that the triager or the
   * operator took away — whatever observations of the attempt still stand.
   *
   * **A fact check and a verification are settled by a result and nothing else** (F5
   * review 1, F1). Seen live: a worker's `confirmed` was cut off by a Stop before its end
   * was written, the operator dismissed the pending result, and the intent completed
   * *confirmed* on the positive observation the attempt had recorded on the way. For those
   * two kinds (`POSITIVE_RESULT` in the contract):
   *
   * - an attempt with **no verdict** counts as nothing — its observations are knowledge,
   *   never the answer to "is the statement true";
   * - a Positive verdict counts only beside the kind's own positive result
   *   (`confirmed`, `reproduced`).
   *
   * **A finding intent is settled by its result too, and confirmed only by an accepted
   * report** (findings loop F6b-1): a Positive end needs one, and carries `confirmed`; an
   * attempt whose report was accepted counts Positive whether or not its worker ended it
   * — a worker gone while its report was reviewed still confirms the intent.
   *
   * **What bit gave up checking counts as inconclusive** (round yolo1, `unchecked.ts`): a
   * positive observation, a Positive verdict that rests on nothing else, a report.
   *
   * **What a refused worker did not find counts for nothing** (round workerfb1,
   * `refused.ts`): whatever above comes to anything but a positive is left out for an
   * attempt whose model refused.
   *
   * **The fallback worker's No settles the intent** (operator, 2026-12-31): it tested the
   * whole question after the others could not, so an earlier worker's Inconclusive no longer
   * outweighs it (`refused.ts`, {@link SETTLED_BY_FALLBACK_SQL}).
   *
   * An exploration intent is as it was: its observations are its answer.
   * `positiveVerdictVoided` and `unendedOutcomes` are this rule in TypeScript, for the
   * chain's step, the page and `list_attempts`.
   */
  const chainRunOutcomes = Effect.fn("ObservationStore.chainRunOutcomes")(
    function* (intentId: string, run: number) {
      const rows = yield* query(
        sql<{ outcome: string }>`SELECT outcome FROM (SELECT
              attempts.id AS attempt_id,
              CASE WHEN ${UNCHECKED_OBSERVATION} THEN 'inconclusive'
                ELSE observations.outcome END AS outcome
          FROM counted_observations AS observations
          JOIN attempts ON attempts.id = observations.attempt_id
          JOIN intents ON intents.id = observations.intent_id
          WHERE observations.intent_id = ${intentId}
            AND attempts.chain_run = ${run}
            AND attempts.end_verdict IS NULL
            AND intents.kind NOT IN ('fact_check', 'verification', 'finding')
          UNION ALL
          SELECT attempts.id, 'positive' FROM report_submissions
          JOIN attempts ON attempts.id = report_submissions.attempt_id
          WHERE report_submissions.intent_id = ${intentId}
            AND attempts.chain_run = ${run}
            AND report_submissions.state = 'accepted'
          UNION ALL
          SELECT attempts.id, 'inconclusive' FROM report_submissions
          JOIN attempts ON attempts.id = report_submissions.attempt_id
          WHERE report_submissions.intent_id = ${intentId}
            AND attempts.chain_run = ${run}
            AND report_submissions.state = 'review_failed'
            AND report_submissions.unchecked_at IS NOT NULL
          UNION ALL
          SELECT attempts.id, CASE WHEN attempts.end_verdict = 'positive'
                AND ${sql.literal(UNCHECKED_ATTEMPT_SQL("attempts.id"))}
              THEN 'inconclusive' ELSE attempts.end_verdict END
          FROM attempts
          JOIN intents ON intents.id = attempts.intent_id
          WHERE attempts.intent_id = ${intentId} AND attempts.chain_run = ${run}
            AND attempts.end_verdict IS NOT NULL
            AND NOT (
              attempts.end_verdict = 'positive'
              AND (
                (intents.kind = 'fact_check'
                  AND attempts.end_result IS NOT 'confirmed')
                OR (intents.kind = 'verification'
                  AND attempts.end_result IS NOT 'reproduced')
                OR (intents.kind = 'finding'
                  AND attempts.end_result IS NOT 'confirmed')
                OR (
                  EXISTS (SELECT 1 FROM observation_triage
                           WHERE observation_triage.attempt_id = attempts.id
                             AND observation_triage.status = 'dismissed')
                  AND (
                    NOT EXISTS (SELECT 1 FROM counted_observations
                                 WHERE counted_observations.attempt_id = attempts.id
                                   AND counted_observations.outcome = 'positive')
                    OR EXISTS (SELECT 1 FROM observation_triage
                                WHERE observation_triage.attempt_id = attempts.id
                                  AND observation_triage.subject = 'result'
                                  AND observation_triage.status = 'dismissed'
                                  AND observation_triage.observation_id IS NOT NULL)
                  )
                )
              )
            )) AS came_to
          WHERE outcome = 'positive'
            OR NOT (${REFUSED} OR (outcome = 'inconclusive' AND ${SETTLED}))`,
      );
      return rows.map((row) => row.outcome);
    },
  );

  /** The outcomes one attempt recorded, less what its model's refusal takes the weight from. */
  const attemptOutcomes = Effect.fn("ObservationStore.attemptOutcomes")(
    function* (attemptId: string) {
      const rows = yield* query(
        sql<{
          outcome: string;
        }>`SELECT outcome FROM (SELECT observations.attempt_id AS attempt_id,
              CASE WHEN ${UNCHECKED_OBSERVATION} THEN 'inconclusive'
              ELSE observations.outcome END AS outcome
          FROM counted_observations AS observations
          WHERE observations.attempt_id = ${attemptId}) AS came_to
          WHERE outcome = 'positive' OR NOT ${REFUSED}`,
      );
      return rows.map((row) => row.outcome);
    },
  );

  /* ── Attempt steers ──────────────────────────────────────────────────── */

  const selectSteersForGoal = SqlSchema.findAll({
    Request: Schema.String,
    Result: SteerRow,
    execute: (goalId) =>
      sql`SELECT message_id, attempt_id, round_id, goal_id, message, delivered_at
        FROM attempt_steers WHERE goal_id = ${goalId}
        ORDER BY delivered_at, message_id`,
  });

  const selectSteersForIntent = SqlSchema.findAll({
    Request: Schema.String,
    Result: SteerRow,
    execute: (intentId) =>
      sql`SELECT attempt_steers.message_id AS message_id,
            attempt_steers.attempt_id AS attempt_id,
            attempt_steers.round_id AS round_id, attempt_steers.goal_id AS goal_id,
            attempt_steers.message AS message,
            attempt_steers.delivered_at AS delivered_at
          FROM attempt_steers
          JOIN attempts ON attempts.id = attempt_steers.attempt_id
          WHERE attempts.intent_id = ${intentId}
          ORDER BY attempt_steers.delivered_at, attempt_steers.message_id`,
  });

  /** The steers delivered into a goal's attempts, oldest first. */
  const attemptSteersForGoal = (goalId: string) =>
    query(selectSteersForGoal(goalId)).pipe(
      Effect.map((rows) => rows.map(toSteer)),
    );

  /** The steers delivered into one intent's attempts, oldest first. */
  const attemptSteersForIntent = (intentId: string) =>
    query(selectSteersForIntent(intentId)).pipe(
      Effect.map((rows) => rows.map(toSteer)),
    );

  /** The steer one round already delivered into one attempt, if any. */
  const attemptSteerInRound = (attemptId: string, roundId: string) =>
    query(
      sql<
        typeof SteerRow.Encoded
      >`SELECT message_id, attempt_id, round_id, goal_id,
          message, delivered_at
        FROM attempt_steers WHERE attempt_id = ${attemptId} AND round_id = ${roundId}`,
    ).pipe(
      Effect.map((rows) =>
        rows[0] === undefined
          ? undefined
          : toSteer({
              ...rows[0],
              delivered_at: Number(rows[0].delivered_at),
            }),
      ),
    );

  /**
   * The steer recorded under one message id, if any (fix 1 nit): `steer_attempt` derives the
   * id from the caller and its `operation_id`, so a retry finds the steer it already
   * delivered and answers it again rather than being refused `already_steered`.
   */
  const attemptSteerByMessageId = (messageId: string) =>
    query(
      sql<
        typeof SteerRow.Encoded
      >`SELECT message_id, attempt_id, round_id, goal_id,
          message, delivered_at
        FROM attempt_steers WHERE message_id = ${messageId}`,
    ).pipe(
      Effect.map((rows) =>
        rows[0] === undefined
          ? undefined
          : toSteer({
              ...rows[0],
              delivered_at: Number(rows[0].delivered_at),
            }),
      ),
    );

  /**
   * Records a steer the harness **accepted** (deliver, then record), with a
   * `plan.attempt.steered` event in the round's goal stream. Refused `already_steered` when
   * the round has already steered that attempt; the caller checks that before delivering,
   * under its per-attempt lock, so this is the backstop.
   */
  const recordAttemptSteer = Effect.fn("ObservationStore.recordAttemptSteer")(
    function* (input: {
      readonly messageId: string;
      readonly attemptId: string;
      readonly intentId: string;
      readonly roundId: string;
      readonly goalId: string;
      readonly targetId: string;
      readonly callerScope: string;
      readonly operationId: string;
      readonly message: string;
    }) {
      const at = yield* Clock.currentTimeMillis;
      return yield* transaction(
        Effect.gen(function* () {
          const before = yield* attemptSteerInRound(
            input.attemptId,
            input.roundId,
          );
          if (before !== undefined) {
            return yield* new ChainStepRefused({
              reason: "already_steered",
              detail: `round ${input.roundId} already steered attempt ${input.attemptId}`,
            });
          }
          yield* inTx(sql`INSERT INTO attempt_steers (message_id, attempt_id, round_id,
              goal_id, target_id, caller_scope, operation_id, message, delivered_at)
            VALUES (${input.messageId}, ${input.attemptId}, ${input.roundId},
              ${input.goalId}, ${input.targetId}, ${input.callerScope},
              ${input.operationId}, ${input.message}, ${at})`);
          yield* inTx(
            deps.appendEvent({
              kind: "plan.attempt.steered",
              targetId: input.targetId,
              callerScope: input.callerScope,
              intentId: null,
              attemptId: null,
              operation: "steer_attempt",
              operationId: input.operationId,
              subjectId: input.roundId,
              payload: {
                roundId: input.roundId,
                goalId: input.goalId,
                intentId: input.intentId,
                attemptId: input.attemptId,
                messageId: input.messageId,
                message: input.message,
              },
              recordedAt: at,
            }),
          );
          return at;
        }),
      );
    },
  );

  /** The conditions of the drafts an intent was promoted from, for the handoff brief. */
  const draftConditionsForIntent = Effect.fn(
    "ObservationStore.draftConditionsForIntent",
  )(function* (intentId: string) {
    return yield* query(
      sql<{ conditions: string }>`SELECT conditions FROM round_drafts
        WHERE intent_id = ${intentId} ORDER BY created_at`,
    );
  });

  /** An intent's history: its `intent.*` events, oldest first. */
  const intentEvents = Effect.fn("ObservationStore.intentEvents")(function* (
    intentId: string,
  ) {
    const rows = yield* query(
      SqlSchema.findAll({
        Request: Schema.String,
        Result: EventRow,
        execute: (id) =>
          sql`SELECT kind, payload, recorded_at, caller_scope FROM events
            WHERE subject_id = ${id} AND kind LIKE 'intent.%'
            ORDER BY sequence`,
      })(intentId),
    );
    return rows.map((row): StoredIntentEvent => ({
      kind: row.kind,
      payload: (() => {
        try {
          return JSON.parse(row.payload) as unknown;
        } catch {
          return null;
        }
      })(),
      recordedAt: row.recorded_at,
      callerScope: row.caller_scope,
    }));
  });

  return {
    suggestWorker,
    recordHandoff,
    recordAttemptStop,
    parkAttempt,
    recordParkedStop,
    parkedOfGoal,
    attemptSettledBy,
    recordAttemptFailure,
    recordStartRefusal,
    handBackClaim,
    undoClaim,
    endChain,
    recordChainEvent,
    chainsWaiting,
    chainRunOutcomes,
    attemptOutcomes,
    attemptSteersForGoal,
    attemptSteersForIntent,
    attemptSteerInRound,
    attemptSteerByMessageId,
    recordAttemptSteer,
    intentEvents,
    draftConditionsForIntent,
  };
});

export type WorkerChainOperations = Effect.Success<
  ReturnType<typeof makeWorkerChainOperations>
>;
