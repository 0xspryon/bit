/**
 * A session's compactions (findings loop PC; migration `0037`).
 *
 * A harness compacts a session by itself: it replaces the conversation so far with a summary
 * and carries on. bit learns of it from the harness's stream — one signal per harness — and
 * everything it does about it hangs off **one insert**: `session_compactions` is unique on
 * `(session_id, compaction_id)`, and a caller acts only when its insert was the new row. A
 * restarted server, a replayed transcript or a resumed stream that shows the same compaction
 * again inserts nothing, so nothing is sent twice.
 *
 * `attempt_id` is the worker attempt the session ran as when it compacted, null for a session
 * that is not a worker's (a goal agent's, a planner stage's). It is what the per-attempt
 * count is over: a session reopened by a later attempt keeps its id, and each attempt counts
 * its own compactions.
 *
 * `owed` says a compaction still owes its session a message. For a goal agent's session it
 * is the facts that ride with its next message. For a worker's (PC fix 1, n1) it is the
 * **hand-off request**: set on each compaction from its goal's number on while the session
 * has taken no request yet, and cleared **on all of the attempt's** when the harness reports
 * one taken (PC fix 2, R2-9: a request a later one replaced owes nothing either, once the
 * session has one). So "asked" is read off the rows ({@link handOffAskedAt}) and means a
 * request reached the session — not that the count reached the number. No column was added
 * for it.
 *
 * Writes are single statements; none holds the write lock across harness work.
 */
import { Clock, Effect } from "effect";
import { SqlClient } from "effect/sql";

import { DatabaseError, asDatabaseError } from "./sql";

/** One compaction bit learned of, as the harness's stream identified it. */
export interface CompactionSignal {
  /** The harness session that compacted. */
  readonly sessionId: string;
  /**
   * The compaction's id within its session: the harness's own when it gives one (Claude
   * Code's boundary uuid), else derived from what it does give (Pi: the first kept entry
   * and the tokens before).
   */
  readonly compactionId: string;
  /** What set it off, in the harness's word: `auto`, `manual`, `threshold`, `overflow`. */
  readonly trigger: string;
  /** The worker attempt the session runs as, when it is a worker's. */
  readonly attemptId?: string | undefined;
}

/** What recording a compaction answers. */
export interface CompactionRecorded {
  /** Whether this insert was the new row. Everything bit does, it does only when it was. */
  readonly isNew: boolean;
  /** How many compactions are on record for the attempt, this one included; else the session's. */
  readonly count: number;
}

/** An attempt's compactions, for its page and `read_attempt`. */
export interface AttemptCompactions {
  readonly count: number;
  /** When each one was recorded, oldest first. */
  readonly at: readonly number[];
  /**
   * Whether each one still owes its session the hand-off request, in the same order (PC fix
   * 1, n1). Absent on a value built before the mark was read: nothing owed.
   */
  readonly owed?: readonly boolean[] | undefined;
}

/**
 * Whether bit's hand-off request reached an attempt's session, as its compaction rows say
 * it (PC fix 1, n1), and since when it was asked: the time of the first compaction, from
 * the goal's number on, that owes the request no more — `undefined` while its session has
 * taken none. The count reaching the number is not the request arriving: a harness can
 * refuse the message, a run can be over, and Pi hands a session one steer per step.
 *
 * The time is the compaction bit **first asked** at (PC fix 2, R2-9), which is the goal's
 * number: once a session takes a request — that one or a later copy that replaced it —
 * none of the attempt's rows owes any more. A row from before the mark existed owes
 * nothing, so such an attempt reads as it did: asked at its Nth compaction.
 */
export const handOffAskedAt = (
  compactions: AttemptCompactions | undefined,
  handOffAfter: number | null,
): number | undefined => {
  if (compactions === undefined || handOffAfter === null) return undefined;
  for (let at = handOffAfter - 1; at < compactions.at.length; at += 1)
    if (compactions.owed?.[at] !== true) return compactions.at[at];
  return undefined;
};

const dbFailure = (error: unknown): DatabaseError =>
  error instanceof DatabaseError
    ? error
    : (error as { _tag?: string })._tag === "SqlError"
      ? asDatabaseError("query")(error as never)
      : new DatabaseError({
          operation: "query",
          reason: "a compaction record could not be read or written",
          cause: error,
        });

/** The compaction records' operations, on the target's one connection. */
export const makeCompactionOperations = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;
  const query = <A>(
    effect: Effect.Effect<A, unknown>,
  ): Effect.Effect<A, DatabaseError> => effect.pipe(Effect.mapError(dbFailure));

  /**
   * Records one compaction, once. A second record of the same `(session, compaction)` —
   * from a restart, a replay or a resumed stream — inserts nothing and answers
   * `isNew: false`, with the count as it stands.
   */
  const recordCompaction = Effect.fn("ObservationStore.recordCompaction")(
    function* (signal: CompactionSignal) {
      const at = yield* Clock.currentTimeMillis;
      const inserted = yield* query(
        sql<{ at: number }>`INSERT INTO session_compactions
              (session_id, compaction_id, at, "trigger", attempt_id)
            VALUES (${signal.sessionId}, ${signal.compactionId}, ${at},
                    ${signal.trigger}, ${signal.attemptId ?? null})
            ON CONFLICT (session_id, compaction_id) DO NOTHING
            RETURNING at`,
      );
      const counted = yield* query(
        signal.attemptId === undefined
          ? sql<{ n: number }>`SELECT COUNT(*) AS n FROM session_compactions
              WHERE session_id = ${signal.sessionId}`
          : sql<{ n: number }>`SELECT COUNT(*) AS n FROM session_compactions
              WHERE attempt_id = ${signal.attemptId}`,
      );
      return {
        isNew: inserted.length > 0,
        count: Number(counted[0]?.n ?? 0),
      } satisfies CompactionRecorded;
    },
  );

  /** The compactions of each given attempt that has any: attempt id → count and times. */
  const compactionsOfAttempts = Effect.fn(
    "ObservationStore.compactionsOfAttempts",
  )(function* (attemptIds: readonly string[]) {
    const found = new Map<string, AttemptCompactions>();
    if (attemptIds.length === 0) return found;
    const rows = yield* query(
      sql<{
        attempt_id: string;
        at: number;
        owed: number;
      }>`SELECT attempt_id, at, owed FROM session_compactions
          WHERE attempt_id IN ${sql.in(attemptIds)}
          ORDER BY at, rowid`,
    );
    for (const row of rows) {
      const before = found.get(row.attempt_id);
      found.set(row.attempt_id, {
        count: (before?.count ?? 0) + 1,
        at: [...(before?.at ?? []), Number(row.at)],
        owed: [...(before?.owed ?? []), Number(row.owed) === 1],
      });
    }
    return found;
  });

  /** How many compactions are on record for one harness session, whoever ran it. */
  const sessionCompactionCount = Effect.fn(
    "ObservationStore.sessionCompactionCount",
  )(function* (sessionId: string) {
    const counted = yield* query(
      sql<{ n: number }>`SELECT COUNT(*) AS n FROM session_compactions
          WHERE session_id = ${sessionId}`,
    );
    return Number(counted[0]?.n ?? 0);
  });

  /**
   * Marks one compaction as still owing its session a message: a goal agent's session, whose
   * facts go with its next message; a worker's, whose hand-off request is due from this
   * compaction and has not been taken (PC fix 1, n1).
   */
  const markCompactionOwed = Effect.fn("ObservationStore.markCompactionOwed")(
    function* (sessionId: string, compactionId: string) {
      yield* query(
        sql`UPDATE session_compactions SET owed = 1
            WHERE session_id = ${sessionId} AND compaction_id = ${compactionId}`,
      );
    },
  );

  /** How many of a session's compactions still owe it their message. */
  const owedCompactions = Effect.fn("ObservationStore.owedCompactions")(
    function* (sessionId: string) {
      const counted = yield* query(
        sql<{ n: number }>`SELECT COUNT(*) AS n FROM session_compactions
            WHERE session_id = ${sessionId} AND owed = 1`,
      );
      return Number(counted[0]?.n ?? 0);
    },
  );

  /**
   * An attempt's session took a hand-off request (n1): none of the attempt's compactions
   * owes it one any more — the one whose request it was, and those whose request a later
   * one replaced (PC fix 2, R2-9). By attempt, not by session: a session a later attempt
   * reopened keeps its id, and an earlier attempt that was never asked stays that.
   */
  const settleAttemptOwed = Effect.fn("ObservationStore.settleAttemptOwed")(
    function* (attemptId: string) {
      yield* query(
        sql`UPDATE session_compactions SET owed = 0
            WHERE attempt_id = ${attemptId} AND owed = 1`,
      );
    },
  );

  /** The session has what its compactions owed it: none owes anything any more. */
  const settleOwedCompactions = Effect.fn(
    "ObservationStore.settleOwedCompactions",
  )(function* (sessionId: string) {
    yield* query(
      sql`UPDATE session_compactions SET owed = 0
          WHERE session_id = ${sessionId} AND owed = 1`,
    );
  });

  return {
    recordCompaction,
    compactionsOfAttempts,
    sessionCompactionCount,
    markCompactionOwed,
    owedCompactions,
    settleAttemptOwed,
    settleOwedCompactions,
  } as const;
});

export type CompactionOperations = Effect.Success<
  ReturnType<typeof makeCompactionOperations>
>;
