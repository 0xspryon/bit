/**
 * Goal links (surface tree ST4): which goals' observations a goal reads as its own
 * (`goal_reads`, migration 0047). The contract's note (`contracts/goalReads.ts`) says what
 * a link means; this file holds the rows and the one question every read asks —
 * {@link GoalReadsOperations.readableGoals}: the goal itself, then the goals it reads.
 *
 * **Direct only.** A reads-from list is not followed further: if B reads A and A reads C, B
 * reads A's observations and not C's. That is the whole of the rule, and it is here.
 *
 * **Same target.** Each target has its own database, so a goal of another target has no row
 * here; a link to one is refused as `other_target` by that absence.
 */
import type { GoalLinkView, GoalReadsView, GoalStatus } from "@bit/contracts";
import { Clock, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { DatabaseError, asDatabaseError } from "./sql";

/** A link write this store declined; nothing changed. */
export class GoalLinkWriteRefused extends Schema.TaggedError<GoalLinkWriteRefused>()(
  "GoalLinkWriteRefused",
  {
    reason: Schema.Literals([
      "unknown_goal",
      "self",
      "other_target",
      "duplicate",
      "not_linked",
      "reader_ended",
    ]),
    goalId: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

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

const failure =
  (operation: "query" | "transaction") =>
  (error: unknown): DatabaseError =>
    error instanceof DatabaseError
      ? error
      : asDatabaseError(operation)(error as never);

interface GoalRow {
  readonly id: string;
  readonly target_id: string;
  readonly title: string;
  readonly status: string;
}

const linkOf = (row: GoalRow): GoalLinkView => ({
  goalId: row.id,
  title: row.title,
  status: row.status as GoalStatus,
});

export const makeGoalReadsOperations = Effect.fnUntraced(function* (deps: {
  readonly appendEvent: AppendEvent;
}) {
  const sql = yield* SqlClient.SqlClient;

  const goalRow = (goalId: string) =>
    sql<GoalRow>`SELECT id, target_id, title, status FROM goals WHERE id = ${goalId}`.pipe(
      Effect.map((rows) => rows[0]),
    );

  /**
   * The goals whose observations `goalId` reads, itself first, then the goals it links to in
   * the order they were linked. Never followed further than one link.
   */
  const readableGoals = (goalId: string) =>
    sql<{ source_goal_id: string }>`SELECT source_goal_id FROM goal_reads
        WHERE reader_goal_id = ${goalId}
        ORDER BY created_at, source_goal_id`.pipe(
      Effect.map((rows): readonly string[] => [
        goalId,
        ...rows.map((row) => row.source_goal_id),
      ]),
      Effect.mapError(failure("query")),
    );

  /** One goal's Reads from: undefined when the goal is not this target's. */
  const goalReads = Effect.fn("GoalReads.goalReads")(function* (
    targetId: string,
    goalId: string,
  ) {
    return yield* Effect.gen(function* () {
      const goal = yield* goalRow(goalId);
      if (goal === undefined || goal.target_id !== targetId) return undefined;
      const from =
        yield* sql<GoalRow>`SELECT g.id AS id, g.target_id AS target_id,
            g.title AS title, g.status AS status
          FROM goal_reads AS r JOIN goals AS g ON g.id = r.source_goal_id
          WHERE r.reader_goal_id = ${goalId}
          ORDER BY r.created_at, g.id`;
      const by =
        yield* sql<GoalRow>`SELECT g.id AS id, g.target_id AS target_id,
            g.title AS title, g.status AS status
          FROM goal_reads AS r JOIN goals AS g ON g.id = r.reader_goal_id
          WHERE r.source_goal_id = ${goalId}
          ORDER BY r.created_at, g.id`;
      const all =
        yield* sql<GoalRow>`SELECT id, target_id, title, status FROM goals
          WHERE target_id = ${targetId} AND id <> ${goalId}
          ORDER BY created_at DESC, id DESC`;
      const linked = new Set(from.map((row) => row.id));
      return {
        goalId,
        readsFrom: from.map(linkOf),
        readBy: by.map(linkOf),
        others: all.filter((row) => !linked.has(row.id)).map(linkOf),
      } satisfies GoalReadsView;
    }).pipe(Effect.mapError(failure("query")));
  });

  /** A goal that has ended (its status is no longer running or paused) plans nothing more. */
  const ended = (status: string) => status !== "running" && status !== "paused";

  /** The checks both writes share: the reader is this target's goal. */
  const readerOf = (targetId: string, readerId: string) =>
    Effect.gen(function* () {
      const reader = yield* goalRow(readerId).pipe(
        Effect.mapError(failure("transaction")),
      );
      if (reader === undefined || reader.target_id !== targetId)
        return yield* new GoalLinkWriteRefused({
          reason: "unknown_goal",
          goalId: readerId,
          detail: `no goal '${readerId}' is recorded in this target`,
        });
      return reader;
    });

  const event = (
    kind: "goal.reads.linked" | "goal.reads.unlinked",
    targetId: string,
    readerId: string,
    sourceId: string,
    at: number,
  ) =>
    deps
      .appendEvent({
        kind,
        targetId,
        callerScope: null,
        intentId: null,
        attemptId: null,
        operation: kind === "goal.reads.linked" ? "link_goal" : "unlink_goal",
        operationId: null,
        subjectId: readerId,
        payload: { readerGoalId: readerId, sourceGoalId: sourceId },
        recordedAt: at,
      })
      .pipe(Effect.mapError(failure("transaction")));

  /**
   * Links `readerId` to read `sourceId`'s observations, in one transaction. Refused: a goal to
   * itself, a goal not of this target, a link that exists.
   */
  const linkGoalRead = Effect.fn("GoalReads.linkGoalRead")(function* (
    targetId: string,
    readerId: string,
    sourceId: string,
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const reader = yield* readerOf(targetId, readerId);
          // An ended goal plans and reads nothing more (ST4 fix 1, RV-N4): a link would
          // change nothing, so it is refused as the page already hides the control.
          if (ended(reader.status))
            return yield* new GoalLinkWriteRefused({
              reason: "reader_ended",
              goalId: readerId,
              detail: `“${reader.title}” has ended, so it reads nothing more: there is nothing to link. Nothing changed`,
            });
          if (sourceId === readerId)
            return yield* new GoalLinkWriteRefused({
              reason: "self",
              goalId: sourceId,
              detail:
                "a goal already reads its own observations: link it to another goal of this target. Nothing changed",
            });
          const source = yield* goalRow(sourceId).pipe(
            Effect.mapError(failure("transaction")),
          );
          if (source === undefined || source.target_id !== targetId)
            return yield* new GoalLinkWriteRefused({
              reason: "other_target",
              goalId: sourceId,
              detail: `'${sourceId}' is not a goal of this target: a goal reads only the observations of goals on its own target. Nothing changed`,
            });
          const at = yield* Clock.currentTimeMillis;
          const written = yield* sql<{
            reader_goal_id: string;
          }>`INSERT INTO goal_reads (
                reader_goal_id, source_goal_id, created_at
              ) VALUES (${readerId}, ${sourceId}, ${at})
              ON CONFLICT DO NOTHING RETURNING reader_goal_id`.pipe(
            Effect.mapError(failure("transaction")),
          );
          if (written.length === 0)
            return yield* new GoalLinkWriteRefused({
              reason: "duplicate",
              goalId: sourceId,
              detail: `this goal already reads “${source.title}”. Nothing changed`,
            });
          yield* event("goal.reads.linked", targetId, readerId, sourceId, at);
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error instanceof GoalLinkWriteRefused
            ? error
            : failure("transaction")(error),
        ),
      );
  });

  /** Removes a link, in one transaction. Refused when there is none. */
  const unlinkGoalRead = Effect.fn("GoalReads.unlinkGoalRead")(function* (
    targetId: string,
    readerId: string,
    sourceId: string,
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* readerOf(targetId, readerId);
          const removed = yield* sql<{
            reader_goal_id: string;
          }>`DELETE FROM goal_reads
              WHERE reader_goal_id = ${readerId} AND source_goal_id = ${sourceId}
              RETURNING reader_goal_id`.pipe(
            Effect.mapError(failure("transaction")),
          );
          if (removed.length === 0) {
            // Named by its title, as the page names it (ST4 fix 1, RV-L2).
            const source = yield* goalRow(sourceId).pipe(
              Effect.mapError(failure("transaction")),
            );
            return yield* new GoalLinkWriteRefused({
              reason: "not_linked",
              goalId: sourceId,
              detail: `this goal does not read ${source === undefined ? `'${sourceId}'` : `“${source.title}”`}. Nothing changed`,
            });
          }
          const at = yield* Clock.currentTimeMillis;
          yield* event("goal.reads.unlinked", targetId, readerId, sourceId, at);
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error instanceof GoalLinkWriteRefused
            ? error
            : failure("transaction")(error),
        ),
      );
  });

  return { readableGoals, goalReads, linkGoalRead, unlinkGoalRead };
});

export type GoalReadsOperations = Effect.Success<
  ReturnType<typeof makeGoalReadsOperations>
>;
