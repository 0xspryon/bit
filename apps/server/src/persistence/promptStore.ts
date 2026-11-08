/**
 * A target's edits of bit's agent definitions and handoff briefs (goal-loop slice 3).
 *
 * Split out of `store.ts` for `goalSettingsStore.ts`'s reason: one self-contained record with
 * one rule set, spread into the store's service so every caller reaches it through the one
 * connection the target's file has.
 *
 * ## The rules, each enforced here
 *
 * - **Rows store edits only.** A built-in nobody has edited on this target has no row, and
 *   its text is bit's (`@bit/prompts`). A row holds the edited text per moment, the revision
 *   of bit's text it started from, who saved it and when, an `archived` flag (for the custom
 *   definitions of a later slice) and its concurrency token.
 * - **`version` guards concurrent edits** (A10 T7): every save and reset names the version
 *   its editor started from and is refused over any other, with who saved last and when. The
 *   check and the write are one statement's worth of transaction.
 * - **A reset keeps the row and clears its text.** Reset and "Use bit's new text" both put
 *   bit's text back; the row stays, text `NULL`, so its version keeps counting. Deleting it
 *   would restart the count at 0, and an editor that opened the edit at version 1 could then
 *   save over a newer edit that happened to reach version 1 again. A row with no text reads
 *   exactly as no row does: bit's text.
 * - **No history.** Saving replaces the text. Every message is built from the text as last
 *   saved (the operator's decision), so there is nothing to version but the token.
 * - **A stored text is decoded through the contract's schema**, so a row this build cannot
 *   read is a {@link PromptRowError} naming the row rather than a prompt silently misread.
 */
import { PromptMoments, PromptTemplate, type PromptRole } from "@bit/contracts";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { OPERATOR_EDITOR } from "./goalSettingsStore";
import { DatabaseError, asDatabaseError } from "./sql";

/** A save or reset over a version that is no longer current. */
export class PromptEditConflict extends Schema.TaggedError<PromptEditConflict>()(
  "PromptEditConflict",
  {
    /** The definition's or brief's id. */
    record: Schema.String,
    expected: Schema.Int,
    current: Schema.Int,
    /** When, and by whom, the current version was saved. Null while nothing was. */
    savedAt: Schema.NullOr(Schema.Finite),
    savedBy: Schema.NullOr(Schema.String),
  },
) {}

/** A stored text that does not decode against the contract. */
export class PromptRowError extends Schema.TaggedError<PromptRowError>()(
  "PromptRowError",
  { table: Schema.String, rowId: Schema.String, detail: Schema.String },
) {}

/** One target's edit of one agent definition. */
export interface StoredDefinitionEdit {
  readonly definitionId: string;
  readonly role: PromptRole;
  /** The edited description, or `null` after a reset: bit's. */
  readonly description: string | null;
  /** The edited text per moment, or `null` after a reset: bit's. */
  readonly moments: PromptMoments | null;
  readonly basedOnRevision: string | null;
  readonly archived: boolean;
  readonly version: number;
  readonly editedAt: number;
  readonly editedBy: string;
}

/** One target's edit of one handoff brief. */
export interface StoredBriefEdit {
  readonly briefId: string;
  /** The edited text, or `null` after a reset: bit's. */
  readonly text: PromptTemplate | null;
  readonly basedOnRevision: string | null;
  readonly version: number;
  readonly editedAt: number;
  readonly editedBy: string;
}

const MomentsJson = Schema.fromJsonString(PromptMoments);
const TemplateJson = Schema.fromJsonString(PromptTemplate);
const encodeMoments = Schema.encodeSync(MomentsJson);
const encodeTemplate = Schema.encodeSync(TemplateJson);

const DefinitionRow = Schema.Struct({
  definition_id: Schema.String,
  role: Schema.Literals(["importer", "goal", "main", "worker", "challenger"]),
  description: Schema.NullOr(Schema.String),
  moments: Schema.NullOr(Schema.String),
  based_on_revision: Schema.NullOr(Schema.String),
  archived: Schema.Int,
  version: Schema.Int,
  edited_at: Schema.Finite,
  edited_by: Schema.String,
});

const BriefRow = Schema.Struct({
  brief_id: Schema.String,
  text: Schema.NullOr(Schema.String),
  based_on_revision: Schema.NullOr(Schema.String),
  version: Schema.Int,
  edited_at: Schema.Finite,
  edited_by: Schema.String,
});

const Key = Schema.Struct({ targetId: Schema.String, id: Schema.String });

type Errors = DatabaseError | PromptRowError;

/** How many of a target's goals, and whether its defaults, name one definition. */
export interface DefinitionUse {
  readonly defaults: boolean;
  /** Running and paused goals. */
  readonly goals: number;
}

export const makePromptOperations = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;

  const query = <A>(effect: Effect.Effect<A, unknown>) =>
    effect.pipe(
      Effect.mapError((error) =>
        error instanceof DatabaseError
          ? error
          : asDatabaseError("query")(error as never),
      ),
    );

  const decode = <A>(
    schema: Schema.Codec<A, string>,
    value: string,
    table: string,
    rowId: string,
  ): Effect.Effect<A, PromptRowError> =>
    Schema.decodeEffect(schema)(value).pipe(
      Effect.mapError(
        (issue) => new PromptRowError({ table, rowId, detail: String(issue) }),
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

  const selectDefinitions = SqlSchema.findAll({
    Request: Schema.String,
    Result: DefinitionRow,
    execute: (targetId) =>
      sql`SELECT definition_id, role, description, moments, based_on_revision,
                 archived, version, edited_at, edited_by
            FROM agent_definition_edits WHERE target_id = ${targetId}
            ORDER BY definition_id`,
  });

  const selectDefinition = SqlSchema.findOneOption({
    Request: Key,
    Result: DefinitionRow,
    execute: (key) =>
      sql`SELECT definition_id, role, description, moments, based_on_revision,
                 archived, version, edited_at, edited_by
            FROM agent_definition_edits
            WHERE target_id = ${key.targetId} AND definition_id = ${key.id}`,
  });

  const selectBriefs = SqlSchema.findAll({
    Request: Schema.String,
    Result: BriefRow,
    execute: (targetId) =>
      sql`SELECT brief_id, text, based_on_revision, version, edited_at, edited_by
            FROM brief_edits WHERE target_id = ${targetId} ORDER BY brief_id`,
  });

  const selectBrief = SqlSchema.findOneOption({
    Request: Key,
    Result: BriefRow,
    execute: (key) =>
      sql`SELECT brief_id, text, based_on_revision, version, edited_at, edited_by
            FROM brief_edits
            WHERE target_id = ${key.targetId} AND brief_id = ${key.id}`,
  });

  const definitionOf = (
    row: typeof DefinitionRow.Type,
  ): Effect.Effect<StoredDefinitionEdit, PromptRowError> =>
    Effect.gen(function* () {
      const moments =
        row.moments === null
          ? null
          : yield* decode(
              MomentsJson,
              row.moments,
              "agent_definition_edits",
              row.definition_id,
            );
      return {
        definitionId: row.definition_id,
        role: row.role,
        description: row.description,
        moments,
        basedOnRevision: row.based_on_revision,
        archived: row.archived === 1,
        version: row.version,
        editedAt: row.edited_at,
        editedBy: row.edited_by,
      };
    });

  const briefOf = (
    row: typeof BriefRow.Type,
  ): Effect.Effect<StoredBriefEdit, PromptRowError> =>
    Effect.gen(function* () {
      const text =
        row.text === null
          ? null
          : yield* decode(TemplateJson, row.text, "brief_edits", row.brief_id);
      return {
        briefId: row.brief_id,
        text,
        basedOnRevision: row.based_on_revision,
        version: row.version,
        editedAt: row.edited_at,
        editedBy: row.edited_by,
      };
    });

  /** Every definition this target has a row for. */
  const definitionEdits = (
    targetId: string,
  ): Effect.Effect<readonly StoredDefinitionEdit[], Errors> =>
    Effect.flatMap(query(selectDefinitions(targetId)), (rows) =>
      Effect.forEach(rows, definitionOf),
    );

  /** One definition's row, or `undefined` while this target has never edited it. */
  const definitionEdit = (
    targetId: string,
    definitionId: string,
  ): Effect.Effect<StoredDefinitionEdit | undefined, Errors> =>
    Effect.gen(function* () {
      const row = yield* query(
        selectDefinition({ targetId, id: definitionId }),
      );
      return Option.isNone(row) ? undefined : yield* definitionOf(row.value);
    });

  /** Every brief this target has a row for. */
  const briefEdits = (
    targetId: string,
  ): Effect.Effect<readonly StoredBriefEdit[], Errors> =>
    Effect.flatMap(query(selectBriefs(targetId)), (rows) =>
      Effect.forEach(rows, briefOf),
    );

  /** One brief's row, or `undefined` while this target has never edited it. */
  const briefEdit = (
    targetId: string,
    briefId: string,
  ): Effect.Effect<StoredBriefEdit | undefined, Errors> =>
    Effect.gen(function* () {
      const row = yield* query(selectBrief({ targetId, id: briefId }));
      return Option.isNone(row) ? undefined : yield* briefOf(row.value);
    });

  const stale = (
    record: string,
    expected: number,
    current:
      | {
          readonly version: number;
          readonly editedAt: number;
          readonly editedBy: string;
        }
      | undefined,
  ) =>
    new PromptEditConflict({
      record,
      expected,
      current: current?.version ?? 0,
      savedAt: current?.editedAt ?? null,
      savedBy: current?.editedBy ?? null,
    });

  /**
   * Writes a definition's row at `expected + 1`: an edit, or — `edit` undefined — a reset
   * to bit's text. One transaction with its version check.
   */
  const writeDefinition = (
    targetId: string,
    definitionId: string,
    expected: number,
    edit:
      | {
          readonly role: PromptRole;
          readonly description: string;
          readonly moments: PromptMoments;
          readonly basedOnRevision: string;
        }
      | undefined,
    role: PromptRole,
  ): Effect.Effect<StoredDefinitionEdit, Errors | PromptEditConflict> =>
    transaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const current = yield* definitionEdit(targetId, definitionId);
        if ((current?.version ?? 0) !== expected) {
          return yield* stale(definitionId, expected, current);
        }
        const version = expected + 1;
        const description = edit?.description ?? null;
        const moments = edit === undefined ? null : encodeMoments(edit.moments);
        const basedOn = edit?.basedOnRevision ?? null;
        if (current === undefined) {
          yield* query(sql`INSERT INTO agent_definition_edits (
              target_id, definition_id, role, description, moments, based_on_revision,
              archived, version, edited_at, edited_by
            ) VALUES (
              ${targetId}, ${definitionId}, ${edit?.role ?? role}, ${description},
              ${moments}, ${basedOn}, 0, ${version}, ${now}, ${OPERATOR_EDITOR}
            )`);
        } else {
          yield* query(sql`UPDATE agent_definition_edits
              SET description = ${description}, moments = ${moments},
                  based_on_revision = ${basedOn}, version = ${version},
                  edited_at = ${now}, edited_by = ${OPERATOR_EDITOR}
              WHERE target_id = ${targetId} AND definition_id = ${definitionId}
                AND version = ${expected}`);
        }
        const written = yield* definitionEdit(targetId, definitionId);
        if (written === undefined) {
          return yield* new DatabaseError({
            operation: "transaction",
            reason: `the edit of '${definitionId}' was written and then not found`,
            cause: undefined,
          });
        }
        return written;
      }),
    );

  /** Saves this target's text for one definition over `expected`. */
  const saveDefinitionEdit = (
    targetId: string,
    definitionId: string,
    edit: {
      readonly role: PromptRole;
      readonly description: string;
      readonly moments: PromptMoments;
      readonly basedOnRevision: string;
    },
    expected: number,
  ) => writeDefinition(targetId, definitionId, expected, edit, edit.role);

  /** Puts bit's text back for one definition, over `expected`. */
  const resetDefinitionEdit = (
    targetId: string,
    definitionId: string,
    role: PromptRole,
    expected: number,
  ) => writeDefinition(targetId, definitionId, expected, undefined, role);

  /** Writes a brief's row at `expected + 1`, or resets it. One transaction. */
  const writeBrief = (
    targetId: string,
    briefId: string,
    expected: number,
    edit:
      | { readonly text: PromptTemplate; readonly basedOnRevision: string }
      | undefined,
  ): Effect.Effect<StoredBriefEdit, Errors | PromptEditConflict> =>
    transaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const current = yield* briefEdit(targetId, briefId);
        if ((current?.version ?? 0) !== expected) {
          return yield* stale(briefId, expected, current);
        }
        const version = expected + 1;
        const text = edit === undefined ? null : encodeTemplate(edit.text);
        const basedOn = edit?.basedOnRevision ?? null;
        if (current === undefined) {
          yield* query(sql`INSERT INTO brief_edits (
              target_id, brief_id, text, based_on_revision, version, edited_at,
              edited_by
            ) VALUES (
              ${targetId}, ${briefId}, ${text}, ${basedOn}, ${version}, ${now},
              ${OPERATOR_EDITOR}
            )`);
        } else {
          yield* query(sql`UPDATE brief_edits
              SET text = ${text}, based_on_revision = ${basedOn},
                  version = ${version}, edited_at = ${now},
                  edited_by = ${OPERATOR_EDITOR}
              WHERE target_id = ${targetId} AND brief_id = ${briefId}
                AND version = ${expected}`);
        }
        const written = yield* briefEdit(targetId, briefId);
        if (written === undefined) {
          return yield* new DatabaseError({
            operation: "transaction",
            reason: `the edit of '${briefId}' was written and then not found`,
            cause: undefined,
          });
        }
        return written;
      }),
    );

  /** Saves this target's text for one brief over `expected`. */
  const saveBriefEdit = (
    targetId: string,
    briefId: string,
    edit: { readonly text: PromptTemplate; readonly basedOnRevision: string },
    expected: number,
  ) => writeBrief(targetId, briefId, expected, edit);

  /** Puts bit's text back for one brief, over `expected`. */
  const resetBriefEdit = (
    targetId: string,
    briefId: string,
    expected: number,
  ) => writeBrief(targetId, briefId, expected, undefined);

  /**
   * Whether this target's goal defaults, and how many of its running or paused goals, name
   * one definition in their planner chain or as their default worker. For the index's
   * "Used by" column (A10 T2), which counts only this target.
   */
  const definitionUse = (
    targetId: string,
    definitionId: string,
  ): Effect.Effect<DefinitionUse, DatabaseError> =>
    Effect.gen(function* () {
      // Written out twice rather than built from a fragment: every statement in this
      // store is one plain parameterised template.
      const goals = yield* query(
        sql<{ count: number }>`SELECT count(*) AS count FROM goals
            WHERE target_id = ${targetId} AND status IN ('running', 'paused')
              AND (json_extract(settings, '$.defaultWorker.definitionId') = ${definitionId}
                OR EXISTS (SELECT 1 FROM json_each(settings, '$.plannerChain') AS link
                           WHERE json_extract(link.value, '$.definitionId') = ${definitionId}))`,
      );
      const defaults = yield* query(
        sql<{ count: number }>`SELECT count(*) AS count FROM goal_defaults
            WHERE target_id = ${targetId}
              AND (json_extract(settings, '$.defaultWorker.definitionId') = ${definitionId}
                OR EXISTS (SELECT 1 FROM json_each(settings, '$.plannerChain') AS link
                           WHERE json_extract(link.value, '$.definitionId') = ${definitionId}))`,
      );
      return {
        defaults: (defaults[0]?.count ?? 0) > 0,
        goals: goals[0]?.count ?? 0,
      };
    });

  return {
    definitionEdits,
    definitionEdit,
    saveDefinitionEdit,
    resetDefinitionEdit,
    briefEdits,
    briefEdit,
    saveBriefEdit,
    resetBriefEdit,
    definitionUse,
  };
});

/** The operations the store spreads into its own service. */
export type PromptOperations = Effect.Success<
  ReturnType<typeof makePromptOperations>
>;
