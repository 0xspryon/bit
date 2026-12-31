/**
 * Who paused a goal, and why (round savepause1, migration `0070`).
 *
 * A goal is paused by the operator, or by an agent that plans it: a round's main agent, its
 * fallback or its butler, with `pause_goal`. That is an **end of the round**, so it is
 * recorded like any other (`planner_rounds.disposition = 'goal_paused'`, or held on the
 * stage in a round with a fallback) and takes effect when the round is over:
 * `store.ts`' `settleRound` pauses the goal in the transaction that settles the round, on the
 * path the operator's Pause takes.
 *
 * `goal_pauses` keeps one row a pause, closed by its Resume. From it come what the pages show
 * of an agent's pause, and what the next round is told: that the goal was paused, by whom,
 * why and when, and that the operator resumed it.
 */
import type { GoalPauser, PausingAgent } from "@bit/contracts";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { REFUSED_ATTEMPT_SQL } from "./refused";
import { DatabaseError, asDatabaseError } from "./sql";

/**
 * Who pauses a goal: the operator, an agent of one of its rounds, or bit, when two rounds in
 * a row were stopped in YOLO mode (round yolo1). `roundId` is then the last of the two.
 */
export type PausedBy =
  | { readonly _tag: "operator" }
  | {
      readonly _tag: "planner";
      readonly roundId: string;
      readonly agent: PausingAgent;
      readonly reason: string;
      readonly constraintId: string | null;
    }
  | {
      readonly _tag: "bit";
      readonly roundId: string;
      readonly reason: string;
    };

/** One pause, as a round that starts after it is told. */
export interface StoredPause {
  readonly pausedAt: number;
  readonly resumedAt: number | null;
  /** Null when the operator paused it. */
  readonly planner: {
    readonly roundId: string;
    readonly agent: GoalPauser;
    readonly reason: string;
    readonly constraint: {
      readonly constraintId: string;
      readonly rule: string;
    } | null;
  } | null;
}

/** One attempt an approved constraint ended (`constraint_prohibited`), for the next round. */
export interface ConstraintStop {
  readonly attemptId: string;
  readonly intentId: string;
  readonly constraintId: string;
  readonly rule: string;
  /** Its worker's reason, in its own words. */
  readonly reason: string;
  readonly endedAt: number;
}

/** Why a planner's pause was not recorded. */
export class GoalPauseRefused extends Schema.TaggedError<GoalPauseRefused>()(
  "GoalPauseRefused",
  {
    reason: Schema.Literals([
      "reason_missing",
      "too_long",
      "unknown_constraint",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

/** How long a pause's reason may be: it is read in a list, by an operator in a hurry. */
export const PAUSE_REASON_MAX = 1000;

interface PauseRow {
  readonly paused_at: number;
  readonly paused_by: "operator" | "planner" | "bit";
  readonly round_id: string | null;
  readonly agent: PausingAgent | null;
  readonly reason: string | null;
  readonly constraint_id: string | null;
  readonly constraint_rule: string | null;
  readonly resumed_at: number | null;
}

const toPause = (row: PauseRow): StoredPause => ({
  pausedAt: row.paused_at,
  resumedAt: row.resumed_at,
  planner:
    row.paused_by === "operator" || row.round_id === null || row.reason === null
      ? null
      : {
          roundId: row.round_id,
          agent: row.agent ?? "bit",
          reason: row.reason,
          constraint:
            row.constraint_id === null || row.constraint_rule === null
              ? null
              : { constraintId: row.constraint_id, rule: row.constraint_rule },
        },
});

export const makeGoalPauseOperations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const query = Effect.mapError(asDatabaseError("query"));
  const inTx = Effect.mapError(asDatabaseError("transaction"));

  /** An approved constraint's rule; `undefined` for one the target does not have. */
  const approvedRule = (targetId: string, constraintId: string) =>
    sql<{ rule: string }>`SELECT rule FROM constraints
        WHERE id = ${constraintId} AND target_id = ${targetId}
          AND status = 'approved'`.pipe(
      inTx,
      Effect.map((rows) => rows[0]?.rule),
    );

  /**
   * The words of a pause, checked, before anything is recorded: a reason for the operator,
   * and a constraint that exists. In the caller's transaction.
   */
  const checkedPause = (
    targetId: string,
    input: { readonly reason: string; readonly constraintId: string | null },
  ) =>
    Effect.gen(function* () {
      const reason = input.reason.trim();
      if (reason === "")
        return yield* new GoalPauseRefused({
          reason: "reason_missing",
          detail:
            "the pause was NOT recorded: reason is empty. Say what is wrong and what the operator needs to do before they resume the goal.",
        });
      if (reason.length > PAUSE_REASON_MAX)
        return yield* new GoalPauseRefused({
          reason: "too_long",
          detail: `the pause was NOT recorded: the reason has ${String(reason.length)} characters, and ${String(PAUSE_REASON_MAX)} fit. Say in two or three sentences what is wrong and what the operator needs to do, and call pause_goal again.`,
        });
      if (
        input.constraintId !== null &&
        (yield* approvedRule(targetId, input.constraintId)) === undefined
      )
        return yield* new GoalPauseRefused({
          reason: "unknown_constraint",
          detail: `the pause was NOT recorded: this target has no approved constraint ${input.constraintId}. read_constraints lists them with their ids. When no constraint asks for the pause, call pause_goal again without constraint_id.`,
        });
      return { reason, constraintId: input.constraintId };
    });

  /** Records that a goal was paused. In the transaction that changes its status. */
  const recordPause = (
    goalId: string,
    targetId: string,
    by: PausedBy,
    at: number,
  ) =>
    Effect.gen(function* () {
      const own = by._tag === "operator" ? null : by;
      const planner = by._tag === "planner" ? by : null;
      const constraintId = planner?.constraintId ?? null;
      // Its rule as it stands now; one deleted since the round named it is left out.
      const rule =
        constraintId === null
          ? undefined
          : yield* approvedRule(targetId, constraintId);
      yield* sql`INSERT INTO goal_pauses (goal_id, number, paused_at, paused_by,
            round_id, agent, reason, constraint_id, constraint_rule)
          VALUES (${goalId},
            (SELECT COALESCE(MAX(number), 0) + 1 FROM goal_pauses WHERE goal_id = ${goalId}),
            ${at}, ${by._tag}, ${own?.roundId ?? null}, ${planner?.agent ?? null},
            ${own?.reason ?? null},
            ${rule === undefined ? null : constraintId}, ${rule ?? null})`.pipe(
        inTx,
      );
    });

  /** Closes the pause a goal is in, when the operator resumes it. In the caller's transaction. */
  const recordResume = (goalId: string, at: number) =>
    sql`UPDATE goal_pauses SET resumed_at = ${at}
        WHERE goal_id = ${goalId} AND resumed_at IS NULL`.pipe(
      inTx,
      Effect.asVoid,
    );

  /** The pauses the operator ended since `from`, oldest first. */
  const pausesResumedSince = (goalId: string, from: number) =>
    sql<PauseRow>`SELECT * FROM goal_pauses
        WHERE goal_id = ${goalId} AND resumed_at IS NOT NULL
          AND resumed_at >= ${from}
        ORDER BY number`.pipe(
      query,
      Effect.map((rows) => rows.map(toPause)),
    );

  /** When the operator last resumed the goal, or `undefined` when it was never paused. */
  const lastResumedAt = (goalId: string) =>
    sql<{ at: number | null }>`SELECT MAX(resumed_at) AS at FROM goal_pauses
        WHERE goal_id = ${goalId}`.pipe(
      query,
      Effect.map((rows) => rows[0]?.at ?? undefined),
    );

  /** The pause a goal is in now, or `undefined`. */
  const openPause = (goalId: string) =>
    sql<PauseRow>`SELECT goal_pauses.* FROM goal_pauses
        INNER JOIN goals ON goals.id = goal_pauses.goal_id
        WHERE goal_id = ${goalId} AND resumed_at IS NULL
          AND goals.status = 'paused'`.pipe(
      query,
      Effect.map((rows) => {
        const row = rows[0];
        return row === undefined ? undefined : toPause(row);
      }),
    );

  /**
   * The attempts of a goal a constraint ended since `from`, oldest first: what says in the
   * next round's briefing that the case a constraint names has come up. Not one whose worker
   * named a rule for what its model refused (round workerfb1).
   */
  const constraintStopsSince = (goalId: string, from: number) =>
    sql<{
      attempt_id: string;
      intent_id: string;
      constraint_id: string;
      rule: string;
      reason: string | null;
      end_at: number;
    }>`SELECT attempts.id AS attempt_id, attempts.intent_id AS intent_id,
          constraints.id AS constraint_id, constraints.rule AS rule,
          attempts.end_reason AS reason, attempts.end_at AS end_at
        FROM attempts
        INNER JOIN intents ON intents.id = attempts.intent_id
        INNER JOIN constraints ON constraints.id = attempts.end_constraint_id
        WHERE intents.goal_id = ${goalId} AND attempts.end_at >= ${from}
          AND constraints.status = 'approved'
          AND NOT ${sql.literal(REFUSED_ATTEMPT_SQL("attempts.id"))}
        ORDER BY attempts.end_at, attempts.id`.pipe(
      query,
      Effect.map((rows) =>
        rows.map((row): ConstraintStop => ({
          attemptId: row.attempt_id,
          intentId: row.intent_id,
          constraintId: row.constraint_id,
          rule: row.rule,
          reason: row.reason ?? "",
          endedAt: Number(row.end_at),
        })),
      ),
    );

  return {
    checkedPause,
    recordPause,
    recordResume,
    pausesResumedSince,
    lastResumedAt,
    openPause,
    constraintStopsSince,
  };
});

export type GoalPauseOperations = Effect.Success<
  typeof makeGoalPauseOperations
>;
export type GoalPauseError = DatabaseError;
