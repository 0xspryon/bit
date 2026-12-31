/**
 * YOLO mode's rows (round yolo1, migration `0071`): whether a goal is in it, the goal agent's
 * question whether to turn it on, and what was decided for the operator while it was on.
 * Merged into the target's `ObservationStore` the way `chainStore.ts` is; `decideWaiting`,
 * which goes through the operator's own moves, is composed there from what is here.
 *
 * ## Whose an item is
 *
 * An item is its kind and its subject: "this intent's proposal", "this question". The agents
 * decide it while the goal is in YOLO. Once the operator does the opposite of what was decided
 * — reopens a declined intent, changes an answer — the decision is **overruled**
 * ({@link markOverruled}, called for every event as it is appended), and the item is the
 * operator's from then on: no list of an agent's names it, and Needs you does again.
 */
import {
  type DecidedKind,
  type DecidingAgent,
  type PlannerDecides,
  PLANNER_DECIDES,
  type RefusedWorker,
  type WaitingDecision,
  type YoloRequestState,
  type YoloTurnedOnBy,
} from "@bit/contracts";
import { Clock, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { newDecisionId } from "./identifier";
import { LEFT_BY_REFUSAL_SQL } from "./goalLoopStore";
import { inYoloSql } from "./inYolo";
import { fruitlessWorkersSql, needsYouSql, yoloWaitingSql } from "./needsYou";
import { DatabaseError, asDatabaseError } from "./sql";

/** A decision's, a switch's or a request's write this store declined, in words to act on. */
export class YoloWriteRefused extends Schema.TaggedError<YoloWriteRefused>()(
  "YoloWriteRefused",
  {
    reason: Schema.Literals([
      "not_in_yolo",
      "not_waiting",
      "wrong_decision",
      "reason_missing",
      "answer",
      "already_decided",
      "already_started",
      "conflict",
      "goal_ended",
      "already_on",
      "request_open",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

/** How long a decision's reason, and an agent's answer, may be. */
export const DECISION_REASON_MAX = 1000;
export const DECIDED_ANSWER_MAX = 4000;

/** A goal's YOLO as it stands. */
export interface StoredYolo {
  readonly since: number;
  readonly by: YoloTurnedOnBy;
}

/** One item the main agent decides, as its briefing lists it. */
export interface WaitingItem {
  readonly kind: PlannerDecides;
  /** What `decide_waiting` names: the question's id, or the intent's. */
  readonly itemId: string;
  readonly intentId: string | null;
  readonly since: number;
  /** The planner's question, or the intent's. */
  readonly question: string;
  /** Why it waits, in its writer's words, when there are any. */
  readonly why: string | null;
  readonly suggestedAnswers: readonly string[];
  /** Whose refusals left the intent without an answer (round workerfb1); else absent. */
  readonly refused?: readonly RefusedWorker[];
  /** How many workers began the intent. */
  readonly attempts: number;
  /** How many of its newest workers in a row recorded nothing. */
  readonly fruitless: number;
}

/** One decision, as the pages and the next briefing read it. */
export interface StoredDecision {
  readonly decisionId: string;
  readonly kind: DecidedKind;
  readonly subjectId: string;
  readonly intentId: string | null;
  readonly about: string;
  readonly decision: WaitingDecision;
  readonly reason: string;
  readonly answer: string | null;
  readonly agent: DecidingAgent;
  readonly roundId: string | null;
  readonly roundNumber: number | null;
  readonly decidedAt: number;
  readonly overruledAt: number | null;
  readonly overruledBy: string | null;
  /** Where its subject stands now: what says which button overrules it. */
  readonly subjectState: string | null;
}

/** The goal agent's question whether to turn YOLO on. */
export interface StoredYoloRequest {
  readonly requestId: string;
  readonly goalId: string;
  readonly targetId: string;
  readonly goalSessionId: string;
  readonly summary: string;
  readonly state: YoloRequestState;
  readonly outcome: string | null;
  readonly requestedAt: number;
  readonly settledAt: number | null;
  readonly toldAt: number | null;
}

interface RequestRow {
  readonly id: string;
  readonly goal_id: string;
  readonly target_id: string;
  readonly goal_session_id: string;
  readonly summary: string;
  readonly state: YoloRequestState;
  readonly outcome: string | null;
  readonly requested_at: number;
  readonly settled_at: number | null;
  readonly told_at: number | null;
}

const toRequest = (row: RequestRow): StoredYoloRequest => ({
  requestId: row.id,
  goalId: row.goal_id,
  targetId: row.target_id,
  goalSessionId: row.goal_session_id,
  summary: row.summary,
  state: row.state,
  outcome: row.outcome,
  requestedAt: Number(row.requested_at),
  settledAt: row.settled_at === null ? null : Number(row.settled_at),
  toldAt: row.told_at === null ? null : Number(row.told_at),
});

/**
 * The events that overrule each decision: the operator's opposite of it. An `unchecked` one is
 * over as soon as anybody settles the item.
 */
const OVERRULED_BY: Readonly<Record<WaitingDecision, readonly string[]>> = {
  run: ["intent.rejected"],
  resume: ["intent.rejected"],
  decline: [
    "intent.reopened",
    "plan.question.answered",
    "plan.question.reopened",
  ],
  withdraw: ["intent.reopened"],
  answer: [
    "plan.question.answered",
    "plan.question.reopened",
    "plan.question.dismissed",
  ],
  approve: ["constraint.retired", "constraint.deleted"],
  reject: ["constraint.approved"],
  unchecked: [
    "observation.triage.valid",
    "observation.triage.marked_valid",
    "observation.triage.dismissed",
    "observation.triage.operator_dismissed",
    "report.accepted",
    "report.returned",
    "report.dismissed",
  ],
};

const OVERRULING = new Set(Object.values(OVERRULED_BY).flat());

/** Whether an event is an agent of a round's own: its decisions overrule nothing. */
const ofARound = (callerScope: string | null): boolean =>
  callerScope !== null && /\/(round|butler)\//.test(callerScope);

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
}) => Effect.Effect<unknown, DatabaseError | { readonly _tag: string }>;

/**
 * Marks what an event overrules, in its transaction (called by `store.ts`' `appendEvent` for
 * every event). Its own function, on a connection alone: the event writer comes first of all.
 */
export const markOverruled = (
  sql: SqlClient.SqlClient,
  event: {
    readonly kind: string;
    readonly callerScope: string | null;
    readonly subjectId: string;
    readonly recordedAt: number;
  },
): Effect.Effect<void, DatabaseError> => {
  if (!OVERRULING.has(event.kind) || ofARound(event.callerScope))
    return Effect.void;
  const decisions = (Object.keys(OVERRULED_BY) as WaitingDecision[]).filter(
    (decision) => OVERRULED_BY[decision].includes(event.kind),
  );
  return sql`UPDATE waiting_decisions
      SET overruled_at = ${event.recordedAt}, overruled_by = ${event.kind}
      WHERE subject_id = ${event.subjectId} AND replaced_at IS NULL
        AND overruled_at IS NULL AND decision IN ${sql.in(decisions)}`.pipe(
    Effect.mapError(asDatabaseError("transaction")),
    Effect.asVoid,
  );
};

export const makeYoloOperations = Effect.fnUntraced(function* (deps: {
  readonly appendEvent: AppendEvent;
}) {
  const sql = yield* SqlClient.SqlClient;
  const query = Effect.mapError(asDatabaseError("query"));
  const inTx = Effect.mapError(asDatabaseError("transaction"));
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
  const event = (input: Parameters<AppendEvent>[0]) =>
    deps.appendEvent(input).pipe(
      Effect.mapError((error) =>
        error instanceof DatabaseError
          ? error
          : new DatabaseError({
              operation: "transaction",
              reason: "a YOLO event could not be recorded",
              cause: error,
            }),
      ),
    );

  /* ── The switch ────────────────────────────────────────────────────────── */

  /** The goal's YOLO, or `undefined` while it is off, or the goal is over. */
  const yoloOf = (
    goalId: string,
  ): Effect.Effect<StoredYolo | undefined, DatabaseError> =>
    sql<{ turned_on_at: number; turned_on_by: YoloTurnedOnBy }>`
      SELECT turned_on_at, turned_on_by FROM goal_yolo
        WHERE goal_id = ${goalId} AND turned_off_at IS NULL
          AND ${sql.literal(inYoloSql("goal_yolo.goal_id"))}`.pipe(
      query,
      Effect.map((rows) =>
        rows[0] === undefined
          ? undefined
          : { since: Number(rows[0].turned_on_at), by: rows[0].turned_on_by },
      ),
    );

  /** The goals in YOLO on this target, for what startup does for them. */
  const goalsInYolo = sql<{ id: string }>`SELECT goals.id AS id FROM goals
      WHERE ${sql.literal(inYoloSql("goals.id"))} ORDER BY goals.id`.pipe(
    query,
    Effect.map((rows) => rows.map((row) => row.id)),
  );

  /**
   * Whether the round YOLO mode begins with is still to be opened: the goal runs, and none of
   * its rounds began since YOLO went on. Read again after a restart, so nothing remembers it.
   */
  const yoloRoundDue = (goalId: string) =>
    sql<{ due: number }>`SELECT 1 AS due FROM goal_yolo
        INNER JOIN goals ON goals.id = goal_yolo.goal_id
        WHERE goal_yolo.goal_id = ${goalId} AND goal_yolo.turned_off_at IS NULL
          AND goals.status = 'running'
          AND NOT EXISTS (SELECT 1 FROM planner_rounds
            WHERE planner_rounds.goal_id = goal_yolo.goal_id
              AND planner_rounds.started_at >= goal_yolo.turned_on_at)`.pipe(
      query,
      Effect.map((rows) => rows.length > 0),
    );

  /**
   * Turns a goal's YOLO on. The caller has checked its fallback main agent
   * (`plan/yolo.ts`, the one way in). One that is on already stays as it is.
   */
  const turnOnYolo = Effect.fn("YoloStore.turnOnYolo")(function* (
    host: { readonly targetId: string; readonly callerScope: string },
    goalId: string,
    how:
      | { readonly by: "switch" }
      | { readonly by: "chat"; readonly goalSessionId: string },
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const goal = (yield* sql<{ status: string }>`SELECT status FROM goals
            WHERE id = ${goalId} AND target_id = ${host.targetId}`.pipe(
          inTx,
        ))[0];
        if (goal?.status !== "running" && goal?.status !== "paused")
          return yield* new YoloWriteRefused({
            reason: "goal_ended",
            detail:
              goal === undefined
                ? `this target has no goal ${goalId}, so nothing was turned on`
                : "This goal has ended, so nothing is planned under it any more. YOLO mode was not turned on.",
          });
        const now = yield* Clock.currentTimeMillis;
        const written = yield* sql<{ number: number }>`INSERT INTO goal_yolo
              (goal_id, number, turned_on_at, turned_on_by, goal_session_id)
            SELECT ${goalId},
              (SELECT COALESCE(MAX(number), 0) + 1 FROM goal_yolo WHERE goal_id = ${goalId}),
              ${now}, ${how.by}, ${how.by === "chat" ? how.goalSessionId : null}
            WHERE NOT EXISTS (SELECT 1 FROM goal_yolo
              WHERE goal_id = ${goalId} AND turned_off_at IS NULL)
            RETURNING number`.pipe(inTx);
        if (written.length === 0) return false;
        yield* event({
          kind: "goal.yolo_on",
          targetId: host.targetId,
          callerScope: host.callerScope,
          intentId: null,
          attemptId: null,
          operation: "turn_on_yolo",
          operationId: null,
          subjectId: goalId,
          payload: { goalId, by: how.by },
          recordedAt: now,
        });
        return true;
      }),
    );
  });

  /** Turns it off: from now on no agent decides for the operator. Whether it was on. */
  const turnOffYolo = Effect.fn("YoloStore.turnOffYolo")(function* (
    host: { readonly targetId: string; readonly callerScope: string },
    goalId: string,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const closed = yield* sql<{ goal_id: string }>`UPDATE goal_yolo
            SET turned_off_at = ${now}
            WHERE goal_id = ${goalId} AND turned_off_at IS NULL
              AND goal_id IN (SELECT id FROM goals WHERE target_id = ${host.targetId})
            RETURNING goal_id`.pipe(inTx);
        if (closed.length === 0) return false;
        yield* event({
          kind: "goal.yolo_off",
          targetId: host.targetId,
          callerScope: host.callerScope,
          intentId: null,
          attemptId: null,
          operation: "turn_off_yolo",
          operationId: null,
          subjectId: goalId,
          payload: { goalId },
          recordedAt: now,
        });
        return true;
      }),
    );
  });

  /* ── What waits ────────────────────────────────────────────────────────── */

  /**
   * What the goal's main agent decides now, longest wait first; nothing while YOLO is off.
   * `upTo` leaves out what began to wait after it: a round decides what was there when it was
   * briefed, and the next round the rest.
   */
  const waitingItems = (goalId: string, upTo?: number) =>
    Effect.gen(function* () {
      const listed = (yield* sql<{ waiting: string }>`
          SELECT ${sql.literal(yoloWaitingSql("goals.id"))} AS waiting
            FROM goals WHERE goals.id = ${goalId}`.pipe(query))[0];
      const items = (
        JSON.parse(listed?.waiting ?? "[]") as readonly {
          readonly kind: PlannerDecides;
          readonly subjectId: string;
          readonly intentId: string | null;
          readonly since: number;
        }[]
      )
        .filter((item) => upTo === undefined || item.since <= upTo)
        .sort(
          (a, b) => a.since - b.since || (a.subjectId < b.subjectId ? -1 : 1),
        );
      const read: WaitingItem[] = [];
      for (const item of items) {
        const base = {
          kind: item.kind,
          itemId: item.subjectId,
          intentId: item.intentId,
          since: Number(item.since),
        };
        if (item.kind === "planner_question") {
          const row = (yield* sql<{
            question: string;
            why: string;
            suggested_answers: string;
          }>`SELECT question, why, suggested_answers FROM planner_questions
              WHERE id = ${item.subjectId}`.pipe(query))[0];
          if (row !== undefined)
            read.push({
              ...base,
              question: row.question,
              why: row.why,
              suggestedAnswers: JSON.parse(
                row.suggested_answers,
              ) as readonly string[],
              attempts: 0,
              fruitless: 0,
            });
          continue;
        }
        const row = (yield* sql<{
          question: string;
          why: string | null;
          end_reason: string | null;
          start_refusal: string | null;
          refused: string | null;
          attempts: number;
          fruitless: number;
        }>`SELECT intents.question AS question,
              json_extract(intents.promotion, '$.approvalReason') AS why,
              (SELECT attempts.end_reason FROM attempts
                WHERE attempts.intent_id = intents.id
                ORDER BY attempts.started_at DESC, attempts.id DESC LIMIT 1) AS end_reason,
              (SELECT attempts.start_refusal FROM attempts
                WHERE attempts.intent_id = intents.id
                ORDER BY attempts.started_at DESC, attempts.id DESC LIMIT 1) AS start_refusal,
              ${sql.literal(LEFT_BY_REFUSAL_SQL)} AS refused,
              (SELECT COUNT(*) FROM attempts WHERE attempts.intent_id = intents.id)
                AS attempts,
              ${sql.literal(fruitlessWorkersSql("intents.id"))} AS fruitless
            FROM intents WHERE intents.id = ${item.subjectId}`.pipe(query))[0];
        if (row !== undefined)
          read.push({
            ...base,
            question: row.question,
            why:
              item.kind === "approval" || item.kind === "side_quest"
                ? row.why
                : row.refused === null
                  ? (row.end_reason ?? row.start_refusal)
                  : null,
            refused:
              row.refused === null
                ? []
                : (JSON.parse(row.refused) as readonly RefusedWorker[]),
            suggestedAnswers: [],
            attempts: Number(row.attempts),
            fruitless: Number(row.fruitless),
          });
      }
      return read as readonly WaitingItem[];
    });

  /* ── What was decided ──────────────────────────────────────────────────── */

  /** Writes one decision. In the transaction that carries it out. */
  const recordDecision = (input: {
    readonly goalId: string;
    readonly targetId: string;
    readonly roundId: string | null;
    readonly agent: DecidingAgent;
    readonly kind: DecidedKind;
    readonly subjectId: string;
    readonly intentId: string | null;
    readonly decision: WaitingDecision;
    readonly reason: string;
    readonly answer?: string | undefined;
    readonly callerScope?: string | undefined;
    readonly operationId?: string | undefined;
    readonly at: number;
  }) =>
    sql`INSERT INTO waiting_decisions (id, goal_id, target_id, round_id, agent, kind,
          subject_id, intent_id, decision, reason, answer, caller_scope, operation_id,
          decided_at)
        VALUES (${newDecisionId()}, ${input.goalId}, ${input.targetId}, ${input.roundId},
          ${input.agent}, ${input.kind}, ${input.subjectId}, ${input.intentId},
          ${input.decision}, ${input.reason}, ${input.answer ?? null},
          ${input.callerScope ?? null}, ${input.operationId ?? null}, ${input.at})`.pipe(
      inTx,
      Effect.asVoid,
    );

  /** The decision an operation of this caller already made, for its retry. */
  const decisionByOperation = (callerScope: string, operationId: string) =>
    sql<{
      subject_id: string;
      decision: WaitingDecision;
      reason: string;
      answer: string | null;
    }>`SELECT subject_id, decision, reason, answer FROM waiting_decisions
        WHERE caller_scope = ${callerScope} AND operation_id = ${operationId}`.pipe(
      inTx,
      Effect.map((rows) => rows[0]),
    );

  /** The newest decision about a subject that no other replaced. */
  const lastDecisionOn = (goalId: string, subjectId: string) =>
    sql<{
      id: string;
      kind: DecidedKind;
      agent: DecidingAgent;
      round_id: string | null;
      decision: WaitingDecision;
      intent_id: string | null;
      decided_at: number;
      overruled_at: number | null;
    }>`SELECT id, kind, agent, round_id, decision, intent_id, decided_at, overruled_at
        FROM waiting_decisions
        WHERE goal_id = ${goalId} AND subject_id = ${subjectId} AND replaced_at IS NULL
        ORDER BY decided_at DESC, rowid DESC LIMIT 1`.pipe(
      inTx,
      Effect.map((rows) => rows[0]),
    );

  /** Whether an item the agents decided before is on the operator's own list now. */
  const leftToOperator = (goalId: string, subjectId: string) =>
    sql<{
      waiting: string;
    }>`SELECT ${sql.literal(needsYouSql("goals.id"))} AS waiting
        FROM goals WHERE goals.id = ${goalId}`.pipe(
      inTx,
      Effect.map((rows) =>
        (
          JSON.parse(rows[0]?.waiting ?? "[]") as readonly {
            readonly subjectId: string;
          }[]
        ).some((row) => row.subjectId === subjectId),
      ),
    );

  /** Marks a decision as replaced by a later one of its round's fallback. */
  const replaceDecision = (decisionId: string, at: number) =>
    sql`UPDATE waiting_decisions SET replaced_at = ${at}
        WHERE id = ${decisionId}`.pipe(inTx, Effect.asVoid);

  /** What was decided for the operator on a goal, newest first; one that was replaced is left
   *  out. */
  const decisionsOf = (goalId: string) =>
    sql<{
      id: string;
      kind: DecidedKind;
      subject_id: string;
      intent_id: string | null;
      about: string | null;
      decision: WaitingDecision;
      reason: string;
      answer: string | null;
      agent: DecidingAgent;
      round_id: string | null;
      round_number: number | null;
      decided_at: number;
      overruled_at: number | null;
      overruled_by: string | null;
      subject_state: string | null;
    }>`SELECT made.id AS id, made.kind AS kind, made.subject_id AS subject_id,
          made.intent_id AS intent_id, made.decision AS decision, made.reason AS reason,
          made.answer AS answer, made.agent AS agent, made.round_id AS round_id,
          made.decided_at AS decided_at, made.overruled_at AS overruled_at,
          made.overruled_by AS overruled_by,
          CASE made.kind
            WHEN 'planner_question' THEN (SELECT question FROM planner_questions
              WHERE planner_questions.id = made.subject_id)
            WHEN 'constraint' THEN (SELECT rule FROM constraints
              WHERE constraints.id = made.subject_id)
            WHEN 'triage_pending' THEN (SELECT tested_claim FROM observation_triage
              WHERE observation_triage.id = made.subject_id)
            WHEN 'report_waiting' THEN (SELECT claim FROM report_submissions
              WHERE report_submissions.id = made.subject_id)
            ELSE (SELECT question FROM intents WHERE intents.id = made.subject_id)
          END AS about,
          CASE made.kind
            WHEN 'planner_question' THEN (SELECT state FROM planner_questions
              WHERE planner_questions.id = made.subject_id)
            WHEN 'constraint' THEN (SELECT status FROM constraints
              WHERE constraints.id = made.subject_id)
            WHEN 'triage_pending' THEN (SELECT status FROM observation_triage
              WHERE observation_triage.id = made.subject_id)
            WHEN 'report_waiting' THEN (SELECT state FROM report_submissions
              WHERE report_submissions.id = made.subject_id)
            ELSE (SELECT status FROM intents WHERE intents.id = made.subject_id)
          END AS subject_state,
          (SELECT COUNT(*) FROM planner_rounds AS earlier, planner_rounds AS decider
            WHERE decider.id = made.round_id AND earlier.goal_id = made.goal_id
              AND (earlier.started_at < decider.started_at
                   OR (earlier.started_at = decider.started_at
                       AND earlier.id <= decider.id))) AS round_number
        FROM waiting_decisions AS made
        WHERE made.goal_id = ${goalId} AND made.replaced_at IS NULL
        ORDER BY made.decided_at DESC, made.rowid DESC`.pipe(
      query,
      Effect.map((rows) =>
        rows.map((row): StoredDecision => ({
          decisionId: row.id,
          kind: row.kind,
          subjectId: row.subject_id,
          intentId: row.intent_id,
          about: row.about ?? "(deleted since)",
          decision: row.decision,
          reason: row.reason,
          answer: row.answer,
          agent: row.agent,
          roundId: row.round_id,
          roundNumber: row.round_id === null ? null : Number(row.round_number),
          decidedAt: Number(row.decided_at),
          overruledAt:
            row.overruled_at === null ? null : Number(row.overruled_at),
          overruledBy: row.overruled_by,
          subjectState: row.subject_state,
        })),
      ),
    );

  /**
   * Marks a positive, or a report, bit could not check as unchecked, with bit's decision
   * beside it (round yolo1). Only while its goal is in YOLO mode and it still waits with no
   * check running; answers its intent, for the chain to be driven on, else `undefined`.
   */
  const markUnchecked = Effect.fn("YoloStore.markUnchecked")(function* (
    what: {
      readonly kind: "triage_pending" | "report_waiting";
      readonly id: string;
    },
    reason: string,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const inYolo = sql.literal(inYoloSql("intents.goal_id"));
        const marked = (yield* (
          what.kind === "triage_pending"
            ? sql<{
                intent_id: string;
                target_id: string;
              }>`UPDATE observation_triage
                SET unchecked_at = ${now}
                WHERE id = ${what.id} AND status = 'pending' AND unchecked_at IS NULL
                  AND NOT EXISTS (SELECT 1 FROM triage_runs
                    WHERE triage_runs.triage_id = observation_triage.id
                      AND triage_runs.ended_at IS NULL)
                  AND intent_id IN (SELECT id FROM intents WHERE ${inYolo})
                RETURNING intent_id, target_id`
            : sql<{
                intent_id: string;
                target_id: string;
              }>`UPDATE report_submissions
                SET unchecked_at = ${now}
                WHERE id = ${what.id} AND state = 'review_failed'
                  AND unchecked_at IS NULL
                  AND intent_id IN (SELECT id FROM intents WHERE ${inYolo})
                RETURNING intent_id, target_id`
        ).pipe(inTx))[0];
        if (marked === undefined) return undefined;
        const goal = (yield* sql<{
          goal_id: string;
        }>`SELECT goal_id FROM intents
            WHERE id = ${marked.intent_id}`.pipe(inTx))[0];
        if (goal === undefined) return undefined;
        yield* recordDecision({
          goalId: goal.goal_id,
          targetId: marked.target_id,
          roundId: null,
          agent: "bit",
          kind: what.kind,
          subjectId: what.id,
          intentId: marked.intent_id,
          decision: "unchecked",
          reason,
          at: now,
        });
        yield* event({
          kind:
            what.kind === "triage_pending"
              ? "observation.triage.unchecked"
              : "report.unchecked",
          targetId: marked.target_id,
          callerScope: null,
          intentId: marked.intent_id,
          attemptId: null,
          operation: "mark_unchecked",
          operationId: null,
          subjectId: what.id,
          payload: { goalId: goal.goal_id, intentId: marked.intent_id, reason },
          recordedAt: now,
        });
        return { intentId: marked.intent_id, goalId: goal.goal_id };
      }),
    );
  });

  /* ── The goal agent's question ─────────────────────────────────────────── */

  const requestById = (requestId: string) =>
    sql<RequestRow>`SELECT * FROM yolo_requests WHERE id = ${requestId}`.pipe(
      query,
      Effect.map((rows) =>
        rows[0] === undefined ? undefined : toRequest(rows[0]),
      ),
    );

  /** Records that the goal agent asks. One question a chat stands at a time. */
  const openYoloRequest = Effect.fn("YoloStore.openYoloRequest")(function* (
    writer: {
      readonly targetId: string;
      readonly goalId: string;
      readonly goalSessionId: string;
      readonly callerScope: string;
    },
    input: {
      readonly requestId: string;
      readonly operationId: string;
      readonly summary: string;
    },
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const prior = (yield* sql<RequestRow>`SELECT * FROM yolo_requests
            WHERE caller_scope = ${writer.callerScope}
              AND operation_id = ${input.operationId}`.pipe(inTx))[0];
        if (prior !== undefined) {
          if (prior.summary !== input.summary)
            return yield* new YoloWriteRefused({
              reason: "conflict",
              detail:
                "this operation_id already asked with another summary; use a new operation_id for a new question",
            });
          return { request: toRequest(prior), replayed: true };
        }
        const goal = (yield* sql<{ status: string }>`SELECT status FROM goals
            WHERE id = ${writer.goalId} AND target_id = ${writer.targetId}`.pipe(
          inTx,
        ))[0];
        if (goal?.status !== "running" && goal?.status !== "paused")
          return yield* new YoloWriteRefused({
            reason: "goal_ended",
            detail:
              "this goal has ended, so there is nothing to turn YOLO mode on for. Nothing was asked.",
          });
        if ((yield* yoloOf(writer.goalId)) !== undefined)
          return yield* new YoloWriteRefused({
            reason: "already_on",
            detail:
              "YOLO mode is already on for this goal, so nothing was asked. Tell the operator so.",
          });
        const open = (yield* sql<{ id: string }>`SELECT id FROM yolo_requests
            WHERE goal_session_id = ${writer.goalSessionId}
              AND state = 'pending'`.pipe(inTx))[0];
        if (open !== undefined)
          return yield* new YoloWriteRefused({
            reason: "request_open",
            detail:
              "your earlier question is still in front of the operator, so it was not asked again. Wait for their answer.",
          });
        const now = yield* Clock.currentTimeMillis;
        yield* sql`INSERT INTO yolo_requests (id, goal_id, target_id, goal_session_id,
              caller_scope, operation_id, summary, requested_at)
            VALUES (${input.requestId}, ${writer.goalId}, ${writer.targetId},
              ${writer.goalSessionId}, ${writer.callerScope}, ${input.operationId},
              ${input.summary}, ${now})`.pipe(inTx);
        yield* event({
          kind: "goal.yolo_requested",
          targetId: writer.targetId,
          callerScope: writer.callerScope,
          intentId: null,
          attemptId: null,
          operation: "request_yolo_mode",
          operationId: input.operationId,
          subjectId: writer.goalId,
          payload: { goalId: writer.goalId, requestId: input.requestId },
          recordedAt: now,
        });
        const written = (yield* sql<RequestRow>`SELECT * FROM yolo_requests
            WHERE id = ${input.requestId}`.pipe(inTx))[0];
        return {
          request: toRequest(written as RequestRow),
          replayed: false,
        };
      }),
    );
  });

  /** Settles a pending request once; `undefined` when it was settled before. */
  const settleYoloRequest = (
    requestId: string,
    state: Exclude<YoloRequestState, "pending">,
    outcome: string | null,
  ) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const rows = yield* sql<RequestRow>`UPDATE yolo_requests
          SET state = ${state}, outcome = ${outcome}, settled_at = ${now}
          WHERE id = ${requestId} AND state = 'pending'
          RETURNING *`.pipe(query);
      return rows[0] === undefined ? undefined : toRequest(rows[0]);
    });

  /** The requests still open: a server that starts withdraws them. */
  const pendingYoloRequests = sql<RequestRow>`SELECT * FROM yolo_requests
      WHERE state = 'pending' ORDER BY requested_at, id`.pipe(
    query,
    Effect.map((rows) => rows.map(toRequest)),
  );

  /** A chat's open request, or `undefined`. */
  const openRequestOf = (goalSessionId: string) =>
    sql<RequestRow>`SELECT * FROM yolo_requests
        WHERE goal_session_id = ${goalSessionId} AND state = 'pending'`.pipe(
      query,
      Effect.map((rows) =>
        rows[0] === undefined ? undefined : toRequest(rows[0]),
      ),
    );

  /** Settled requests whose agent was not told yet: what a server that starts still owes. */
  const untoldYoloRequests = sql<RequestRow>`SELECT * FROM yolo_requests
      WHERE state <> 'pending' AND told_at IS NULL ORDER BY settled_at, id`.pipe(
    query,
    Effect.map((rows) => rows.map(toRequest)),
  );

  const markYoloRequestTold = (requestId: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* sql`UPDATE yolo_requests SET told_at = ${now}
          WHERE id = ${requestId} AND told_at IS NULL`.pipe(query);
    });

  return {
    yoloOf,
    goalsInYolo,
    yoloRoundDue,
    turnOnYolo,
    turnOffYolo,
    waitingItems,
    recordDecision,
    decisionByOperation,
    lastDecisionOn,
    leftToOperator,
    replaceDecision,
    decisionsOf,
    markUnchecked,
    requestById,
    openYoloRequest,
    settleYoloRequest,
    pendingYoloRequests,
    openRequestOf,
    untoldYoloRequests,
    markYoloRequestTold,
  };
});

export type YoloOperations = Effect.Success<
  ReturnType<typeof makeYoloOperations>
>;

/** Whether a kind is one the main agent decides. */
export const plannerDecides = (kind: string): kind is PlannerDecides =>
  PLANNER_DECIDES.some((each) => each === kind);
