/**
 * A target's skills as bit holds them (`skill_records` and `skill_scans`, migration `0032`),
 * as the store reads and writes them (findings loop F3).
 *
 * Spread into {@link ObservationStore} like the agent and brief records, on the target's one
 * connection.
 *
 * **A scan replaces the records.** {@link writeSkillScan} deletes the target's rows and
 * writes what the scan read, in one transaction with the scan's own row. So a skill whose
 * folder is gone has no record afterwards — there is no "file missing" state and no delete
 * (operator, 2026-11-30) — and a scan that could not read the folder writes only its error
 * ({@link keepSkillScan}), leaving the records as they were.
 */
import { AgentMark, SkillRole } from "@bit/contracts";
import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { DatabaseError, asDatabaseError } from "./sql";

/** One skill folder as its record holds it. */
export interface StoredSkill {
  readonly role: SkillRole;
  /** Its folder's name under `skills/<role>/`. */
  readonly folder: string;
  /** The name its file gives, or null when it gives none bit can read. */
  readonly name: string | null;
  readonly description: string | null;
  /** The skill's text after the front matter; empty unless it is offered. */
  readonly body: string;
  /** The file as read; empty when it could not be read. */
  readonly fileText: string;
  /** Why it is not offered, or null when it is. */
  readonly problem: string | null;
  readonly mark: AgentMark | null;
  /** When this text was first read. */
  readonly loadedAt: number;
}

/** A target's skills: the last scan's facts and every record. */
export interface StoredSkillSet {
  /** The agent definitions folder the last scan read; empty before the first. */
  readonly folder: string;
  readonly loadedAt: number | undefined;
  /** How many skills the scan before held that the last one no longer found. */
  readonly gone: number;
  readonly error: string | undefined;
  /** Planner skills first, then worker skills, each by folder name. */
  readonly skills: readonly StoredSkill[];
}

const isRole = Schema.is(SkillRole);
const isMark = Schema.is(AgentMark);

const ScanRow = Schema.Struct({
  folder: Schema.String,
  loaded_at: Schema.NullOr(Schema.Finite),
  gone: Schema.Finite,
  error: Schema.NullOr(Schema.String),
});

const RecordRow = Schema.Struct({
  role: Schema.String,
  folder: Schema.String,
  name: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  body: Schema.String,
  file_text: Schema.String,
  problem: Schema.NullOr(Schema.String),
  mark: Schema.NullOr(Schema.String),
  loaded_at: Schema.Finite,
});

export const makeSkillSetOperations = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;

  /** A read's or a write's failure as the store's one database error. */
  const lifted =
    (operation: "query" | "transaction") =>
    (error: unknown): DatabaseError =>
      error instanceof DatabaseError
        ? error
        : asDatabaseError(operation)(error as never);

  const selectScan = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: ScanRow,
    execute: (targetId) =>
      sql`SELECT folder, loaded_at, gone, error
          FROM skill_scans WHERE target_id = ${targetId}`,
  });

  const selectRecords = SqlSchema.findAll({
    Request: Schema.String,
    Result: RecordRow,
    execute: (targetId) =>
      sql`SELECT role, folder, name, description, body, file_text, problem, mark, loaded_at
          FROM skill_records WHERE target_id = ${targetId}
          ORDER BY role, folder`,
  });

  /** The target's skills: the last scan's facts and every record. */
  const skillSet = Effect.fn("SkillSetStore.skillSet")(function* (
    targetId: string,
  ) {
    const scan = yield* selectScan(targetId).pipe(
      Effect.mapError(lifted("query")),
    );
    const rows = yield* selectRecords(targetId).pipe(
      Effect.mapError(lifted("query")),
    );
    const row = Option.getOrUndefined(scan);
    return {
      folder: row?.folder ?? "",
      loadedAt: row?.loaded_at ?? undefined,
      gone: row?.gone ?? 0,
      error: row?.error ?? undefined,
      skills: rows.flatMap((each): StoredSkill[] =>
        isRole(each.role)
          ? [
              {
                role: each.role,
                folder: each.folder,
                name: each.name,
                description: each.description,
                body: each.body,
                fileText: each.file_text,
                problem: each.problem,
                mark:
                  each.mark !== null && isMark(each.mark) ? each.mark : null,
                loadedAt: each.loaded_at,
              },
            ]
          : [],
      ),
    } satisfies StoredSkillSet;
  });

  /**
   * Writes one scan: the target's records become exactly `skills`, and its scan row says
   * when, and how many skills left (`gone`). One transaction.
   */
  const writeSkillScan = Effect.fn("SkillSetStore.writeSkillScan")(function* (
    scan: {
      readonly targetId: string;
      readonly folder: string;
      readonly loadedAt: number;
      readonly gone: number;
    },
    skills: readonly StoredSkill[],
  ) {
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM skill_records WHERE target_id = ${scan.targetId}`;
          for (const skill of skills)
            yield* sql`INSERT INTO skill_records
                         (target_id, role, folder, name, description, body, file_text,
                          problem, mark, loaded_at)
                       VALUES (${scan.targetId}, ${skill.role}, ${skill.folder},
                               ${skill.name}, ${skill.description}, ${skill.body},
                               ${skill.fileText}, ${skill.problem}, ${skill.mark},
                               ${skill.loadedAt})`;
          yield* sql`INSERT INTO skill_scans (target_id, folder, loaded_at, gone, error)
                     VALUES (${scan.targetId}, ${scan.folder}, ${scan.loadedAt},
                             ${scan.gone}, NULL)
                     ON CONFLICT (target_id) DO UPDATE SET
                       folder = excluded.folder, loaded_at = excluded.loaded_at,
                       gone = excluded.gone, error = excluded.error`;
        }),
      )
      .pipe(Effect.mapError(lifted("transaction")));
  });

  /**
   * A scan that could not read the folder: its reason, and nothing else. The records, and
   * when they were last read, stay as they were.
   */
  const keepSkillScan = Effect.fn("SkillSetStore.keepSkillScan")(function* (
    targetId: string,
    folder: string,
    error: string,
  ) {
    yield* sql`INSERT INTO skill_scans (target_id, folder, loaded_at, gone, error)
               VALUES (${targetId}, ${folder}, NULL, 0, ${error})
               ON CONFLICT (target_id) DO UPDATE SET
                 folder = excluded.folder, error = excluded.error`.pipe(
      Effect.mapError(lifted("query")),
    );
  });

  return { skillSet, writeSkillScan, keepSkillScan };
});

export type SkillSetOperations = Effect.Success<
  ReturnType<typeof makeSkillSetOperations>
>;
