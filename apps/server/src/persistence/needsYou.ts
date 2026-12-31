/**
 * What waits on the operator, said once (round intentgroups).
 *
 * One row is **one thing to decide**: its kind, its goal, its intent when it is about one,
 * the row it is about, and since when. Everything that says "Needs you" comes from these
 * rows: a goal's count (`goalAttention`), each intent's own (`IntentView.needsYou`), Agent
 * sessions. A list over the whole target is `StoredGoal.needsYou` of its goals.
 *
 * What makes a row, by the goal it is under:
 *
 * - on a **running or paused** goal: a proposed intent (since it was created), a planner
 *   question, a critical action, an unfinished intent whose newest attempt's outcome is
 *   unknown (since that attempt ended);
 * - on a **running** goal with Plan automatically on: an Open intent its chain left to the
 *   operator, which the loop does not start again. One whose outcome is unknown is that row
 *   and not a second one: Run settles both;
 * - on a **running** goal: its newest round, when a safety filter stopped it (round
 *   fallback1). The next round takes the row away;
 * - on a **paused** goal: the pause itself, when an agent that plans it made it (round
 *   savepause1). Resume takes the row away;
 * - on a goal in **any** state: a side-quest still proposed, a positive whose triage is
 *   pending, a report whose review failed. The server takes the decision on those after the
 *   goal has ended too (a side-quest's is Decline alone).
 *
 * A triage still running — a first check, or a Re-triage of a pending one — and a report
 * still under review are bit's, and make no row.
 *
 * **While the goal is in YOLO mode** (round yolo1) the kinds of `DECIDED_IN_YOLO` make no row
 * here: its agents and bit decide them, and {@link yoloWaitingSql} lists those of the main
 * agent. An item the operator decided anew stays theirs ({@link TAKEN_BACK}), so when it waits
 * again it is a row here and never on that list. The same for an intent whose last workers
 * recorded nothing, one after the other ({@link GOT_NOWHERE}): resuming it once more would
 * end the same way, round after round, with nobody told. A positive or a report bit gave up checking
 * (`unchecked_at`) holds nothing back and makes no row, YOLO or not.
 */
import { NeedsYouKind, PLANNER_DECIDES } from "@bit/contracts";
import { Schema } from "effect";

import {
  CHAIN_LEFT_OPEN_KINDS,
  LEAVE_KINDS,
  RESUME_QUEUED_KIND,
} from "./goalLoopStore";
import { inYoloSql } from "./inYolo";
import { INTENT_WORKER_PARKED_SQL } from "./parked";
import { REFUSED_OBSERVATION_SQL } from "./refused";

/** One thing the operator has to decide, as the store reads it. */
export const StoredNeedsYou = Schema.Struct({
  kind: NeedsYouKind,
  /** The question, the action, the round, the triage, the report, or the intent itself.
   *  For a pause, the round that made it. */
  subjectId: Schema.String,
  /** Null for a planner question, a critical action, a round and a pause. */
  intentId: Schema.NullOr(Schema.String),
  since: Schema.Finite,
});
export type StoredNeedsYou = typeof StoredNeedsYou.Type;

const quoted = (words: readonly string[]): string =>
  words.map((word) => `'${word}'`).join(", ");

const NEWEST_ATTEMPT = `(SELECT latest.id FROM attempts AS latest
    WHERE latest.intent_id = intents.id
    ORDER BY latest.started_at DESC, latest.id DESC LIMIT 1)`;

/** What last put an intent where it is: the newest of {@link LEAVE_KINDS}' events. */
const LAST_LEFT = `(SELECT leave.kind FROM events AS leave
    WHERE leave.subject_id = intents.id AND leave.kind IN (${quoted(LEAVE_KINDS)})
    ORDER BY leave.sequence DESC LIMIT 1)`;

const OUTCOME_UNKNOWN = `intents.status IN ('open', 'claimed')
    AND NOT ${INTENT_WORKER_PARKED_SQL}
    AND COALESCE(${LAST_LEFT}, '') <> '${RESUME_QUEUED_KIND}'
    AND EXISTS (SELECT 1 FROM attempts AS newest
      WHERE newest.id = ${NEWEST_ATTEMPT} AND newest.status = 'uncertain')`;

/** The kinds YOLO mode decides: the main agent's, and bit's own two. */
const DECIDED_IN_YOLO = [
  ...PLANNER_DECIDES,
  "triage_pending",
  "report_waiting",
];

/** An item the operator decided anew after an agent had: no agent decides it again. */
const TAKEN_BACK = `EXISTS (SELECT 1 FROM waiting_decisions
    WHERE waiting_decisions.subject_id = waits.subject_id
      AND waiting_decisions.kind = waits.kind
      AND waiting_decisions.overruled_at IS NOT NULL)`;

/** How many workers in a row may leave an intent with nothing recorded before it is the
 *  operator's, YOLO mode or not. */
export const FRUITLESS_WORKERS_MAX = 3;

/**
 * How many of an intent's newest workers in a row recorded no observation that counts: a
 * refused worker's are no answer (round workerfb1), so it is one of them.
 */
export const fruitlessWorkersSql = (intentId: string): string =>
  `(SELECT COUNT(*) FROM attempts AS tried
    WHERE tried.intent_id = ${intentId}
      AND tried.started_at > COALESCE((SELECT MAX(got.started_at) FROM attempts AS got
        WHERE got.intent_id = ${intentId} AND EXISTS (SELECT 1 FROM observations
          WHERE observations.attempt_id = got.id
            AND NOT ${REFUSED_OBSERVATION_SQL("observations")})), -1))`;

/** An intent that worker after worker left with nothing recorded. */
const GOT_NOWHERE = `(waits.kind IN ('paused_for_you', 'outcome_unknown')
    AND ${fruitlessWorkersSql("waits.subject_id")} >= ${String(FRUITLESS_WORKERS_MAX)})`;

/** What waits for the operator in YOLO mode too, of the kinds its agents decide. */
const OPERATORS_ALONE = `(${TAKEN_BACK} OR ${GOT_NOWHERE})`;

/**
 * A goal's rows as a JSON array, for a `SELECT` list: `goal` is the outer statement's own
 * column holding the goal's id. A constant of this code, never a value.
 */
export const needsYouSql = (goal: string): string =>
  rowsSql(
    goal,
    `NOT (waits.kind IN (${quoted(DECIDED_IN_YOLO)}) AND ${inYoloSql(goal)}
       AND NOT ${OPERATORS_ALONE})`,
  );

/**
 * What waits in a goal and its main agent decides, while it is in YOLO mode: the rows
 * {@link needsYouSql} leaves out, but for bit's own. An unknown outcome whose worker's claim
 * is still being let go is not there yet: only an open intent can be resumed.
 */
export const yoloWaitingSql = (goal: string): string =>
  rowsSql(
    goal,
    `waits.kind IN (${quoted(PLANNER_DECIDES)}) AND ${inYoloSql(goal)}
       AND NOT ${OPERATORS_ALONE}
       AND NOT (waits.kind = 'outcome_unknown' AND EXISTS (SELECT 1 FROM intents AS held
         WHERE held.id = waits.subject_id AND held.status = 'claimed'))`,
  );

const rowsSql = (goal: string, which: string): string => `(
  SELECT json_group_array(json_object('kind', kind, 'subjectId', subject_id,
           'intentId', intent_id, 'since', since))
  FROM (
    SELECT CASE WHEN json_extract(intents.promotion, '$.approvalBy') = 'side_quest'
             THEN 'side_quest' ELSE 'approval' END AS kind,
           intents.id AS subject_id, intents.id AS intent_id,
           intents.created_at AS since
      FROM intents INNER JOIN goals AS g ON g.id = intents.goal_id
     WHERE intents.goal_id = ${goal} AND intents.status = 'proposed'
       AND (g.status IN ('running', 'paused')
            OR json_extract(intents.promotion, '$.approvalBy') = 'side_quest')
    UNION ALL
    SELECT 'triage_pending', observation_triage.id, intents.id,
           observation_triage.updated_at
      FROM observation_triage
      INNER JOIN intents ON intents.id = observation_triage.intent_id
     WHERE intents.goal_id = ${goal} AND observation_triage.status = 'pending'
       AND observation_triage.unchecked_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM triage_runs
         WHERE triage_runs.triage_id = observation_triage.id
           AND triage_runs.ended_at IS NULL)
    UNION ALL
    SELECT 'report_waiting', report_submissions.id, report_submissions.intent_id,
           report_submissions.updated_at
      FROM report_submissions
     WHERE report_submissions.goal_id = ${goal}
       AND report_submissions.state = 'review_failed'
       AND report_submissions.unchecked_at IS NULL
    UNION ALL
    SELECT 'outcome_unknown', intents.id, intents.id,
           (SELECT COALESCE(attempts.ended_at, attempts.started_at) FROM attempts
             WHERE attempts.id = ${NEWEST_ATTEMPT})
      FROM intents INNER JOIN goals AS g ON g.id = intents.goal_id
     WHERE intents.goal_id = ${goal} AND g.status IN ('running', 'paused')
       AND ${OUTCOME_UNKNOWN}
    UNION ALL
    SELECT 'paused_for_you', intents.id, intents.id, events.recorded_at
      FROM intents INNER JOIN goals AS g ON g.id = intents.goal_id
      INNER JOIN events ON events.sequence = (
        SELECT leave.sequence FROM events AS leave
         WHERE leave.subject_id = intents.id AND leave.kind IN (${quoted(LEAVE_KINDS)})
         ORDER BY leave.sequence DESC LIMIT 1)
     WHERE intents.goal_id = ${goal} AND intents.status = 'open'
       AND g.status = 'running'
       AND (json_extract(g.settings, '$.planAutomatically') = 1 OR ${inYoloSql(goal)})
       AND events.kind IN (${quoted(CHAIN_LEFT_OPEN_KINDS)})
       AND NOT (${OUTCOME_UNKNOWN})
    UNION ALL
    SELECT 'planner_question', planner_questions.id, NULL, planner_questions.asked_at
      FROM planner_questions INNER JOIN goals AS g ON g.id = planner_questions.goal_id
     WHERE planner_questions.goal_id = ${goal} AND planner_questions.state = 'open'
       AND g.status IN ('running', 'paused')
    UNION ALL
    SELECT 'critical_action', goal_critical_actions.id, NULL,
           goal_critical_actions.requested_at
      FROM goal_critical_actions
      INNER JOIN goals AS g ON g.id = goal_critical_actions.goal_id
     WHERE goal_critical_actions.goal_id = ${goal}
       AND goal_critical_actions.state = 'pending'
       AND g.status IN ('running', 'paused')
    UNION ALL
    SELECT 'round_stopped', planner_rounds.id, NULL, planner_rounds.ended_at
      FROM planner_rounds INNER JOIN goals AS g ON g.id = planner_rounds.goal_id
     WHERE g.id = ${goal} AND g.status = 'running'
       AND planner_rounds.stopped IS NOT NULL
       AND planner_rounds.id = (SELECT newest.id FROM planner_rounds AS newest
         WHERE newest.goal_id = g.id
         ORDER BY newest.started_at DESC, newest.id DESC LIMIT 1)
    UNION ALL
    SELECT 'goal_paused', goal_pauses.round_id, NULL, goal_pauses.paused_at
      FROM goal_pauses INNER JOIN goals AS g ON g.id = goal_pauses.goal_id
     WHERE g.id = ${goal} AND g.status = 'paused'
       AND goal_pauses.resumed_at IS NULL AND goal_pauses.paused_by <> 'operator'
  ) AS waits WHERE ${which})`;

/** The column {@link needsYouSql} answers. */
export const NeedsYouColumn = Schema.fromJsonString(
  Schema.Array(StoredNeedsYou),
);
