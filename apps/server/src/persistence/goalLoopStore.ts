/**
 * The goal loop's records (goal-loop slice 6c): what is in flight under a goal, which open
 * intents the loop may start, a planner's stop of a stray worker, and what changed since a
 * goal's previous round. Merged into the target's `ObservationStore` the way
 * `workerChainStore.ts` is.
 *
 * ## In flight
 *
 * Work is **in flight** under a goal while an attempt of it runs — from its start until its
 * chain lets the intent go, so a handoff summary counts (the intent stays `claimed` through
 * it) — or while an open intent is **waiting to run**: one the loop would start. A settled
 * round that found nothing new while work was in flight neither counts toward "End as not
 * met after" nor resets the streak (decision 2), and a heartbeat round opens on supervision
 * rather than on the stall (decision 5).
 *
 * ## Waiting to run
 *
 * An `open` intent waits to run unless its chain **left it open**: a chain that paused (a
 * stop, an uncertain attempt, a refused worker), ran no worker, or recorded nothing. Such an
 * intent waits for the operator's Resume in another worker… (or Run this intent), and the
 * loop never starts it — starting it again would repeat the chain that just ended. An intent
 * the operator approved or reopened since is waiting to run again. Read from the intent's
 * own history: the last of its `intent.*` events that opened it or left it open decides.
 *
 * ## The run order (round intentorder)
 *
 * `dispatchableIntents` answers in the order a goal's waiting intents start: what its pause
 * held, then the intents its planner's saved list names, in list order, then the rest oldest
 * first. It is the one place that order is worked out: dispatch, the briefing, the planner's
 * and the goal agent's `list_intents` and the operator's screens all read it here.
 *
 * Every read here is one statement. A planner's stop is one transaction with its event, and
 * does no harness work: the supervisor delivers the stop message first and records only once
 * it has. The saved list itself is written beside `closeDraft` in `store.ts`
 * (`setIntentOrder`), with a round's authority and its receipt.
 */
import { Clock, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

import {
  CHAIN_REFUSED_KIND,
  DEFAULT_TARGET_CONCURRENT,
  InconclusiveReason,
  IntentKind,
  ModelOptionSelection,
  intentInconclusiveReason,
} from "@bit/contracts";

import type { ConstraintStop, StoredPause } from "./goalPauses";
import { inYoloSql } from "./inYolo";
import { INTENT_WORKER_PARKED_SQL } from "./parked";
import { REFUSED_ATTEMPT_SQL } from "./refused";
import { DatabaseError, asDatabaseError } from "./sql";
import { TRIAGE_HOLD_KIND } from "./triageStore";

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

/**
 * How a chain that ran through ends with no answer: its workers recorded nothing, or those
 * that did refused part of the work and what they recorded does not count (round workerfb1).
 */
export const ENDED_WITHOUT_ANSWER: readonly string[] = [
  "intent.chain.no_result",
  CHAIN_REFUSED_KIND,
];

/** The intent events that leave an intent open for the operator, not for the loop. */
export const CHAIN_LEFT_OPEN_KINDS = [
  "intent.chain.paused",
  "intent.chain.none_ran",
  "intent.chain.no_result",
  CHAIN_REFUSED_KIND,
] as const;

/**
 * A planner's Resume of an intent its workers left open (round yolo1, `decide_waiting`):
 * `{ resumeFrom, workerIndex }`, or neither where no worker of it ever ran. The loop resumes
 * it from there as it does one its goal's pause held, so it keeps to the caps and is there
 * after a restart.
 */
export const RESUME_QUEUED_KIND = "intent.resume_queued";

/**
 * The events that say what last put an open intent where it is: added, approved or reopened
 * (the loop may start it), left open for the operator by its chain, held by its goal's
 * pause (`intent.chain.wound_down`, slice 6d: the loop resumes it), or resumed by a planner.
 */
export const LEAVE_KINDS = [
  "intent.added",
  "intent.approved",
  "intent.reopened",
  ...CHAIN_LEFT_OPEN_KINDS,
  "intent.chain.wound_down",
  RESUME_QUEUED_KIND,
  // Held open by a positive nobody has checked yet (findings loop F4): neither the
  // operator's Resume nor the loop moves it; its triage does (`triageStore.ts`).
  TRIAGE_HOLD_KIND,
] as const;

/**
 * Who refused, as a JSON array, for an open intent whose workers' refusals left it without an
 * answer (round workerfb1); null for any other. Over a row of `intents`. Such an intent waits
 * for a decision and nobody works on it.
 */
export const LEFT_BY_REFUSAL_SQL = `(SELECT CASE
      WHEN intents.status = 'open' AND leave.kind = '${CHAIN_REFUSED_KIND}'
      THEN json_extract(leave.payload, '$.refused') END
    FROM events AS leave
    WHERE leave.subject_id = intents.id
      AND leave.kind IN (${LEAVE_KINDS.map((kind) => `'${kind}'`).join(", ")})
    ORDER BY leave.sequence DESC LIMIT 1)`;

/** Where an intent the pause held resumes from (slice 6d). */
export interface PauseHeld {
  /** The attempt whose handoff the resumed attempt is given. */
  readonly resumeFrom: string;
  /** The chain worker that runs next, 0-based. */
  readonly workerIndex: number;
  /** Whether that attempt was itself wound down, or finished before the pause held its chain. */
  readonly woundDown: boolean;
  /**
   * What the operator picked by hand on that attempt's Run (bug-forge B fix 1): the resumed
   * attempt runs on it again. Only for an attempt that was itself wound down — the same chain
   * worker resumes it — and only when the operator picked anything.
   */
  readonly pick?: OperatorPick | undefined;
}

/** An operator's own pick for one run (bug-forge B fix 1): only what they set. */
export interface OperatorPick {
  readonly instanceId: string | null;
  readonly model: string | null;
  readonly modelOptions: readonly ModelOptionSelection[] | null;
}

const PickPayload = Schema.Struct({
  operatorPick: Schema.NullOr(
    Schema.Struct({
      instanceId: Schema.NullOr(Schema.String),
      model: Schema.NullOr(Schema.String),
      modelOptions: Schema.NullOr(Schema.Array(ModelOptionSelection)),
    }),
  ),
});

/** The operator's pick an `attempt.started` payload recorded, if any. */
const pickOf = (payload: string | undefined): OperatorPick | undefined => {
  if (payload === undefined) return undefined;
  try {
    const decoded = Schema.decodeUnknownOption(PickPayload)(
      JSON.parse(payload),
    );
    return decoded._tag === "Some"
      ? (decoded.value.operatorPick ?? undefined)
      : undefined;
  } catch {
    return undefined;
  }
};

const pauseHeldOf = (payload: string | null): PauseHeld | undefined => {
  if (payload === null) return undefined;
  try {
    const parsed = JSON.parse(payload) as {
      readonly resumeFrom?: unknown;
      readonly workerIndex?: unknown;
      readonly woundDown?: unknown;
      readonly verdict?: unknown;
    };
    return typeof parsed.resumeFrom === "string" &&
      typeof parsed.workerIndex === "number"
      ? {
          resumeFrom: parsed.resumeFrom,
          workerIndex: parsed.workerIndex,
          // A verdict given while it wound down (bug-forge C3) moved the chain on to the
          // next worker: the attempt's own pick is not that worker's to inherit.
          woundDown:
            parsed.woundDown === true &&
            (parsed.verdict === undefined || parsed.verdict === null),
        }
      : undefined;
  } catch {
    return undefined;
  }
};

/** A planner's stop the store would not record. */
export class PlannerStopRefused extends Schema.TaggedError<PlannerStopRefused>()(
  "PlannerStopRefused",
  {
    reason: Schema.Literals(["not_running", "already_stopped"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/** An open intent the loop would start, at its place in its goal's run order. */
export interface WaitingIntent {
  readonly intentId: string;
  readonly createdAt: number;
  /**
   * The turn it stands for under the target's shared cap: its age, or the turn it got in a
   * swap with another intent of its goal (`intents.turn_at`).
   */
  readonly turnAt: number;
  /** Where it resumes from, for one its goal's pause held or a planner resumed. */
  readonly resume: PauseHeld | undefined;
  /** A side-quest while its goal is in YOLO mode: after all the goal's own (round yolo1). */
  readonly lastOfAll?: boolean | undefined;
}

/** The list a goal's planner saved last, less what no longer waits. */
export interface StoredIntentOrder {
  /** The listed ids still waiting to start or for the operator's approval, in list order. */
  readonly intentIds: readonly string[];
  /** The ones among them that are proposed: each takes its place once approved. */
  readonly awaitingApproval: readonly string[];
  readonly reason: string;
  readonly roundId: string;
  /** The round's number among its goal's rounds. */
  readonly roundNumber: number;
  readonly savedAt: number;
}

const IdList = Schema.fromJsonString(Schema.Array(Schema.String));

/** A saved list's ids; a list that does not parse orders nothing. */
const orderedIds = (stored: string | null | undefined): readonly string[] => {
  if (stored === null || stored === undefined) return [];
  const decoded = Schema.decodeUnknownOption(IdList)(stored);
  return decoded._tag === "Some" ? decoded.value : [];
};

/**
 * One goal's waiting intents in the order they start: what the pause held, then the listed
 * ones in list order, then the rest. `waiting` is oldest first, which is the order within
 * the first and the last group. In YOLO mode the side-quests come after all of those, in the
 * same order among themselves.
 */
export const inRunOrder = (
  waiting: readonly WaitingIntent[],
  listed: readonly string[],
): readonly WaitingIntent[] => {
  const own = waiting.filter((each) => each.lastOfAll !== true);
  if (own.length < waiting.length)
    return [
      ...inRunOrder(own, listed),
      ...inRunOrder(
        waiting.flatMap((each) =>
          each.lastOfAll === true ? [{ ...each, lastOfAll: false }] : [],
        ),
        listed,
      ),
    ];
  const place = new Map(listed.map((intentId, at) => [intentId, at]));
  const held = waiting.filter((each) => each.resume !== undefined);
  const fresh = waiting.filter((each) => each.resume === undefined);
  return [
    ...held,
    ...fresh
      .filter((each) => place.has(each.intentId))
      .sort(
        (a, b) => (place.get(a.intentId) ?? 0) - (place.get(b.intentId) ?? 0),
      ),
    ...fresh.filter((each) => !place.has(each.intentId)),
  ];
};

/** What is in flight under one goal. */
export interface GoalWorkInFlight {
  /** Intents whose chain holds them: an attempt running, or a handoff being written. */
  readonly claimed: number;
  /** Attempts of the goal still `running` (an attempt outside a chain counts too). */
  readonly running: number;
  /** Open intents the loop would start: {@link GoalLoopOperations.dispatchableIntents}. */
  readonly waiting: number;
}

/** Whether anything is in flight: the one test both decisions 2 and 5 use. */
export const isInFlight = (work: GoalWorkInFlight): boolean =>
  work.claimed > 0 || work.running > 0 || work.waiting > 0;

/** One stop a planner round made, as stored on its attempt. */
export interface StoredPlannerStop {
  readonly attemptId: string;
  readonly intentId: string;
  readonly roundId: string;
  readonly reason: string;
  readonly message: string;
  readonly messageId: string;
  readonly stoppedAt: number;
  /**
   * Whether the stop message reached the worker, as the stop's event recorded it (goal port
   * W1, B1 review nit): a retried `stop_attempt` answers what happened, not `true`. `false`
   * when no event says so.
   */
  readonly messageDelivered: boolean;
}

/**
 * What "what changed" reads: everything under a goal since its previous round's planner was
 * briefed (goal port G2 fix 2).
 */
export interface StoredWhatChanged {
  /**
   * The previous round and the point it is measured from — when its briefing was prepared,
   * or its start for a round from before `0021` — or `undefined` for a goal's first round.
   */
  readonly since:
    | {
        readonly roundId: string;
        readonly briefedAt: number;
        readonly briefedAtSequence: number;
      }
    | undefined;
  readonly intentsCompleted: readonly {
    readonly intentId: string;
    readonly status: string;
    /** Why a completed-inconclusive intent is inconclusive (findings loop F1), if named. */
    readonly inconclusiveReason?: InconclusiveReason;
    readonly question: string;
    /**
     * Its kind, a fact check's statement and its attempts' ends (F5 review 1, L5): what
     * the block needs to word an intent of another kind as its own section of the brief
     * does. Absent on a value built by hand: an exploration intent.
     */
    readonly kind?: IntentKind;
    readonly statement?: string | null;
    readonly ends?: readonly {
      readonly attemptId: string;
      readonly chainRun: number | null;
      readonly endAt: number | null;
      readonly verdict: string | null;
      readonly result: string | null;
      readonly inconclusiveReason: InconclusiveReason | null;
    }[];
    readonly completedAt: number;
  }[];
  readonly attemptsEnded: readonly {
    readonly attemptId: string;
    readonly intentId: string;
    readonly status: string;
    readonly stoppedBy: string | null;
    readonly stopReason: string | null;
    readonly startRefusal: string | null;
    /** Its worker's model refused part of the test (round workerfb1). */
    readonly refused?: true;
    readonly endedAt: number;
  }[];
  /**
   * The constraints retired since then that intents of the goal ended blocked by (surface
   * tree ST3b-2). Filled in by the store, which reads them beside this; absent on a value
   * built by hand.
   */
  readonly constraintsRetired?: readonly {
    readonly constraintId: string;
    readonly rule: string;
    readonly nodePath: string | null;
    readonly intents: readonly {
      readonly intentId: string;
      readonly question: string;
    }[];
  }[];
  /** The pauses the operator ended since then, and the attempts a constraint ended (round
   *  savepause1). Both filled in by the store, like {@link constraintsRetired}. */
  readonly pauses?: readonly StoredPause[];
  readonly constraintStops?: readonly ConstraintStop[];
  /** When the operator last resumed the goal, whenever that was; absent when never. */
  readonly lastResumedAt?: number;
  readonly observations: readonly {
    readonly observationId: string;
    readonly intentId: string;
    readonly outcome: string;
    readonly testedClaim: string;
    readonly sequence: number;
  }[];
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
            reason: "a goal loop record could not be read or written",
            cause: error,
          });

/** The goal loop's operations, on the target's one connection. */
export const makeGoalLoopOperations = Effect.fnUntraced(function* (deps: {
  readonly appendEvent: AppendEvent;
}) {
  const sql = yield* SqlClient.SqlClient;

  const query = <A>(
    effect: Effect.Effect<A, unknown>,
  ): Effect.Effect<A, DatabaseError> =>
    effect.pipe(Effect.mapError(dbFailure("query")));

  /**
   * "This claimed intent is not parked", as SQL over `intents` (findings loop F6c): the
   * attempt that holds its claim was not parked, or runs. A parked intent takes no place
   * under either "Run at most", and is not work in flight: nothing of it runs.
   */
  const NOT_PARKED = sql.literal(`NOT ${INTENT_WORKER_PARKED_SQL}`);

  /**
   * The open intents of a goal the loop may start, in the order it starts them
   * ({@link inRunOrder}): open, and not left open by their own chain since they were last
   * added, approved or reopened.
   */
  const dispatchableIntents = Effect.fn("ObservationStore.dispatchableIntents")(
    function* (goalId: string) {
      const rows = yield* query(
        sql<{
          id: string;
          created_at: number;
          turn_at: number | null;
          last_kind: string | null;
          last_payload: string | null;
          listed: string | null;
          last_of_all: number;
        }>`SELECT id, created_at, turn_at, last_kind, last_payload, last_of_all,
            (SELECT intent_ids FROM intent_orders
              WHERE goal_id = ${goalId}) AS listed
          FROM (
            SELECT intents.id AS id, intents.created_at AS created_at,
              intents.turn_at AS turn_at,
              (json_extract(intents.promotion, '$.approvalBy') IS 'side_quest'
                AND ${sql.literal(inYoloSql("intents.goal_id"))}) AS last_of_all,
              (SELECT events.kind FROM events
                WHERE events.subject_id = intents.id
                  AND events.kind IN ${sql.in(LEAVE_KINDS)}
                ORDER BY events.sequence DESC LIMIT 1) AS last_kind,
              (SELECT events.payload FROM events
                WHERE events.subject_id = intents.id
                  AND events.kind IN ${sql.in(LEAVE_KINDS)}
                ORDER BY events.sequence DESC LIMIT 1) AS last_payload
            FROM intents
            WHERE intents.goal_id = ${goalId} AND intents.status = 'open')
          WHERE COALESCE(last_kind, 'intent.added')
              NOT IN ${sql.in([...CHAIN_LEFT_OPEN_KINDS, TRIAGE_HOLD_KIND])}
          ORDER BY created_at, id`,
      );
      return inRunOrder(
        rows.map((row) => ({
          intentId: row.id,
          createdAt: Number(row.created_at),
          turnAt: Number(row.turn_at ?? row.created_at),
          resume:
            row.last_kind === "intent.chain.wound_down" ||
            row.last_kind === RESUME_QUEUED_KIND
              ? pauseHeldOf(row.last_payload)
              : undefined,
          lastOfAll: Number(row.last_of_all) === 1,
        })),
        orderedIds(rows[0]?.listed),
      );
    },
  );

  /**
   * A goal's waiting intents in the order they start, and the order its planner set for
   * them: `undefined` when none is saved, or none it lists waits or is proposed any more.
   */
  const runOrder = Effect.fn("ObservationStore.runOrder")(function* (
    goalId: string,
  ) {
    const waiting = yield* dispatchableIntents(goalId);
    const rows = yield* query(
      sql<{
        intent_ids: string;
        reason: string;
        round_id: string;
        round_number: number;
        saved_at: number;
      }>`SELECT intent_orders.intent_ids AS intent_ids,
            intent_orders.reason AS reason, intent_orders.round_id AS round_id,
            intent_orders.saved_at AS saved_at,
            (SELECT COUNT(*) FROM planner_rounds AS earlier
              WHERE earlier.goal_id = own.goal_id
                AND (earlier.started_at < own.started_at
                  OR (earlier.started_at = own.started_at
                    AND earlier.id <= own.id))) AS round_number
          FROM intent_orders INNER JOIN planner_rounds AS own
            ON own.id = intent_orders.round_id
          WHERE intent_orders.goal_id = ${goalId}`,
    );
    const row = rows[0];
    if (row === undefined) return { waiting, order: undefined };
    const proposed = new Set(
      (yield* query(
        sql<{
          id: string;
        }>`SELECT id FROM intents WHERE goal_id = ${goalId} AND status = 'proposed'`,
      )).map((each) => each.id),
    );
    const starts = new Set(waiting.map((each) => each.intentId));
    const intentIds = orderedIds(row.intent_ids).filter(
      (intentId) => starts.has(intentId) || proposed.has(intentId),
    );
    const order: StoredIntentOrder | undefined =
      intentIds.length === 0
        ? undefined
        : {
            intentIds,
            awaitingApproval: intentIds.filter((id) => proposed.has(id)),
            reason: row.reason,
            roundId: row.round_id,
            roundNumber: Number(row.round_number),
            savedAt: Number(row.saved_at),
          };
    return { waiting, order };
  });

  /**
   * Two intents of a goal swap turns (`intents.turn_at`): the one that started takes the turn
   * it used, and the one that turn stood for takes the started one's (round intentorder). Both
   * or neither: the started one may come back to the line, given back by a pause or a restart.
   */
  const swapTurns = Effect.fn("ObservationStore.swapTurns")(function* (
    started: { readonly intentId: string; readonly turnAt: number },
    waits: { readonly intentId: string; readonly turnAt: number },
  ) {
    yield* query(
      sql`UPDATE intents
          SET turn_at = CASE id WHEN ${started.intentId} THEN ${started.turnAt}
                                ELSE ${waits.turnAt} END
          WHERE id IN (${started.intentId}, ${waits.intentId})`,
    );
  });

  /**
   * Where an open intent the pause held resumes from (slice 6d): the attempt and the chain
   * worker its latest `intent.chain.wound_down` names, when that is the last thing its chain
   * did. `undefined` for any other intent — one an operator's stop left open is the operator's.
   */
  const pauseHeld = Effect.fn("ObservationStore.pauseHeld")(function* (
    intentId: string,
  ) {
    const rows = yield* query(
      sql<{
        kind: string;
        payload: string;
        status: string;
      }>`SELECT events.kind AS kind, events.payload AS payload, intents.status AS status
          FROM events INNER JOIN intents ON intents.id = events.subject_id
          WHERE events.subject_id = ${intentId}
            AND events.kind IN ${sql.in(LEAVE_KINDS)}
          ORDER BY events.sequence DESC LIMIT 1`,
    );
    const row = rows[0];
    if (
      row === undefined ||
      row.status !== "open" ||
      row.kind !== "intent.chain.wound_down"
    )
      return undefined;
    const held = pauseHeldOf(row.payload);
    if (held === undefined || !held.woundDown) return held;
    const started = yield* query(
      sql<{ payload: string }>`SELECT payload FROM events
          WHERE subject_id = ${held.resumeFrom} AND kind = 'attempt.started'
          ORDER BY sequence LIMIT 1`,
    );
    const pick = pickOf(started[0]?.payload);
    return pick === undefined ? held : { ...held, pick };
  });

  /** What is in flight under a goal. Usable inside a transaction: one read. */
  const workInFlight = Effect.fn("ObservationStore.workInFlight")(function* (
    goalId: string,
  ) {
    const counts = yield* query(
      sql<{ claimed: number; running: number }>`SELECT
          (SELECT COUNT(*) FROM intents
            WHERE goal_id = ${goalId} AND status = 'claimed'
              AND ${NOT_PARKED}) AS claimed,
          (SELECT COUNT(*) FROM attempts
            JOIN intents ON intents.id = attempts.intent_id
            WHERE intents.goal_id = ${goalId}
              AND attempts.status = 'running') AS running`,
    );
    const waiting = yield* dispatchableIntents(goalId);
    return {
      claimed: Number(counts[0]?.claimed ?? 0),
      running: Number(counts[0]?.running ?? 0),
      waiting: waiting.length,
    } satisfies GoalWorkInFlight;
  });

  /** The running goals of this target: what the loop arms a heartbeat for at startup. */
  const runningGoals = Effect.fn("ObservationStore.runningGoals")(function* () {
    const rows = yield* query(
      sql<{ id: string }>`SELECT id FROM goals WHERE status = 'running'
        ORDER BY created_at, id`,
    );
    return rows.map((row) => row.id);
  });

  /**
   * The target's "Run at most (whole target)" (goal port W1): its saved value, or the
   * default when it saved none.
   */
  const targetRunLimit = Effect.fn("ObservationStore.targetRunLimit")(
    function* (targetId: string) {
      const rows = yield* query(
        sql<{
          max_concurrent: number;
          updated_at: number;
        }>`SELECT max_concurrent, updated_at FROM target_settings
          WHERE target_id = ${targetId}`,
      );
      const row = rows[0];
      return row === undefined
        ? { maxConcurrent: DEFAULT_TARGET_CONCURRENT, updatedAt: null }
        : {
            maxConcurrent: Number(row.max_concurrent),
            updatedAt: Number(row.updated_at),
          };
    },
  );

  /** Saves the target's "Run at most (whole target)": a whole number, checked by the caller. */
  const saveTargetRunLimit = Effect.fn("ObservationStore.saveTargetRunLimit")(
    function* (targetId: string, maxConcurrent: number) {
      const at = yield* Clock.currentTimeMillis;
      yield* sql`INSERT INTO target_settings (target_id, max_concurrent, updated_at)
          VALUES (${targetId}, ${maxConcurrent}, ${at})
          ON CONFLICT(target_id) DO UPDATE
            SET max_concurrent = excluded.max_concurrent,
                updated_at = excluded.updated_at`.pipe(
        Effect.mapError(dbFailure("transaction")),
      );
      return { maxConcurrent, updatedAt: at };
    },
  );

  /**
   * Every intent of the target its chain holds (`claimed`), with its goal (goal port W1):
   * what the loop counts against "Run at most (whole target)" besides the attempts this
   * process holds. One read.
   *
   * **A parked intent is not among them** (findings loop F6c): its worker's session is
   * closed while its report is with the reviewer, so it takes no running-worker place —
   * its wake takes one, like any start.
   */
  const claimedIntents = Effect.fn("ObservationStore.claimedIntents")(
    function* () {
      const rows = yield* query(
        sql<{ id: string; goal_id: string }>`SELECT id, goal_id FROM intents
          WHERE status = 'claimed' AND ${NOT_PARKED} ORDER BY created_at, id`,
      );
      return rows.map((row) => ({ intentId: row.id, goalId: row.goal_id }));
    },
  );

  /** A planner stop recorded under one derived message id, if any: a retry's answer. */
  const plannerStopByMessageId = Effect.fn(
    "ObservationStore.plannerStopByMessageId",
  )(function* (messageId: string) {
    const rows = yield* query(
      sql<{
        id: string;
        intent_id: string;
        stop_round_id: string | null;
        stop_reason: string | null;
        stop_message: string | null;
        stop_message_id: string;
        stopped_at: number | null;
        message_delivered: number | null;
      }>`SELECT id, intent_id, stop_round_id, stop_reason, stop_message,
          stop_message_id, stopped_at,
          (SELECT json_extract(e.payload, '$.messageDelivered') FROM events e
            WHERE e.kind = 'plan.attempt.stopped'
              AND json_extract(e.payload, '$.messageId') = attempts.stop_message_id
            ORDER BY e.sequence DESC LIMIT 1) AS message_delivered
        FROM attempts WHERE stop_message_id = ${messageId}`,
    );
    const row = rows[0];
    return row === undefined
      ? undefined
      : ({
          attemptId: row.id,
          intentId: row.intent_id,
          roundId: row.stop_round_id ?? "",
          reason: row.stop_reason ?? "",
          message: row.stop_message ?? "",
          messageId: row.stop_message_id,
          stoppedAt: Number(row.stopped_at ?? 0),
          messageDelivered: Number(row.message_delivered ?? 0) === 1,
        } satisfies StoredPlannerStop);
  });

  /**
   * Records a planner round's stop on a running attempt (goal-loop slice 6c), with a
   * `plan.attempt.stopped` event in the round's stream. Called once the stop message was
   * delivered (or could not be), **before** the attempt is interrupted, so its settlement and
   * the chain after it read "Stopped by planner". Refused when the attempt is no longer
   * running or was already stopped.
   */
  const recordPlannerStop = Effect.fn("ObservationStore.recordPlannerStop")(
    function* (input: {
      readonly attemptId: string;
      readonly intentId: string;
      readonly goalId: string;
      readonly targetId: string;
      readonly roundId: string;
      readonly callerScope: string;
      readonly operationId: string;
      readonly messageId: string;
      readonly reason: string;
      readonly message: string;
      /** Whether the stop message reached the worker before it was stopped. */
      readonly messageDelivered: boolean;
    }) {
      const at = yield* Clock.currentTimeMillis;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const updated = yield* sql<{ id: string }>`UPDATE attempts
                SET stopped_at = ${at}, stopped_by = 'planner',
                    stop_reason = ${input.reason}, stop_message = ${input.message},
                    stop_round_id = ${input.roundId},
                    stop_message_id = ${input.messageId}
              WHERE id = ${input.attemptId} AND status = 'running'
                AND stopped_at IS NULL
              RETURNING id`;
            if (updated.length === 0) {
              const row = yield* sql<{
                status: string;
                stopped_at: number | null;
              }>`SELECT status, stopped_at FROM attempts WHERE id = ${input.attemptId}`;
              return yield* new PlannerStopRefused(
                row[0] !== undefined && row[0].stopped_at !== null
                  ? {
                      reason: "already_stopped",
                      detail: `attempt ${input.attemptId} was already stopped`,
                    }
                  : {
                      reason: "not_running",
                      detail: `attempt ${input.attemptId} is not running`,
                    },
              );
            }
            yield* deps.appendEvent({
              kind: "plan.attempt.stopped",
              targetId: input.targetId,
              callerScope: input.callerScope,
              intentId: null,
              attemptId: null,
              operation: "stop_attempt",
              operationId: input.operationId,
              subjectId: input.roundId,
              payload: {
                roundId: input.roundId,
                goalId: input.goalId,
                intentId: input.intentId,
                attemptId: input.attemptId,
                messageId: input.messageId,
                reason: input.reason,
                messageDelivered: input.messageDelivered,
              },
              recordedAt: at,
            });
            return at;
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            (error as { _tag?: string })._tag === "PlannerStopRefused"
              ? (error as PlannerStopRefused)
              : dbFailure("transaction")(error),
          ),
        );
    },
  );

  /**
   * Everything under a goal since its previous round's planner was briefed — or since it
   * began, for its first round — for the "what changed" block (decision 6) and the
   * briefing's `since_last_round`: the intents that reached an outcome, the attempts that
   * ended and the observations recorded, each with its id. `before` is the round being
   * opened, which is excluded.
   *
   * **The observations include those of the goals it reads** (`goal_reads`, surface tree
   * ST4; ST4b, RV2-L2), by the same boundary: the briefing's index marks each of them
   * `· new`, and the block's count says how many are so marked. The intents and attempts
   * stay its own: another goal's work is not the reader's to plan around.
   *
   * **Measured from the previous round's briefing, not its end** (goal port G2 fix 2, G2
   * review 2 M1). That round's planner read a briefing prepared as it started; anything
   * recorded while it ran — a worker the loop let run beside it — was in no briefing it
   * read, so it belongs here. The point is the round's `briefed_at_sequence`/`briefed_at`
   * (migration `0021`), else its start. Observations compare by sequence, which is exact;
   * intents and attempts by the clock, at or after the point, so one that finished in the
   * same millisecond is listed twice rather than never.
   *
   * **Only a round whose main stage started counts as "the previous round"** (G2 review 3
   * M1). A round whose main stage never ran (skipped, not run, the harness down) briefed no
   * planner, so measuring from it would condense — and leave out of every "what changed" —
   * what no planner has read. So would one a safety filter stopped (round fallback1), whose
   * planner may have read none of it. A round with no stage rows at all (from before the planner
   * chain) still counts, as it did.
   */
  const whatChangedSince = Effect.fn("ObservationStore.whatChangedSince")(
    function* (goalId: string, before?: string | undefined) {
      const previous = yield* query(
        sql<{
          id: string;
          started_at: number;
          started_at_sequence: number;
          briefed_at: number | null;
          briefed_at_sequence: number | null;
        }>`SELECT id, started_at, started_at_sequence, briefed_at, briefed_at_sequence
          FROM planner_rounds
          WHERE goal_id = ${goalId} AND status <> 'running'
            AND id <> ${before ?? ""}
            AND stopped IS NULL
            AND (
              EXISTS (SELECT 1 FROM round_stages
                WHERE round_stages.round_id = planner_rounds.id
                  AND round_stages.kind IN ('main', 'fallback')
                  AND round_stages.started_at IS NOT NULL)
              OR NOT EXISTS (SELECT 1 FROM round_stages
                WHERE round_stages.round_id = planner_rounds.id)
            )
          ORDER BY started_at DESC, id DESC LIMIT 1`,
      );
      const since = previous[0];
      const fromTime =
        since === undefined ? 0 : Number(since.briefed_at ?? since.started_at);
      const fromSequence =
        since === undefined
          ? 0
          : Number(since.briefed_at_sequence ?? since.started_at_sequence);
      const intents = yield* query(
        sql<{
          id: string;
          status: string;
          question: string;
          kind: string;
          statement: string | null;
          completed_at: number;
        }>`SELECT id, status, question, kind, statement, completed_at FROM intents
          WHERE goal_id = ${goalId} AND status LIKE 'completed_%'
            AND completed_at IS NOT NULL AND completed_at >= ${fromTime}
          ORDER BY completed_at, id`,
      );
      // Every attempt of the intents that reached an outcome: for the reason an
      // inconclusive one's workers named (findings loop F1, `intentInconclusiveReason`
      // reads the run), and for how an intent of another kind is worded — "not confirmed ·
      // markers absent · 2 workers" counts the ends of its last run (F5 review 1, L5).
      const endRows = yield* query(
        sql<{
          id: string;
          intent_id: string;
          chain_run: number | null;
          end_at: number | null;
          end_verdict: string | null;
          end_result: string | null;
          end_inconclusive_reason: string | null;
          refused: number;
        }>`SELECT attempts.id AS id, attempts.intent_id AS intent_id,
            attempts.chain_run AS chain_run,
            attempts.end_at AS end_at, attempts.end_verdict AS end_verdict,
            attempts.end_result AS end_result,
            attempts.end_inconclusive_reason AS end_inconclusive_reason,
            (attempts.end_verdict IS NOT 'positive'
              AND ${sql.literal(REFUSED_ATTEMPT_SQL("attempts.id"))}) AS refused
          FROM attempts JOIN intents ON intents.id = attempts.intent_id
          WHERE intents.goal_id = ${goalId}
            AND intents.status LIKE 'completed_%'
            AND intents.completed_at IS NOT NULL
            AND intents.completed_at >= ${fromTime}
          ORDER BY attempts.started_at, attempts.id`,
      );
      const isReason = Schema.is(InconclusiveReason);
      const isKind = Schema.is(IntentKind);
      const ends = endRows.map((row) => ({
        intent_id: row.intent_id,
        attemptId: row.id,
        chainRun: row.chain_run === null ? null : Number(row.chain_run),
        // A refused worker's end is none, as `attemptEndFacts` reads it (round workerfb1).
        ...(row.refused === 1
          ? {
              endAt: null,
              verdict: null,
              result: null,
              inconclusiveReason: null,
            }
          : {
              endAt: row.end_at === null ? null : Number(row.end_at),
              verdict: row.end_verdict,
              result: row.end_result,
              inconclusiveReason: isReason(row.end_inconclusive_reason)
                ? row.end_inconclusive_reason
                : null,
            }),
      }));
      const attempts = yield* query(
        sql<{
          id: string;
          intent_id: string;
          status: string;
          stopped_by: string | null;
          stop_reason: string | null;
          start_refusal: string | null;
          refused: number;
          ended_at: number;
        }>`SELECT attempts.id AS id, attempts.intent_id AS intent_id,
            attempts.status AS status, attempts.stopped_by AS stopped_by,
            attempts.stop_reason AS stop_reason,
            attempts.start_refusal AS start_refusal,
            ${sql.literal(REFUSED_ATTEMPT_SQL("attempts.id"))} AS refused,
            attempts.ended_at AS ended_at
          FROM attempts JOIN intents ON intents.id = attempts.intent_id
          WHERE intents.goal_id = ${goalId} AND attempts.status <> 'running'
            AND attempts.ended_at IS NOT NULL AND attempts.ended_at >= ${fromTime}
          ORDER BY attempts.ended_at, attempts.id`,
      );
      const observations = yield* query(
        sql<{
          id: string;
          intent_id: string;
          outcome: string;
          tested_claim: string;
          sequence: number;
        }>`SELECT observations.id AS id, observations.intent_id AS intent_id,
            observations.outcome AS outcome,
            observations.tested_claim AS tested_claim,
            observations.sequence AS sequence
          FROM counted_observations AS observations JOIN intents ON intents.id = observations.intent_id
          WHERE (intents.goal_id = ${goalId}
              OR intents.goal_id IN (SELECT source_goal_id FROM goal_reads
                WHERE reader_goal_id = ${goalId}))
            AND observations.sequence > ${fromSequence}
          ORDER BY observations.sequence`,
      );
      // Typed as the interface, not as this literal: `store.ts` adds the constraints
      // retired since then to the same value (surface tree ST3b-2).
      const changed: StoredWhatChanged = {
        since:
          since === undefined
            ? undefined
            : {
                roundId: since.id,
                briefedAt: fromTime,
                briefedAtSequence: fromSequence,
              },
        intentsCompleted: intents.map((row) => {
          const reason = intentInconclusiveReason(
            row.status,
            ends.filter((end) => end.intent_id === row.id),
          );
          return {
            intentId: row.id,
            status: row.status,
            ...(reason === undefined ? {} : { inconclusiveReason: reason }),
            question: row.question,
            kind: isKind(row.kind) ? row.kind : ("exploration" as const),
            statement: row.statement,
            ends: ends
              .filter((end) => end.intent_id === row.id)
              .map(({ intent_id: _intent, ...end }) => end),
            completedAt: Number(row.completed_at),
          };
        }),
        attemptsEnded: attempts.map((row) => ({
          attemptId: row.id,
          intentId: row.intent_id,
          status: row.status,
          stoppedBy: row.stopped_by,
          stopReason: row.stop_reason,
          startRefusal: row.start_refusal,
          ...(row.refused === 1 ? { refused: true as const } : {}),
          endedAt: Number(row.ended_at),
        })),
        observations: observations.map((row) => ({
          observationId: row.id,
          intentId: row.intent_id,
          outcome: row.outcome,
          testedClaim: row.tested_claim,
          sequence: Number(row.sequence),
        })),
      };
      return changed;
    },
  );

  /**
   * Records why the loop could not start something by itself (goal port B1): a round the
   * goal's main agent could not run (`goal.loop.round_refused`, on the goal) or an intent's
   * automatic start (`intent.dispatch.refused`, on the intent), each with bit's sentence —
   * which names a down or removed instance. The loop retries on its next check; the caller
   * records a refusal only when its sentence changed, so a retry that meets the same
   * refusal adds nothing.
   */
  const recordLoopRefusal = Effect.fn("ObservationStore.recordLoopRefusal")(
    function* (input: {
      readonly targetId: string;
      readonly goalId: string;
      readonly intentId?: string | undefined;
      readonly trigger?: string | undefined;
      readonly reason: string;
      readonly detail: string;
    }) {
      const at = yield* Clock.currentTimeMillis;
      yield* sql
        .withTransaction(
          deps.appendEvent({
            kind:
              input.intentId === undefined
                ? "goal.loop.round_refused"
                : "intent.dispatch.refused",
            targetId: input.targetId,
            callerScope: null,
            intentId: input.intentId ?? null,
            attemptId: null,
            operation:
              input.intentId === undefined ? "loop_round" : "loop_dispatch",
            operationId: null,
            subjectId: input.intentId ?? input.goalId,
            payload: {
              goalId: input.goalId,
              ...(input.trigger === undefined
                ? {}
                : { trigger: input.trigger }),
              reason: input.reason,
              detail: input.detail,
            },
            recordedAt: at,
          }),
        )
        .pipe(Effect.mapError(dbFailure("transaction")));
      return at;
    },
  );

  /**
   * The goal's last refused automatic round, if none of its rounds started since (goal port
   * B1): what the round list says in place of a round that could not start.
   */
  const pendingLoopRoundRefusal = Effect.fn(
    "ObservationStore.pendingLoopRoundRefusal",
  )(function* (goalId: string) {
    const rows = yield* query(
      sql<{ payload: string; recorded_at: number }>`SELECT payload, recorded_at
        FROM events
        WHERE kind = 'goal.loop.round_refused' AND subject_id = ${goalId}
          AND recorded_at >= COALESCE((SELECT MAX(started_at) FROM planner_rounds
            WHERE goal_id = ${goalId}), 0)
        ORDER BY sequence DESC LIMIT 1`,
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    let detail = "";
    let trigger: string | undefined;
    try {
      const parsed = JSON.parse(row.payload) as {
        detail?: unknown;
        trigger?: unknown;
      };
      if (typeof parsed.detail === "string") detail = parsed.detail;
      if (typeof parsed.trigger === "string") trigger = parsed.trigger;
    } catch {
      // A payload that does not parse says nothing more than that it was refused.
    }
    return { at: Number(row.recorded_at), detail, trigger };
  });

  return {
    recordLoopRefusal,
    pendingLoopRoundRefusal,
    targetRunLimit,
    saveTargetRunLimit,
    claimedIntents,
    dispatchableIntents,
    runOrder,
    swapTurns,
    pauseHeld,
    workInFlight,
    runningGoals,
    plannerStopByMessageId,
    recordPlannerStop,
    whatChangedSince,
  };
});

export type GoalLoopOperations = Effect.Success<
  ReturnType<typeof makeGoalLoopOperations>
>;
