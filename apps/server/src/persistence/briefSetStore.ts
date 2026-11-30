/**
 * A target's briefs as bit holds them (`brief_records`, migration `0030`; the briefs half of the
 * last scan on `agent_sets`), as the store reads and writes them (A10 B1–B8, bug-forge E).
 *
 * Spread into {@link ObservationStore} like the agent records, on the target's one connection.
 *
 * - **One record per moment, linked to its file.** A scan copies each brief into its record
 *   ({@link writeBriefScan}) in one transaction with the folder row's briefs columns. A scan
 *   never deletes a record: one whose file is gone is kept, `file_missing`, and its stored
 *   text is still sent.
 * - **Delete is the only way a record goes** ({@link deleteBriefRecord}), and only while it is
 *   `file_missing`: checked inside the transaction that removes it, so a scan that found the
 *   file again in between wins. Nothing else names a brief, so nothing else changes.
 */
import { AgentFileState, AgentMark, BriefFileProblem } from "@bit/contracts";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { DatabaseError, asDatabaseError } from "./sql";

/** One moment's stored text, as its record holds it. */
export interface StoredBrief {
  readonly moment: string;
  /** The stored body bit sends from, as written in the file. */
  readonly body: string;
  /** The file it was last read from, relative to `briefs/`. */
  readonly file: string;
  readonly fileText: string;
  /** Display hash of `fileText` (`briefTextHash`). */
  readonly textHash: string;
  readonly loadedAt: number;
  readonly firstSeenAt: number;
  readonly mark: AgentMark | null;
  readonly state: AgentFileState;
  readonly claimedBy: readonly string[];
  readonly seededRevision: string | null;
  readonly unknownVariables: readonly string[];
}

/** The briefs half of a target's last scan. */
export interface StoredBriefScan {
  readonly targetId: string;
  /** The agent definitions folder the scan read (the row's `folder`). */
  readonly folder: string;
  readonly loadedAt: number | undefined;
  readonly problems: readonly BriefFileProblem[];
  readonly error: string | undefined;
  readonly seededAt?: number | undefined;
  readonly seededCount?: number | undefined;
}

/** A target's briefs: the last scan's facts and every stored record. */
export interface StoredBriefSet extends StoredBriefScan {
  readonly briefs: readonly StoredBrief[];
}

const ProblemsJson = Schema.fromJsonString(Schema.Array(BriefFileProblem));
const NamesJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeProblems = Schema.decodeUnknownResult(ProblemsJson);
const decodeNames = Schema.decodeUnknownOption(NamesJson);
const encodeProblems = Schema.encodeSync(ProblemsJson);
const encodeNames = Schema.encodeSync(NamesJson);
const isState = Schema.is(AgentFileState);
const isMark = Schema.is(AgentMark);

const ScanRow = Schema.Struct({
  target_id: Schema.String,
  folder: Schema.String,
  briefs_loaded_at: Schema.NullOr(Schema.Finite),
  brief_problems: Schema.String,
  briefs_error: Schema.NullOr(Schema.String),
  briefs_seeded_at: Schema.NullOr(Schema.Finite),
  briefs_seeded_count: Schema.NullOr(Schema.Finite),
});

const RecordRow = Schema.Struct({
  moment: Schema.String,
  body: Schema.String,
  file: Schema.String,
  file_text: Schema.String,
  text_hash: Schema.String,
  loaded_at: Schema.Finite,
  first_seen_at: Schema.Finite,
  mark: Schema.NullOr(Schema.String),
  state: Schema.String,
  claimed_by: Schema.String,
  seeded_revision: Schema.NullOr(Schema.String),
  unknown_variables: Schema.String,
});

const recordOf = (row: typeof RecordRow.Type): StoredBrief => ({
  moment: row.moment,
  body: row.body,
  file: row.file,
  fileText: row.file_text,
  textHash: row.text_hash,
  loadedAt: row.loaded_at,
  firstSeenAt: row.first_seen_at,
  mark: row.mark !== null && isMark(row.mark) ? row.mark : null,
  state: isState(row.state) ? row.state : "loaded",
  claimedBy: Option.getOrElse(decodeNames(row.claimed_by), () => []),
  seededRevision: row.seeded_revision,
  unknownVariables: Option.getOrElse(
    decodeNames(row.unknown_variables),
    () => [],
  ),
});

export const makeBriefSetOperations = Effect.fnUntraced(function* (deps: {
  /** The store's own event append, in the caller's transaction. */
  readonly appendEvent: (input: {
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
}) {
  const sql = yield* SqlClient.SqlClient;

  const query = <A>(effect: Effect.Effect<A, unknown>) =>
    effect.pipe(
      Effect.mapError((error) =>
        error instanceof DatabaseError
          ? error
          : asDatabaseError("query")(error as never),
      ),
    );

  const transaction = <A, E>(effect: Effect.Effect<A, E>) =>
    sql
      .withTransaction(effect)
      .pipe(
        Effect.mapError((error) =>
          (error as { _tag?: string })._tag === "SqlError"
            ? asDatabaseError("transaction")(error as never)
            : (error as Exclude<E, { _tag: "SqlError" }>),
        ),
      );

  const selectScan = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: ScanRow,
    execute: (targetId) =>
      sql`SELECT target_id, folder, briefs_loaded_at, brief_problems, briefs_error,
                 briefs_seeded_at, briefs_seeded_count
          FROM agent_sets WHERE target_id = ${targetId}`,
  });

  const selectRecords = SqlSchema.findAll({
    Request: Schema.String,
    Result: RecordRow,
    execute: (targetId) =>
      sql`SELECT moment, body, file, file_text, text_hash, loaded_at, first_seen_at, mark,
                 state, claimed_by, seeded_revision, unknown_variables
          FROM brief_records WHERE target_id = ${targetId}
          ORDER BY moment`,
  });

  const selectRecord = SqlSchema.findOneOption({
    Request: Schema.Struct({ targetId: Schema.String, moment: Schema.String }),
    Result: RecordRow,
    execute: ({ targetId, moment }) =>
      sql`SELECT moment, body, file, file_text, text_hash, loaded_at, first_seen_at, mark,
                 state, claimed_by, seeded_revision, unknown_variables
          FROM brief_records WHERE target_id = ${targetId} AND moment = ${moment}`,
  });

  /**
   * The target's briefs: the last scan's facts and every record. A stored problem list this
   * build cannot read is read as empty, with the reason as the error.
   */
  const briefSet = Effect.fn("BriefSetStore.briefSet")(function* (
    targetId: string,
  ) {
    const found = yield* query(selectScan(targetId));
    const briefs = (yield* query(selectRecords(targetId))).map(recordOf);
    if (Option.isNone(found))
      return {
        targetId,
        folder: "",
        loadedAt: undefined,
        problems: [],
        error: undefined,
        briefs,
      } satisfies StoredBriefSet;
    const row = found.value;
    const problems = decodeProblems(row.brief_problems);
    return {
      targetId: row.target_id,
      folder: row.folder,
      loadedAt: row.briefs_loaded_at ?? undefined,
      problems: problems._tag === "Success" ? problems.success : [],
      error:
        problems._tag === "Failure"
          ? "the stored list of brief files not offered could not be read by this build; press Refresh to scan the folder again"
          : (row.briefs_error ?? undefined),
      seededAt: row.briefs_seeded_at ?? undefined,
      seededCount: row.briefs_seeded_count ?? undefined,
      briefs,
    } satisfies StoredBriefSet;
  });

  /** One moment's stored text, or `undefined` while bit sends its own: what a send reads. */
  const briefRecord = Effect.fn("BriefSetStore.briefRecord")(function* (
    targetId: string,
    moment: string,
  ) {
    const found = yield* query(selectRecord({ targetId, moment }));
    return Option.isNone(found) ? undefined : recordOf(found.value);
  });

  const upsertRecord = (targetId: string, brief: StoredBrief) =>
    query(sql`INSERT INTO brief_records
                (target_id, moment, body, file, file_text, text_hash, loaded_at,
                 first_seen_at, mark, state, claimed_by, seeded_revision, unknown_variables)
              VALUES (${targetId}, ${brief.moment}, ${brief.body}, ${brief.file},
                      ${brief.fileText}, ${brief.textHash}, ${brief.loadedAt},
                      ${brief.firstSeenAt}, ${brief.mark}, ${brief.state},
                      ${encodeNames(brief.claimedBy)}, ${brief.seededRevision},
                      ${encodeNames(brief.unknownVariables)})
              ON CONFLICT (target_id, moment) DO UPDATE SET
                body = excluded.body, file = excluded.file, file_text = excluded.file_text,
                text_hash = excluded.text_hash, loaded_at = excluded.loaded_at,
                first_seen_at = excluded.first_seen_at, mark = excluded.mark,
                state = excluded.state, claimed_by = excluded.claimed_by,
                seeded_revision = excluded.seeded_revision,
                unknown_variables = excluded.unknown_variables`);

  /**
   * Writes the briefs half of one scan: the folder row's briefs columns, and every record it
   * read or marked, in one transaction. Records the scan did not list are left as they are.
   * The row is made when the agents half has not made it (a scan always writes that first).
   */
  const writeBriefScan = Effect.fn("BriefSetStore.writeBriefScan")(function* (
    scan: StoredBriefScan,
    briefs: readonly StoredBrief[],
  ) {
    yield* transaction(
      Effect.gen(function* () {
        yield* query(sql`INSERT INTO agent_sets
                           (target_id, folder, loaded_at, agents, problems, error,
                            briefs_loaded_at, brief_problems, briefs_error, briefs_seeded_at,
                            briefs_seeded_count)
                         VALUES (${scan.targetId}, ${scan.folder}, NULL, '[]', '[]', NULL,
                                 ${scan.loadedAt ?? null}, ${encodeProblems(scan.problems)},
                                 ${scan.error ?? null}, ${scan.seededAt ?? null},
                                 ${scan.seededCount ?? null})
                         ON CONFLICT (target_id) DO UPDATE SET
                           briefs_loaded_at = excluded.briefs_loaded_at,
                           brief_problems = excluded.brief_problems,
                           briefs_error = excluded.briefs_error,
                           briefs_seeded_at = excluded.briefs_seeded_at,
                           briefs_seeded_count = excluded.briefs_seeded_count`);
        for (const brief of briefs) yield* upsertRecord(scan.targetId, brief);
      }),
    );
  });

  /**
   * Deletes a moment's stored copy (A10 B7), **only while its file is missing**, in one
   * transaction with a `brief.deleted` event on the target's log. Answers what it found:
   * `undefined` (no record), the record unchanged (its file is not missing: nothing written),
   * or the record it deleted.
   */
  const deleteBriefRecord = Effect.fn("BriefSetStore.deleteBriefRecord")(
    function* (targetId: string, moment: string) {
      return yield* transaction(
        Effect.gen(function* () {
          const found = yield* query(selectRecord({ targetId, moment }));
          if (Option.isNone(found)) return undefined;
          const record = recordOf(found.value);
          if (record.state !== "file_missing")
            return { deleted: false as const, record };
          const now = yield* Clock.currentTimeMillis;
          yield* query(sql`DELETE FROM brief_records
                           WHERE target_id = ${targetId} AND moment = ${moment}`);
          yield* deps
            .appendEvent({
              kind: "brief.deleted",
              targetId,
              callerScope: null,
              intentId: null,
              attemptId: null,
              operation: "delete_brief",
              operationId: null,
              subjectId: moment,
              payload: { moment, file: record.file },
              recordedAt: now,
            })
            .pipe(
              Effect.mapError((error) =>
                error instanceof DatabaseError
                  ? error
                  : new DatabaseError({
                      operation: "transaction",
                      reason: String(error._tag),
                      cause: error,
                    }),
              ),
            );
          return { deleted: true as const, record };
        }),
      );
    },
  );

  return { briefSet, briefRecord, writeBriefScan, deleteBriefRecord };
});

export type BriefSetOperations = Effect.Success<
  ReturnType<typeof makeBriefSetOperations>
>;
