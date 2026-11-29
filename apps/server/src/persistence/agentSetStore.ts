/**
 * A target's agent definitions as bit holds them (`agent_records`, migration `0026`; the
 * folder and the last scan on `agent_sets`, `0016`), and the edits the retired in-app editor
 * left (`retired_prompt_edits`), as the store reads and writes them (goal port slice F; A10
 * T1–T8, bug-forge D).
 *
 * Spread into {@link ObservationStore} like the other record stores, so every caller reaches
 * them through the one connection the target's file has.
 *
 * - **One record per agent, linked to its file.** A scan copies each definition into its
 *   record ({@link writeAgentScan}), in one transaction with the folder row, so a session
 *   never starts from half a scan. A scan never deletes a record: one whose file is gone is
 *   kept, marked `file_missing`, and still runs on its stored text; one whose file is still
 *   there but broken or unreadable is `file_not_offered` (`0027`), never missing.
 * - **Delete is the only way a record goes** ({@link deleteAgentRecord}): one transaction
 *   that re-reads everything that names the agent, asks the caller's pure plan what to do
 *   with each, and either refuses — changing nothing — or rewrites every setting, drops the
 *   record and logs it on the target's event log.
 */
import {
  AgentFileProblem,
  AgentFileState,
  AgentMark,
  GoalSettings,
  IntentWorker,
  PromptRole,
} from "@bit/contracts";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { OPERATOR_EDITOR } from "./goalSettingsStore";
import { DatabaseError, asDatabaseError } from "./sql";

/** One agent as its record holds it: its fields, its stored text and its file. */
export interface StoredAgent {
  readonly name: string;
  readonly role: PromptRole;
  readonly description: string;
  /** The file's body: the stored text sessions run from (the agent's system prompt). */
  readonly persona: string;
  /** The file it was last read from, relative to `agents/`. */
  readonly file: string;
  /** The raw file text it was last read from; absent for a record carried over by `0026`. */
  readonly fileText?: string | undefined;
  /** Display hash of `fileText` (`agentTextHash`); "" when not known. */
  readonly textHash?: string | undefined;
  readonly loadedAt?: number | undefined;
  readonly firstSeenAt?: number | undefined;
  readonly mark?: AgentMark | null | undefined;
  readonly state?: AgentFileState | undefined;
  readonly claimedBy?: readonly string[] | undefined;
  /** The revision of bit's default bit seeded into its file, if it did. */
  readonly seededRevision?: string | null | undefined;
}

/** A target's folder, its last scan, and the agents bit holds from it. */
export interface StoredAgentSet {
  readonly targetId: string;
  readonly folder: string;
  readonly loadedAt: number | undefined;
  readonly agents: readonly StoredAgent[];
  readonly problems: readonly AgentFileProblem[];
  readonly error: string | undefined;
  /** When the last scan that seeded the folder ran, and how many files it wrote. */
  readonly seededAt?: number | undefined;
  readonly seededCount?: number | undefined;
  /** The old layout's `.md` files the last scan found outside `agents/` (`0027`). */
  readonly ignoredFiles?: readonly string[] | undefined;
}

/** One edit the retired editor left, not yet written out as a file. */
export interface RetiredPromptEdit {
  readonly targetId: string;
  readonly kind: "definition" | "brief";
  readonly recordId: string;
  readonly role: string | undefined;
  readonly description: string | undefined;
  /** The stored template JSON of each moment, or of the brief. */
  readonly opening: string | undefined;
  readonly followUp: string | undefined;
  readonly resume: string | undefined;
  readonly text: string | undefined;
  readonly archived: boolean;
}

/** Everything that may name an agent, read in one go (the delete's and "Used by"'s input). */
export interface AgentUsageSnapshot {
  readonly records: readonly StoredAgent[];
  /** The saved defaults, or `undefined` while the target uses the built-in record. */
  readonly defaults:
    { readonly settings: GoalSettings; readonly version: number } | undefined;
  /** Every goal still running or paused: an ended goal keeps the settings it ended with. */
  readonly goals: readonly {
    readonly goalId: string;
    readonly title: string;
    readonly status: string;
    readonly settings: GoalSettings;
    readonly version: number;
  }[];
  /** Every intent of those goals that names a worker. */
  readonly intents: readonly {
    readonly intentId: string;
    readonly goalId: string;
    readonly question: string;
    readonly workers: readonly IntentWorker[];
    readonly suggestedWorkers: readonly IntentWorker[];
    readonly chainNext: number | null;
  }[];
  /**
   * Import sessions, with the agent each runs as. `ended` is the row's; whether an open one is
   * live is this process's to say (`ImportHolds`, `agentSets.ts`): a crash leaves rows open.
   */
  readonly importSessions: readonly {
    readonly importId: string;
    readonly agentId: string;
    readonly ended: boolean;
  }[];
}

/** What the caller's plan decided a delete does: refuse, or these writes. */
export type AgentDeleteDecision<R> =
  | { readonly _tag: "refused"; readonly refusal: R }
  | {
      readonly _tag: "delete";
      /** `undefined`: the defaults are not touched. */
      readonly defaults: GoalSettings | undefined;
      readonly goals: readonly {
        readonly goalId: string;
        readonly settings: GoalSettings;
      }[];
      readonly intents: readonly {
        readonly intentId: string;
        readonly workers: readonly IntentWorker[];
        readonly suggestedWorkers: readonly IntentWorker[];
        readonly chainNext: number | null;
      }[];
      /** Import sessions to move to another importer: `[importId, agentId]`. */
      readonly importSessions: readonly (readonly [string, string])[];
      /** What the event log records of it. */
      readonly payload: unknown;
    };

const ProblemsJson = Schema.fromJsonString(Schema.Array(AgentFileProblem));
const ClaimedJson = Schema.fromJsonString(Schema.Array(Schema.String));
const SettingsJson = Schema.fromJsonString(GoalSettings);
const WorkersJson = Schema.fromJsonString(Schema.Array(IntentWorker));
const decodeProblems = Schema.decodeUnknownResult(ProblemsJson);
const decodeClaimed = Schema.decodeUnknownOption(ClaimedJson);
const decodeSettings = Schema.decodeUnknownOption(SettingsJson);
const decodeWorkers = Schema.decodeUnknownOption(WorkersJson);
const encodeProblems = Schema.encodeSync(ProblemsJson);
const encodeClaimed = Schema.encodeSync(ClaimedJson);
const encodeSettings = Schema.encodeSync(SettingsJson);
const encodeWorkers = Schema.encodeSync(WorkersJson);
const isRole = Schema.is(PromptRole);
const isState = Schema.is(AgentFileState);
const isMark = Schema.is(AgentMark);

const SetRow = Schema.Struct({
  target_id: Schema.String,
  folder: Schema.String,
  loaded_at: Schema.NullOr(Schema.Finite),
  problems: Schema.String,
  error: Schema.NullOr(Schema.String),
  seeded_at: Schema.NullOr(Schema.Finite),
  seeded_count: Schema.NullOr(Schema.Finite),
  ignored_files: Schema.String,
});

const RecordRow = Schema.Struct({
  name: Schema.String,
  role: Schema.String,
  description: Schema.String,
  body: Schema.String,
  file: Schema.String,
  file_text: Schema.NullOr(Schema.String),
  text_hash: Schema.String,
  loaded_at: Schema.Finite,
  first_seen_at: Schema.Finite,
  mark: Schema.NullOr(Schema.String),
  state: Schema.String,
  claimed_by: Schema.String,
  seeded_revision: Schema.NullOr(Schema.String),
});

const RetiredRow = Schema.Struct({
  target_id: Schema.String,
  kind: Schema.Literals(["definition", "brief"]),
  record_id: Schema.String,
  role: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  opening: Schema.NullOr(Schema.String),
  follow_up: Schema.NullOr(Schema.String),
  resume: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String),
  archived: Schema.Finite,
});

const DefaultsRow = Schema.Struct({
  settings: Schema.String,
  version: Schema.Finite,
});

const GoalRow = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  settings: Schema.String,
  settings_version: Schema.Finite,
});

const IntentRow = Schema.Struct({
  id: Schema.String,
  goal_id: Schema.String,
  question: Schema.String,
  workers: Schema.NullOr(Schema.String),
  suggested_workers: Schema.NullOr(Schema.String),
  chain_next: Schema.NullOr(Schema.Finite),
});

const ImportRow = Schema.Struct({
  import_id: Schema.String,
  agent_id: Schema.String,
  ended_at: Schema.NullOr(Schema.Finite),
});

/** A row as a record; a role this build does not know cannot be one (the CHECK keeps it out). */
const recordOf = (row: typeof RecordRow.Type): StoredAgent | undefined =>
  isRole(row.role)
    ? {
        name: row.name,
        role: row.role,
        description: row.description,
        persona: row.body,
        file: row.file,
        fileText: row.file_text ?? undefined,
        textHash: row.text_hash,
        loadedAt: row.loaded_at,
        firstSeenAt: row.first_seen_at,
        mark: row.mark !== null && isMark(row.mark) ? row.mark : null,
        state: isState(row.state) ? row.state : "loaded",
        claimedBy: Option.getOrElse(decodeClaimed(row.claimed_by), () => []),
        seededRevision: row.seeded_revision,
      }
    : undefined;

export const makeAgentSetOperations = Effect.fnUntraced(function* (deps: {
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

  /** A statement's failure as the store's: a row that will not decode is a query failure too. */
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

  const selectSet = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: SetRow,
    execute: (targetId) =>
      sql`SELECT target_id, folder, loaded_at, problems, error, seeded_at, seeded_count,
                 ignored_files
          FROM agent_sets WHERE target_id = ${targetId}`,
  });

  const selectRecords = SqlSchema.findAll({
    Request: Schema.String,
    Result: RecordRow,
    execute: (targetId) =>
      sql`SELECT name, role, description, body, file, file_text, text_hash, loaded_at,
                 first_seen_at, mark, state, claimed_by, seeded_revision
          FROM agent_records WHERE target_id = ${targetId}
          ORDER BY name`,
  });

  const selectRetired = SqlSchema.findAll({
    Request: Schema.Void,
    Result: RetiredRow,
    execute: () =>
      sql`SELECT target_id, kind, record_id, role, description, opening, follow_up,
                 resume, text, archived
          FROM retired_prompt_edits WHERE written_at IS NULL
          ORDER BY target_id, kind, record_id`,
  });

  const selectDefaults = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: DefaultsRow,
    execute: (targetId) =>
      sql`SELECT settings, version FROM goal_defaults WHERE target_id = ${targetId}`,
  });

  const selectOpenGoals = SqlSchema.findAll({
    Request: Schema.String,
    Result: GoalRow,
    execute: (targetId) =>
      sql`SELECT id, title, status, settings, settings_version FROM goals
          WHERE target_id = ${targetId} AND status IN ('running', 'paused')
          ORDER BY created_at, id`,
  });

  const selectIntents = SqlSchema.findAll({
    Request: Schema.String,
    Result: IntentRow,
    execute: (targetId) =>
      sql`SELECT intents.id AS id, intents.goal_id AS goal_id, intents.question AS question,
                 intents.workers AS workers, intents.suggested_workers AS suggested_workers,
                 intents.chain_next AS chain_next
          FROM intents JOIN goals ON goals.id = intents.goal_id
          WHERE intents.target_id = ${targetId} AND goals.status IN ('running', 'paused')
            AND (intents.workers IS NOT NULL OR intents.suggested_workers IS NOT NULL)
          ORDER BY intents.created_at, intents.id`,
  });

  const selectImports = SqlSchema.findAll({
    Request: Schema.String,
    Result: ImportRow,
    execute: (targetId) =>
      sql`SELECT import_id, agent_id, ended_at FROM import_sessions
          WHERE target_id = ${targetId} ORDER BY opened_at, import_id`,
  });

  const records = (targetId: string) =>
    Effect.map(query(selectRecords(targetId)), (rows) =>
      rows.flatMap((row) => {
        const record = recordOf(row);
        return record === undefined ? [] : [record];
      }),
    );

  /**
   * The target's folder and records, or `undefined` before its first scan. A stored problem
   * list this build cannot read is read as empty with the reason as the error.
   */
  const agentSet = Effect.fn("AgentSetStore.agentSet")(function* (
    targetId: string,
  ) {
    const found = yield* query(selectSet(targetId));
    const agents = yield* records(targetId);
    if (Option.isNone(found))
      return agents.length === 0
        ? undefined
        : ({
            targetId,
            folder: "",
            loadedAt: undefined,
            agents,
            problems: [],
            error: undefined,
          } satisfies StoredAgentSet);
    const row = found.value;
    const problems = decodeProblems(row.problems);
    return {
      targetId: row.target_id,
      folder: row.folder,
      loadedAt: row.loaded_at ?? undefined,
      agents,
      problems: problems._tag === "Success" ? problems.success : [],
      error:
        problems._tag === "Failure"
          ? "the stored list of files not offered could not be read by this build; press Refresh to scan the folder again"
          : (row.error ?? undefined),
      seededAt: row.seeded_at ?? undefined,
      seededCount: row.seeded_count ?? undefined,
      ignoredFiles: Option.getOrElse(
        decodeClaimed(row.ignored_files),
        () => [],
      ),
    } satisfies StoredAgentSet;
  });

  const upsertSet = (set: StoredAgentSet) =>
    query(sql`INSERT INTO agent_sets
                (target_id, folder, loaded_at, agents, problems, error, seeded_at, seeded_count,
                 ignored_files)
              VALUES (${set.targetId}, ${set.folder}, ${set.loadedAt ?? null}, '[]',
                      ${encodeProblems(set.problems)}, ${set.error ?? null},
                      ${set.seededAt ?? null}, ${set.seededCount ?? null},
                      ${encodeClaimed(set.ignoredFiles ?? [])})
              ON CONFLICT (target_id) DO UPDATE SET
                folder = excluded.folder, loaded_at = excluded.loaded_at,
                agents = '[]', problems = excluded.problems, error = excluded.error,
                seeded_at = excluded.seeded_at, seeded_count = excluded.seeded_count,
                ignored_files = excluded.ignored_files`);

  const upsertRecord = (targetId: string, agent: StoredAgent, now: number) =>
    query(sql`INSERT INTO agent_records
                (target_id, name, role, description, body, file, file_text, text_hash,
                 loaded_at, first_seen_at, mark, state, claimed_by, seeded_revision)
              VALUES (${targetId}, ${agent.name}, ${agent.role}, ${agent.description},
                      ${agent.persona}, ${agent.file}, ${agent.fileText ?? null},
                      ${agent.textHash ?? ""}, ${agent.loadedAt ?? now},
                      ${agent.firstSeenAt ?? agent.loadedAt ?? now}, ${agent.mark ?? null},
                      ${agent.state ?? "loaded"}, ${encodeClaimed(agent.claimedBy ?? [])},
                      ${agent.seededRevision ?? null})
              ON CONFLICT (target_id, name) DO UPDATE SET
                role = excluded.role, description = excluded.description,
                body = excluded.body, file = excluded.file, file_text = excluded.file_text,
                text_hash = excluded.text_hash, loaded_at = excluded.loaded_at,
                first_seen_at = excluded.first_seen_at, mark = excluded.mark,
                state = excluded.state, claimed_by = excluded.claimed_by,
                seeded_revision = excluded.seeded_revision`);

  /**
   * Writes one scan: the folder row, and every record it read or marked, in one transaction.
   * Records the scan did not list are left as they are.
   */
  const writeAgentScan = Effect.fn("AgentSetStore.writeAgentScan")(function* (
    set: Omit<StoredAgentSet, "agents">,
    agents: readonly StoredAgent[],
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* transaction(
      Effect.gen(function* () {
        yield* upsertSet({ ...set, agents: [] });
        for (const agent of agents)
          yield* upsertRecord(set.targetId, agent, now);
      }),
    );
  });

  /**
   * Replaces the target's whole set: its folder row, and exactly these records (any other is
   * removed). What a test's fixture stores in place of a scan.
   */
  const saveAgentSet = Effect.fn("AgentSetStore.saveAgentSet")(function* (
    set: StoredAgentSet,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* transaction(
      Effect.gen(function* () {
        yield* upsertSet(set);
        yield* query(
          sql`DELETE FROM agent_records WHERE target_id = ${set.targetId}`,
        );
        for (const agent of set.agents)
          yield* upsertRecord(
            set.targetId,
            { ...agent, loadedAt: agent.loadedAt ?? set.loadedAt ?? now },
            now,
          );
      }),
    );
  });

  /** Everything that may name an agent: the input of "Used by" and of a delete's plan. */
  const usageSnapshot = (targetId: string) =>
    Effect.gen(function* () {
      const held = yield* records(targetId);
      const defaultsRow = yield* query(selectDefaults(targetId));
      const defaults = Option.flatMap(defaultsRow, (row) =>
        Option.map(decodeSettings(row.settings), (settings) => ({
          settings,
          version: row.version,
        })),
      );
      const goals = (yield* query(selectOpenGoals(targetId))).flatMap((row) =>
        Option.match(decodeSettings(row.settings), {
          onNone: () => [],
          onSome: (settings) => [
            {
              goalId: row.id,
              title: row.title,
              status: row.status,
              settings,
              version: row.settings_version,
            },
          ],
        }),
      );
      const workersOf = (json: string | null) =>
        json === null ? [] : Option.getOrElse(decodeWorkers(json), () => []);
      const intents = (yield* query(selectIntents(targetId))).map((row) => ({
        intentId: row.id,
        goalId: row.goal_id,
        question: row.question,
        workers: workersOf(row.workers),
        suggestedWorkers: workersOf(row.suggested_workers),
        chainNext: row.chain_next,
      }));
      const importSessions = (yield* query(selectImports(targetId))).map(
        (row) => ({
          importId: row.import_id,
          agentId: row.agent_id,
          ended: row.ended_at !== null,
        }),
      );
      return {
        records: held,
        defaults: Option.getOrUndefined(defaults),
        goals,
        intents,
        importSessions,
      } satisfies AgentUsageSnapshot;
    });

  /** "Used by" and the delete's plan, read outside any transaction. */
  const agentUsage = Effect.fn("AgentSetStore.agentUsage")(function* (
    targetId: string,
  ) {
    return yield* usageSnapshot(targetId);
  });

  /**
   * Deletes `name`'s record and removes it from every setting that names it, in **one
   * transaction** (A10 T7b): the snapshot is read inside it, `plan` decides, and either
   * nothing is written (`refused`, answered as is) or every write and the record's removal
   * commit together, with an `agent.deleted` event on the target's log. `undefined` when no
   * such record is held.
   */
  const deleteAgentRecord = <R>(
    targetId: string,
    name: string,
    plan: (
      snapshot: AgentUsageSnapshot,
      agent: StoredAgent,
    ) => AgentDeleteDecision<R>,
  ) =>
    transaction(
      Effect.gen(function* () {
        const snapshot = yield* usageSnapshot(targetId);
        const agent = snapshot.records.find((each) => each.name === name);
        if (agent === undefined) return undefined;
        const decision = plan(snapshot, agent);
        if (decision._tag === "refused") return decision;
        const now = yield* Clock.currentTimeMillis;
        if (decision.defaults !== undefined) {
          const version = (snapshot.defaults?.version ?? 0) + 1;
          const encoded = encodeSettings(decision.defaults);
          yield* query(sql`INSERT INTO goal_defaults
                             (target_id, settings, version, updated_at, updated_by)
                           VALUES (${targetId}, ${encoded}, ${version}, ${now},
                                   ${OPERATOR_EDITOR})
                           ON CONFLICT (target_id) DO UPDATE SET
                             settings = excluded.settings, version = excluded.version,
                             updated_at = excluded.updated_at,
                             updated_by = excluded.updated_by`);
        }
        for (const goal of decision.goals)
          yield* query(sql`UPDATE goals
                           SET settings = ${encodeSettings(goal.settings)},
                               settings_version = settings_version + 1
                           WHERE id = ${goal.goalId}`);
        for (const intent of decision.intents)
          yield* query(sql`UPDATE intents
                           SET workers = ${encodeWorkers(intent.workers)},
                               suggested_workers = ${encodeWorkers(intent.suggestedWorkers)},
                               chain_next = ${intent.chainNext}
                           WHERE id = ${intent.intentId}`);
        for (const [importId, agentId] of decision.importSessions)
          yield* query(sql`UPDATE import_sessions SET agent_id = ${agentId}
                           WHERE import_id = ${importId}`);
        yield* query(sql`DELETE FROM agent_records
                         WHERE target_id = ${targetId} AND name = ${name}`);
        yield* deps
          .appendEvent({
            kind: "agent.deleted",
            targetId,
            callerScope: null,
            intentId: null,
            attemptId: null,
            operation: "delete_agent",
            operationId: null,
            subjectId: name,
            payload: decision.payload,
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
        return decision;
      }),
    );

  /** Every retired edit not yet written out, for the first scan's export. */
  const retiredPromptEdits = Effect.fn("AgentSetStore.retiredPromptEdits")(
    function* () {
      const rows = yield* query(selectRetired(undefined));
      return rows.map((row): RetiredPromptEdit => ({
        targetId: row.target_id,
        kind: row.kind,
        recordId: row.record_id,
        role: row.role ?? undefined,
        description: row.description ?? undefined,
        opening: row.opening ?? undefined,
        followUp: row.follow_up ?? undefined,
        resume: row.resume ?? undefined,
        text: row.text ?? undefined,
        archived: row.archived === 1,
      }));
    },
  );

  /** Stamps a target's retired edits written: they are files now, and are not written again. */
  const markRetiredWritten = Effect.fn("AgentSetStore.markRetiredWritten")(
    function* (targetId: string, at: number) {
      yield* sql`UPDATE retired_prompt_edits SET written_at = ${at}
                 WHERE target_id = ${targetId} AND written_at IS NULL`.pipe(
        query,
      );
    },
  );

  return {
    agentSet,
    saveAgentSet,
    writeAgentScan,
    agentUsage,
    deleteAgentRecord,
    retiredPromptEdits,
    markRetiredWritten,
  };
});

export type AgentSetOperations = Effect.Success<
  ReturnType<typeof makeAgentSetOperations>
>;

export type { DatabaseError };
