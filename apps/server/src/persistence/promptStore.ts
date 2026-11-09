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
 *   its text is bit's (`@bit/prompts`).
 * - **A definition's parts are stored one by one** (fix 1): the description and each moment,
 *   `NULL` while that part follows bit's text, each with the revision of bit's text it
 *   started from. Editing the opening leaves the follow-up and resume following bit.
 * - **`version` guards concurrent edits** (A10 T7): every save and reset names the version
 *   its editor started from and is refused over any other, with who saved last and when. The
 *   check reads only plain columns, so it works on a row whose text cannot be decoded.
 * - **A reset keeps the row and clears its parts**, so its version keeps counting and an old
 *   token can never match again.
 * - **No history.** Saving replaces the text.
 * - **A stored text is decoded row by row.** A row this build cannot read is reported as
 *   `unreadable` with the reason — it does not fail the reads of every other row, and it is
 *   never silently read as bit's text. Reset overwrites it without decoding it.
 */
import {
  PromptTemplate,
  type PromptMoment,
  type PromptRole,
} from "@bit/contracts";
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

/** A stored text this build cannot read. Its message says which row and why, in words. */
export class PromptRowError extends Schema.TaggedError<PromptRowError>()(
  "PromptRowError",
  { table: Schema.String, rowId: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    // A custom challenger or worker has no built-in text to reset to (slice 5b fix 1, L4).
    const custom = /^(challenger|worker)-./.test(this.rowId);
    return custom
      ? `this target's custom definition '${this.rowId}' cannot be used: ${this.detail}. Open it in Target settings › Agents and save its text again, or archive it`
      : `this target's stored text for '${this.rowId}' (${this.table}) cannot be read by this build: ${this.detail}. Reset it to bit's text in Target settings to use it again`;
  }
}

/** One edited part: its value and the revision of bit's text it started from. */
export interface StoredPart<A> {
  readonly value: A;
  /** `null` for a part with no built-in to follow (a later slice's customs). */
  readonly basedOnRevision: string | null;
}

/** One target's edit of one agent definition. A part that is absent follows bit's text. */
export interface StoredDefinitionEdit {
  readonly definitionId: string;
  readonly role: PromptRole;
  readonly description: StoredPart<string> | undefined;
  readonly moments: Readonly<
    Partial<Record<PromptMoment, StoredPart<PromptTemplate>>>
  >;
  readonly archived: boolean;
  readonly version: number;
  readonly editedAt: number;
  readonly editedBy: string;
  /** Why the row's text cannot be read, when it cannot. Its parts are then empty. */
  readonly unreadable: string | undefined;
}

/** One target's edit of one handoff brief. */
export interface StoredBriefEdit {
  readonly briefId: string;
  /** The edited text, or `undefined` while it follows bit's. */
  readonly text: StoredPart<PromptTemplate> | undefined;
  readonly version: number;
  readonly editedAt: number;
  readonly editedBy: string;
  readonly unreadable: string | undefined;
}

/** What a save writes: each part's value, or `null` to follow bit's text. */
export interface DefinitionParts {
  readonly description: StoredPart<string> | null;
  readonly opening: StoredPart<PromptTemplate> | null;
  readonly followUp: StoredPart<PromptTemplate> | null;
  readonly resume: StoredPart<PromptTemplate> | null;
}

const TemplateJson = Schema.fromJsonString(PromptTemplate);
const encodeTemplate = Schema.encodeSync(TemplateJson);
const decodeTemplate = Schema.decodeUnknownResult(TemplateJson);

const Role = Schema.Literals([
  "importer",
  "goal",
  "main",
  "worker",
  "challenger",
]);

const DefinitionRow = Schema.Struct({
  definition_id: Schema.String,
  role: Schema.String,
  description: Schema.NullOr(Schema.String),
  description_revision: Schema.NullOr(Schema.String),
  opening: Schema.NullOr(Schema.String),
  opening_revision: Schema.NullOr(Schema.String),
  follow_up: Schema.NullOr(Schema.String),
  follow_up_revision: Schema.NullOr(Schema.String),
  resume: Schema.NullOr(Schema.String),
  resume_revision: Schema.NullOr(Schema.String),
  archived: Schema.Int,
  version: Schema.Int,
  edited_at: Schema.Finite,
  edited_by: Schema.String,
});
type DefinitionRow = typeof DefinitionRow.Type;

const BriefRow = Schema.Struct({
  brief_id: Schema.String,
  text: Schema.NullOr(Schema.String),
  based_on_revision: Schema.NullOr(Schema.String),
  version: Schema.Int,
  edited_at: Schema.Finite,
  edited_by: Schema.String,
});
type BriefRow = typeof BriefRow.Type;

/** The plain columns a version check reads: never anything that has to decode. */
const TokenRow = Schema.Struct({
  version: Schema.Int,
  edited_at: Schema.Finite,
  edited_by: Schema.String,
});

const Key = Schema.Struct({ targetId: Schema.String, id: Schema.String });

/** The moments, by the column each is stored in. */
const MOMENT_COLUMNS = [
  ["opening", "opening", "opening_revision"],
  ["followUp", "follow_up", "follow_up_revision"],
  ["resume", "resume", "resume_revision"],
] as const;

/** How many of a target's goals, and whether its saved defaults, name one definition. */
export interface DefinitionUse {
  /** Whether the target's **saved** goal defaults name it. */
  readonly defaults: boolean;
  /** Whether the target has saved goal defaults at all. */
  readonly defaultsSaved: boolean;
  /** Running and paused goals. */
  readonly goals: number;
  /**
   * Open and claimed intents whose chain names it (goal-loop slice 5b): the main agent's
   * workers or the operator's suggested ones. Only a worker is ever named there.
   */
  readonly intents: number;
}

/** An open or claimed intent whose chain names a definition (goal-loop slice 5b). */
export interface IntentNaming {
  readonly intent_id: string;
  readonly goal_id: string;
  readonly goal_title: string | null;
  readonly question: string;
  readonly status: string;
  /** The main agent's workers, JSON (`IntentWorker[]`), or null. */
  readonly workers: string | null;
  /** The operator's suggested workers, JSON, or null. */
  readonly suggested_workers: string | null;
}

/** A row read into its parts, each decoded on its own; any part that fails marks the row. */
const definitionOf = (row: DefinitionRow): StoredDefinitionEdit => {
  const problems: string[] = [];
  const role = Schema.decodeUnknownResult(Role)(row.role);
  if (role._tag === "Failure")
    problems.push(`role '${row.role}' is not one bit has`);
  const moments: Partial<Record<PromptMoment, StoredPart<PromptTemplate>>> = {};
  for (const [moment, column, revision] of MOMENT_COLUMNS) {
    const stored = row[column];
    if (stored === null) continue;
    const decoded = decodeTemplate(stored);
    if (decoded._tag === "Failure") {
      problems.push(
        `its ${moment} text does not decode (${String(decoded.failure)})`,
      );
      continue;
    }
    moments[moment] = {
      value: decoded.success,
      basedOnRevision: row[revision],
    };
  }
  const unreadable = problems.length === 0 ? undefined : problems.join("; ");
  return {
    definitionId: row.definition_id,
    role: role._tag === "Success" ? role.success : "importer",
    description:
      unreadable !== undefined || row.description === null
        ? undefined
        : { value: row.description, basedOnRevision: row.description_revision },
    moments: unreadable === undefined ? moments : {},
    archived: row.archived === 1,
    version: row.version,
    editedAt: row.edited_at,
    editedBy: row.edited_by,
    unreadable,
  };
};

const briefOf = (row: BriefRow): StoredBriefEdit => {
  if (row.text === null)
    return {
      briefId: row.brief_id,
      text: undefined,
      version: row.version,
      editedAt: row.edited_at,
      editedBy: row.edited_by,
      unreadable: undefined,
    };
  const decoded = decodeTemplate(row.text);
  return {
    briefId: row.brief_id,
    text:
      decoded._tag === "Success"
        ? { value: decoded.success, basedOnRevision: row.based_on_revision }
        : undefined,
    version: row.version,
    editedAt: row.edited_at,
    editedBy: row.edited_by,
    unreadable:
      decoded._tag === "Success"
        ? undefined
        : `its text does not decode (${String(decoded.failure)})`,
  };
};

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
      sql`SELECT definition_id, role, description, description_revision, opening,
                 opening_revision, follow_up, follow_up_revision, resume,
                 resume_revision, archived, version, edited_at, edited_by
            FROM agent_definition_edits WHERE target_id = ${targetId}
            ORDER BY definition_id`,
  });

  const selectDefinition = SqlSchema.findOneOption({
    Request: Key,
    Result: DefinitionRow,
    execute: (key) =>
      sql`SELECT definition_id, role, description, description_revision, opening,
                 opening_revision, follow_up, follow_up_revision, resume,
                 resume_revision, archived, version, edited_at, edited_by
            FROM agent_definition_edits
            WHERE target_id = ${key.targetId} AND definition_id = ${key.id}`,
  });

  const definitionToken = SqlSchema.findOneOption({
    Request: Key,
    Result: TokenRow,
    execute: (key) =>
      sql`SELECT version, edited_at, edited_by FROM agent_definition_edits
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

  const briefToken = SqlSchema.findOneOption({
    Request: Key,
    Result: TokenRow,
    execute: (key) =>
      sql`SELECT version, edited_at, edited_by FROM brief_edits
            WHERE target_id = ${key.targetId} AND brief_id = ${key.id}`,
  });

  /** Every definition this target has a row for, each decoded on its own. */
  const definitionEdits = (
    targetId: string,
  ): Effect.Effect<readonly StoredDefinitionEdit[], DatabaseError> =>
    Effect.map(query(selectDefinitions(targetId)), (rows) =>
      rows.map(definitionOf),
    );

  /** One definition's row, or `undefined` while this target has never edited it. */
  const definitionEdit = (
    targetId: string,
    definitionId: string,
  ): Effect.Effect<StoredDefinitionEdit | undefined, DatabaseError> =>
    Effect.map(
      query(selectDefinition({ targetId, id: definitionId })),
      (row) => (Option.isNone(row) ? undefined : definitionOf(row.value)),
    );

  /** Every brief this target has a row for, each decoded on its own. */
  const briefEdits = (
    targetId: string,
  ): Effect.Effect<readonly StoredBriefEdit[], DatabaseError> =>
    Effect.map(query(selectBriefs(targetId)), (rows) => rows.map(briefOf));

  /** One brief's row, or `undefined` while this target has never edited it. */
  const briefEdit = (
    targetId: string,
    briefId: string,
  ): Effect.Effect<StoredBriefEdit | undefined, DatabaseError> =>
    Effect.map(query(selectBrief({ targetId, id: briefId })), (row) =>
      Option.isNone(row) ? undefined : briefOf(row.value),
    );

  const stale = (
    record: string,
    expected: number,
    current: Option.Option<typeof TokenRow.Type>,
  ) =>
    new PromptEditConflict({
      record,
      expected,
      current: Option.isSome(current) ? current.value.version : 0,
      savedAt: Option.isSome(current) ? current.value.edited_at : null,
      savedBy: Option.isSome(current) ? current.value.edited_by : null,
    });

  const encodePart = (part: StoredPart<PromptTemplate> | null) =>
    part === null ? null : encodeTemplate(part.value);

  /**
   * Writes a definition's parts at `expected + 1`, in one transaction with its version
   * check. A reset is every part `null`; "Use bit's new text" is the changed parts `null`.
   */
  const writeDefinition = (
    targetId: string,
    definitionId: string,
    role: PromptRole,
    parts: DefinitionParts,
    expected: number,
  ): Effect.Effect<StoredDefinitionEdit, DatabaseError | PromptEditConflict> =>
    transaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const token = yield* query(
          definitionToken({ targetId, id: definitionId }),
        );
        const current = Option.isSome(token) ? token.value.version : 0;
        if (current !== expected) {
          return yield* stale(definitionId, expected, token);
        }
        const version = expected + 1;
        const description = parts.description?.value ?? null;
        const descriptionRevision = parts.description?.basedOnRevision ?? null;
        const opening = encodePart(parts.opening);
        const openingRevision = parts.opening?.basedOnRevision ?? null;
        const followUp = encodePart(parts.followUp);
        const followUpRevision = parts.followUp?.basedOnRevision ?? null;
        const resume = encodePart(parts.resume);
        const resumeRevision = parts.resume?.basedOnRevision ?? null;
        if (Option.isNone(token)) {
          yield* query(sql`INSERT INTO agent_definition_edits (
              target_id, definition_id, role, description, description_revision,
              opening, opening_revision, follow_up, follow_up_revision, resume,
              resume_revision, archived, version, edited_at, edited_by
            ) VALUES (
              ${targetId}, ${definitionId}, ${role}, ${description},
              ${descriptionRevision}, ${opening}, ${openingRevision}, ${followUp},
              ${followUpRevision}, ${resume}, ${resumeRevision}, 0, ${version}, ${now},
              ${OPERATOR_EDITOR}
            )`);
        } else {
          yield* query(sql`UPDATE agent_definition_edits
              SET role = ${role}, description = ${description},
                  description_revision = ${descriptionRevision},
                  opening = ${opening}, opening_revision = ${openingRevision},
                  follow_up = ${followUp}, follow_up_revision = ${followUpRevision},
                  resume = ${resume}, resume_revision = ${resumeRevision},
                  version = ${version}, edited_at = ${now},
                  edited_by = ${OPERATOR_EDITOR}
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

  /** Saves this target's parts for one definition over `expected`. */
  /**
   * Archives or restores a custom definition (A10 T8), guarded by its version like a save.
   * Only a row that exists can be archived: a built-in nobody edited has none, and the
   * caller refuses built-ins anyway.
   */
  const setDefinitionArchived = (
    targetId: string,
    definitionId: string,
    archived: boolean,
    expected: number,
  ): Effect.Effect<StoredDefinitionEdit, DatabaseError | PromptEditConflict> =>
    transaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const token = yield* query(
          definitionToken({ targetId, id: definitionId }),
        );
        const current = Option.isSome(token) ? token.value.version : 0;
        if (Option.isNone(token) || current !== expected) {
          return yield* stale(definitionId, expected, token);
        }
        yield* query(sql`UPDATE agent_definition_edits
            SET archived = ${archived ? 1 : 0}, version = ${expected + 1},
                edited_at = ${now}, edited_by = ${OPERATOR_EDITOR}
            WHERE target_id = ${targetId} AND definition_id = ${definitionId}
              AND version = ${expected}`);
        const written = yield* definitionEdit(targetId, definitionId);
        if (written === undefined) {
          return yield* new DatabaseError({
            operation: "transaction",
            reason: `'${definitionId}' was archived and then not found`,
            cause: undefined,
          });
        }
        return written;
      }),
    );

  const saveDefinitionEdit = (
    targetId: string,
    definitionId: string,
    role: PromptRole,
    parts: DefinitionParts,
    expected: number,
  ) => writeDefinition(targetId, definitionId, role, parts, expected);

  /** Puts bit's text back for every part of one definition, over `expected`. */
  const resetDefinitionEdit = (
    targetId: string,
    definitionId: string,
    role: PromptRole,
    expected: number,
  ) =>
    writeDefinition(
      targetId,
      definitionId,
      role,
      { description: null, opening: null, followUp: null, resume: null },
      expected,
    );

  /** Writes a brief's row at `expected + 1`, or resets it. One transaction. */
  const writeBrief = (
    targetId: string,
    briefId: string,
    expected: number,
    edit: StoredPart<PromptTemplate> | undefined,
  ): Effect.Effect<StoredBriefEdit, DatabaseError | PromptEditConflict> =>
    transaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const token = yield* query(briefToken({ targetId, id: briefId }));
        const current = Option.isSome(token) ? token.value.version : 0;
        if (current !== expected) {
          return yield* stale(briefId, expected, token);
        }
        const version = expected + 1;
        const text = edit === undefined ? null : encodeTemplate(edit.value);
        const basedOn = edit?.basedOnRevision ?? null;
        if (Option.isNone(token)) {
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
    edit: StoredPart<PromptTemplate>,
    expected: number,
  ) => writeBrief(targetId, briefId, expected, edit);

  /** Puts bit's text back for one brief, over `expected`. */
  const resetBriefEdit = (
    targetId: string,
    briefId: string,
    expected: number,
  ) => writeBrief(targetId, briefId, expected, undefined);

  /**
   * Whether this target's saved goal defaults, and how many of its running or paused goals,
   * name one definition in their planner chain or as their default worker. For the index's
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
        sql<{ saved: number; names: number }>`SELECT count(*) AS saved,
              coalesce(sum(
                json_extract(settings, '$.defaultWorker.definitionId') = ${definitionId}
                OR EXISTS (SELECT 1 FROM json_each(settings, '$.plannerChain') AS link
                           WHERE json_extract(link.value, '$.definitionId') = ${definitionId})
              ), 0) AS names
            FROM goal_defaults WHERE target_id = ${targetId}`,
      );
      const intents = yield* query(
        sql<{ count: number }>`SELECT count(*) AS count FROM intents
            WHERE target_id = ${targetId} AND status IN ('open', 'claimed')
              AND (EXISTS (SELECT 1 FROM json_each(coalesce(workers, '[]')) AS link
                           WHERE json_extract(link.value, '$.definitionId') = ${definitionId})
                OR EXISTS (SELECT 1 FROM json_each(coalesce(suggested_workers, '[]')) AS link
                           WHERE json_extract(link.value, '$.definitionId') = ${definitionId}))`,
      );
      return {
        defaults: (defaults[0]?.names ?? 0) > 0,
        defaultsSaved: (defaults[0]?.saved ?? 0) > 0,
        goals: goals[0]?.count ?? 0,
        intents: intents[0]?.count ?? 0,
      };
    });

  /**
   * The open and claimed intents whose chain names a definition (goal-loop slice 5b), for
   * the archive dialog's "used by": oldest first.
   */
  const intentsNaming = (
    targetId: string,
    definitionId: string,
  ): Effect.Effect<readonly IntentNaming[], DatabaseError> =>
    query(
      sql<IntentNaming>`SELECT intents.id AS intent_id, intents.goal_id AS goal_id,
            goals.title AS goal_title, intents.question AS question,
            intents.status AS status, intents.workers AS workers,
            intents.suggested_workers AS suggested_workers
          FROM intents LEFT JOIN goals ON goals.id = intents.goal_id
          WHERE intents.target_id = ${targetId} AND intents.status IN ('open', 'claimed')
            AND (EXISTS (SELECT 1 FROM json_each(coalesce(intents.workers, '[]')) AS link
                         WHERE json_extract(link.value, '$.definitionId') = ${definitionId})
              OR EXISTS (SELECT 1 FROM json_each(coalesce(intents.suggested_workers, '[]')) AS link
                         WHERE json_extract(link.value, '$.definitionId') = ${definitionId}))
          ORDER BY intents.created_at, intents.id`,
    );

  return {
    definitionEdits,
    definitionEdit,
    saveDefinitionEdit,
    resetDefinitionEdit,
    setDefinitionArchived,
    briefEdits,
    briefEdit,
    saveBriefEdit,
    resetBriefEdit,
    definitionUse,
    intentsNaming,
  };
});

/** The operations the store spreads into its own service. */
export type PromptOperations = Effect.Success<
  ReturnType<typeof makePromptOperations>
>;
