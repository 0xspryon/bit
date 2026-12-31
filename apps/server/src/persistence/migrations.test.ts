/**
 * Tests both migration chains against real SQLite files.
 *
 * Nothing here checks SQL identifiers or placeholders at compile time, so every statement
 * has to be executed. Each chain has to hold up four ways:
 *
 * 1. A fresh database replays the chain and ends up with **exactly** the schema committed
 *    in `expectedSchema.hunt.txt` / `expectedSchema.control.txt` — every object, column,
 *    index and foreign key.
 * 2. Running it again applies nothing.
 * 3. The constraints the schema carries are constraints the database enforces, not
 *    properties of the statements we happen to have written.
 * 4. A migration that fails leaves neither its schema change nor its journal row, and the
 *    database is still usable afterwards.
 *
 * ## Why (1) exists, and what its absence cost
 *
 * Until the chains were collapsed to baselines there was no such test, and the gap was not
 * theoretical: `0014_attempt_harness_instance` had been inserted into the middle of the old
 * list after databases had recorded id 14 as something else, so the migrator — which skips
 * every entry at or below the highest applied id — never ran it on those files.
 * `attempts.harness_instance_id` was simply missing on a database whose journal reported
 * itself current. 1588 passing tests did not see it, because every one of them either built
 * a fresh file (where the column appears) or asserted a *subset* of the schema. The route
 * that eventually selected the column answered `500`.
 *
 * A full-schema equality check catches that class on the first run, and it catches the
 * ordinary version too: an appended migration whose effect nobody wrote down.
 *
 * **To update an expectation after appending a migration**, run the suite with
 * `BIT_UPDATE_SCHEMA_EXPECTATION=1`; the files are rewritten and the change shows up as a
 * reviewable diff. Never hand-edit them.
 *
 * Nothing here touches `apps/server/.runtime/`. Every test gets a fresh temporary file.
 */
import { historyLine } from "../http/intentViews";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { SqliteMigrator } from "@effect/sql-sqlite-bun";

import { CONTROL_MIGRATIONS, migrateControl } from "./controlMigrations";
import { builtInGoalSettings } from "@bit/contracts";
import { multiCaseInput } from "./fixtures";
import { ObservationStore } from "./store";

import {
  BUILT_IN_GOAL_SETTINGS_0005,
  MIGRATIONS,
  migrate,
  migrationLoader,
  runMigrations,
} from "./migrations";
import { DatabaseError, sqliteLayer } from "./sql";

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-migrate-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const withSql = <A, E>(
  path: string,
  use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, SqlClient.SqlClient>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(SqlClient.SqlClient, use).pipe(
        Effect.provide(sqliteLayer(path)),
      ),
    ),
  );

/** Runs one chain against a file and keeps the failure, for the rollback assertions. */
const runChain = (path: string, loader: SqliteMigrator.Loader) =>
  Effect.runPromise(
    Effect.result(
      Effect.scoped(
        runMigrations({ loader }).pipe(Effect.provide(sqliteLayer(path))),
      ),
    ),
  );

interface JournalRow {
  readonly migration_id: number;
  readonly name: string;
}

const journalOf = (sql: SqlClient.SqlClient) =>
  sql<JournalRow>`SELECT migration_id, name FROM effect_sql_migrations
    ORDER BY migration_id`;

const columnsOf = (sql: SqlClient.SqlClient, table: string) =>
  Effect.map(
    sql.unsafe<{ name: string }>(`PRAGMA table_info(${table})`),
    (rows) => rows.map((row) => row.name).sort(),
  );

const tablesOf = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table'
      ORDER BY name`,
    (rows) => rows.map((row) => row.name),
  );

/**
 * The ids a chain declares, as `[id, name]`, derived rather than written out.
 *
 * Appending an entry therefore does not mean editing a full-chain assertion — the one
 * thing a derived list cannot check is the *effect* of the entries, which is what the
 * schema expectation below is for.
 */
const chainOf = (migrations: Record<string, unknown>) =>
  Object.keys(migrations).map((key) => {
    const match = /^(\d+)_(.+)$/.exec(key);
    if (match === null) throw new Error(`migration key ${key} has no id`);
    return [Number(match[1]), match[2] ?? ""] as const;
  });

const HUNT_CHAIN = chainOf(MIGRATIONS);
const CONTROL_CHAIN = chainOf(CONTROL_MIGRATIONS);
const labelsOf = (chain: ReadonlyArray<readonly [number, string]>) =>
  chain.map(([id, name]) => `${String(id)}_${name}`);

/**
 * An id far above either chain, for the deliberately broken entries.
 *
 * It has to be above every real id or the migrator would skip it (it applies only ids
 * greater than the highest applied), and it must not collide with an id a chain may grow
 * into, which is why it is 99 rather than "one more than the last one".
 */
const BROKEN_ID = "0099";

// ---------------------------------------------------------------------------
// The schema the chain produces, dumped whole and compared to a committed file
// ---------------------------------------------------------------------------

/**
 * Every schema object, column, index column list and foreign key in one text block.
 *
 * Three deliberate choices about what does and does not register as a difference:
 *
 * - `sqlite_master.sql` is normalised to single spaces and compared as text, because a
 *   `CHECK` constraint exists **only** in that text — no pragma reports one — and losing
 *   one silently is exactly what this test must refuse.
 * - Columns are listed **sorted by name**, with type, nullability, default and
 *   primary-key position. Declaration order is not semantically meaningful in SQLite and
 *   is already pinned by the `CREATE TABLE` text above.
 * - Indexes are listed by `pragma_index_xinfo` and foreign keys by
 *   `pragma_foreign_key_list`, so uniqueness, partiality, collation, direction, and the
 *   on-update/on-delete actions are checked structurally rather than through the SQL text
 *   they happen to be spelled in.
 */
const dumpSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const objects = yield* sql<{
    type: string;
    name: string;
    tbl_name: string;
    sql: string | null;
  }>`SELECT type, name, tbl_name, sql FROM sqlite_master
       WHERE name NOT LIKE 'sqlite_%'
       ORDER BY type, name`;
  const out: string[] = [];
  for (const object of objects) {
    out.push(`## ${object.type} ${object.name} (on ${object.tbl_name})`);
    out.push((object.sql ?? "").replace(/\s+/g, " ").trim());
  }
  const tables = objects
    .filter((object) => object.type === "table")
    .map((object) => object.name)
    .sort();
  for (const table of tables) {
    const columns = yield* sql<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }>`SELECT name, type, "notnull", dflt_value, pk
         FROM pragma_table_info(${table}) ORDER BY name`;
    out.push(`## columns ${table}`);
    for (const column of columns) {
      out.push(
        `  ${column.name} ${column.type} notnull=${String(column.notnull)}` +
          ` default=${column.dflt_value ?? "-"} pk=${String(column.pk)}`,
      );
    }
  }
  for (const table of tables) {
    const indexes = yield* sql<{
      name: string;
      unique: number;
      origin: string;
      partial: number;
    }>`SELECT name, "unique", origin, partial
         FROM pragma_index_list(${table}) ORDER BY name`;
    const foreignKeys = yield* sql<{
      table: string;
      from: string;
      to: string | null;
      on_update: string;
      on_delete: string;
      match: string;
    }>`SELECT "table", "from", "to", on_update, on_delete, "match"
         FROM pragma_foreign_key_list(${table})
         ORDER BY "table", "from", "to"`;
    if (indexes.length === 0 && foreignKeys.length === 0) continue;
    out.push(`## structure ${table}`);
    for (const index of indexes) {
      const columns = yield* sql<{
        name: string | null;
        desc: number;
        coll: string;
        key: number;
      }>`SELECT name, desc, coll, key FROM pragma_index_xinfo(${index.name})
           ORDER BY seqno`;
      out.push(
        `  index ${index.name} unique=${String(index.unique)}` +
          ` origin=${index.origin} partial=${String(index.partial)} cols=` +
          columns
            .map(
              (column) =>
                `${column.name ?? "rowid"}/${column.desc === 1 ? "desc" : "asc"}` +
                `/${column.coll}/${column.key === 1 ? "key" : "incl"}`,
            )
            .join("|"),
      );
    }
    for (const key of foreignKeys) {
      out.push(
        `  fk ${key.from} -> ${key.table}.${key.to ?? "rowid"}` +
          ` update=${key.on_update} delete=${key.on_delete} match=${key.match}`,
      );
    }
  }
  return `${out.join("\n")}\n`;
});

const expectationPath = (name: string) =>
  join(import.meta.dir, `expectedSchema.${name}.txt`);

/**
 * Replays one chain into a fresh file and compares its whole schema to the committed dump.
 *
 * The migrator's journal table is part of the dump — its *shape* is, not its rows, which
 * are the one thing about a collapsed chain that is deliberately different from what the
 * old one left behind.
 */
const expectSchemaMatches = async (
  name: string,
  chain: Effect.Effect<unknown, DatabaseError, SqlClient.SqlClient>,
) => {
  const actual = await withSql(newDatabasePath(), () =>
    Effect.flatMap(chain, () => dumpSchema),
  );
  if (process.env["BIT_UPDATE_SCHEMA_EXPECTATION"] === "1") {
    writeFileSync(expectationPath(name), actual);
  }
  expect(actual).toBe(readFileSync(expectationPath(name), "utf8"));
};

/**
 * The built-in goal settings on the day `0005` was written: today's, with "Plan
 * automatically" off as it was until slice 6c turned the built-in record's on (goal port B1).
 */
const BUILT_IN_AT_0005 = (() => {
  // Without the triager (findings loop F4), the compaction settings (PC), the butler
  // (ST3b-1), the report reviewer (F6b) and the fallback main agent: a record stored before they existed reads the
  // built-in ones through the schema's decoding default, not from these bytes.
  const later = [
    "triager",
    "compaction",
    "butler",
    "reportReviewer",
    "fallbackMain",
    "mainEvaluator",
    "fallbackWorker",
    "workerEvaluator",
  ];
  const then = Object.fromEntries(
    Object.entries(builtInGoalSettings()).filter(
      ([key]) => !later.includes(key),
    ),
  );
  return { ...then, planAutomatically: false };
})();

describe("the schema a fresh replay produces", () => {
  test("the hunt chain matches the committed expectation exactly", async () => {
    await expectSchemaMatches("hunt", migrate);
  });

  test("the control chain matches the committed expectation exactly", async () => {
    await expectSchemaMatches("control", migrateControl);
  });

  test("a second replay changes nothing about the schema", async () => {
    // The property the equality test above cannot see on its own: it builds one file and
    // migrates once. A migration that is not idempotent across runs — a bare `ALTER TABLE`
    // the migrator did get round to skipping, say — would show up here and nowhere else.
    const path = newDatabasePath();
    const first = await withSql(path, () =>
      Effect.flatMap(migrate, () => dumpSchema),
    );
    const second = await withSql(path, () =>
      Effect.flatMap(migrate, () => dumpSchema),
    );
    expect(second).toBe(first);
  });
});

describe("a fresh database", () => {
  test("replays the whole chain and reports what it applied", async () => {
    const outcome = await withSql(newDatabasePath(), (sql) =>
      Effect.gen(function* () {
        const applied = yield* migrate;
        return {
          applied,
          journal: yield* journalOf(sql),
          tables: yield* tablesOf(sql),
        };
      }),
    );

    expect(outcome.applied.map(([id, name]) => `${id}_${name}`)).toEqual(
      labelsOf(HUNT_CHAIN),
    );
    // Guards against a key being added to the record but never reaching the loader, and
    // against the loader silently skipping a malformed key.
    expect(outcome.journal.map((row) => row.migration_id)).toEqual(
      HUNT_CHAIN.map(([id]) => id),
    );
    expect(outcome.journal).toHaveLength(Object.keys(MIGRATIONS).length);
    expect(outcome.tables).toEqual([
      "agent_records",
      "agent_sets",
      "asset_discoveries",
      "asset_imports",
      "asset_scope_labels",
      "assets",
      "attempt_checks",
      "attempt_constraints",
      "attempt_goal_messages",
      "attempt_reads",
      "attempt_recoveries",
      "attempt_steers",
      "attempts",
      "brief_records",
      "command_receipts",
      "constraint_evidence",
      "constraint_revisions",
      "constraints",
      "context_permissions",
      "context_relationships",
      "conversation_turns",
      "draft_suggestions",
      "effect_sql_migrations",
      "events",
      "execution_contexts",
      "fact_history",
      "fact_revisions",
      "facts",
      "finding_intent_links",
      "finding_intent_markers",
      "finding_revisions",
      "findings",
      "goal_critical_actions",
      "goal_defaults",
      "goal_pauses",
      "goal_reads",
      "goal_sessions",
      "goal_yolo",
      "goals",
      "host_scope_labels",
      "import_sessions",
      "intent_anchors",
      "intent_nodes",
      "intent_orders",
      "intent_skills",
      "intents",
      "observation_assets",
      "observation_dimension_links",
      "observation_dimensions",
      "observation_nodes",
      "observation_placements",
      "observation_requests",
      "observation_triage",
      "observations",
      "outbox",
      "planner_lineages",
      "planner_notes",
      "planner_question_answers",
      "planner_questions",
      "planner_rounds",
      "relationship_evidence",
      "report_runs",
      "report_submissions",
      "report_wakes",
      "reports",
      "retired_prompt_edits",
      "round_drafts",
      "round_notes",
      "round_stages",
      "round_steers",
      "scope_entries",
      "sequence_cursor",
      "session_compactions",
      "skill_records",
      "skill_scans",
      "surface_node_assets",
      "surface_nodes",
      "surface_segment_rules",
      "target_settings",
      "triage_dismissals",
      "triage_runs",
      "waiting_decisions",
      "yolo_requests",
    ]);
  });

  test("the control chain builds the registry and nothing of the graph", async () => {
    const outcome = await withSql(newDatabasePath(), (sql) =>
      Effect.gen(function* () {
        const applied = yield* migrateControl;
        return { applied, tables: yield* tablesOf(sql) };
      }),
    );

    expect(outcome.applied.map(([id, name]) => `${id}_${name}`)).toEqual(
      labelsOf(CONTROL_CHAIN),
    );
    // The two chains must never meet in one file: this one assumes the registry and the
    // other assumes the graph, and a file holding both would be a third thing.
    expect(outcome.tables).toEqual([
      "browser_sessions",
      "effect_sql_migrations",
      "settings",
      "target_schema_state",
      "targets",
    ]);
  });
});

describe("control 0002: browser sessions (round lan)", () => {
  test("a control database from before it migrates, keeps its password, and stores sessions", async () => {
    const path = newDatabasePath();
    const before = SqliteMigrator.fromRecord(
      Object.fromEntries(
        Object.entries(CONTROL_MIGRATIONS).filter(([key]) => key < "0002"),
      ),
    );
    expect((await runChain(path, before))._tag).toBe("Success");
    const outcome = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO settings (key, value, updated_at)
          VALUES ('server.password.argon2id', '$argon2id$kept', 1)`;
        const applied = yield* migrateControl;
        yield* sql`INSERT INTO browser_sessions
            (token_hash, session_id, issued_at, expires_at, last_used_at)
          VALUES ('h1', 'ses_1', 1, 2, 1)`;
        const duplicateId = yield* Effect.result(
          sql`INSERT INTO browser_sessions
              (token_hash, session_id, issued_at, expires_at, last_used_at)
            VALUES ('h2', 'ses_1', 1, 2, 1)`,
        );
        const password = yield* sql<{ readonly value: string }>`
          SELECT value FROM settings WHERE key = 'server.password.argon2id'`;
        return {
          applied: applied.map(([id, name]) => `${String(id)}_${name}`),
          duplicateId: duplicateId._tag,
          password: password.map((row) => row.value),
        };
      }),
    );
    expect(outcome).toEqual({
      applied: ["2_browser_sessions"],
      // A session id names one session: signing out deletes by it.
      duplicateId: "Failure",
      password: ["$argon2id$kept"],
    });
  });
});

describe("0007: the planner chain (goal-loop's 0006, renumbered)", () => {
  /** The chain as it stood before `0007`: a database from before goal-loop slice 4a. */
  const before = SqliteMigrator.fromRecord(
    Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => key < "0007"),
    ),
  );

  test("a database with goals, rounds and intents migrates, and every row still reads", async () => {
    const path = newDatabasePath();
    expect((await runChain(path, before))._tag).toBe("Success");
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'A coupon applies twice to one order', 1)`;
        yield* sql`INSERT INTO goals (id, target_id, title, created_at, status,
            ended_at, ended_by, end_reason)
          VALUES ('g-met', 't', 'Coupons are single use', 2, 'completed_met', 9,
            'planner', 'Shown twice.')`;
        yield* sql`INSERT INTO planner_rounds (id, goal_id, target_id, status,
            write_fence, harness_session_id, harness_instance_id, provider_id, model_id,
            started_at_sequence, budget, disposition, started_at, ended_at,
            disposition_rationale)
          VALUES ('rnd-1', 'g-1', 't', 'settled', 1, 'ses_1', 'pi', 'openai',
            'gpt', 0, 5, 'actionable', 3, 4, 'Two directions.')`;
        yield* sql`INSERT INTO planner_rounds (id, goal_id, target_id, status,
            write_fence, started_at_sequence, budget, started_at)
          VALUES ('rnd-2', 'g-1', 't', 'running', 0, 0, 5, 5)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at, status)
          VALUES ('i-1', 'g-1', 't', 'Does a second checkout reuse it?', 4, 'open'),
                 ('i-2', 'g-1', 't', 'Is a refund restoring it?', 5, 'proposed')`;
      }),
    );

    const read = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const rounds = yield* store.roundsForGoal("g-1");
        const stages = yield* store.roundStages("rnd-1");
        const intents = yield* store.intentsForGoal("g-1");
        const goal = yield* store.loadGoal("g-met");
        // A round left running by an old process settles through the new path too: its
        // (absent) stages are closed and it is not "nothing new".
        const settled = yield* store.settleRound("rnd-2", "uncertain", {
          _tag: "recovery",
          observed: "missing",
        });
        const after = yield* store.loadRound("rnd-2");
        return { rounds, stages, intents, goal, settled, after };
      }).pipe(Effect.provide(ObservationStore.layer(path))),
    );
    expect(read.rounds.map((round) => [round.roundId, round.chain])).toEqual([
      ["rnd-2", null],
      ["rnd-1", null],
    ]);
    expect(read.rounds[1]?.nothingNew).toBeNull();
    expect(read.rounds[1]?.disposition).toBe("actionable");
    expect(read.stages).toEqual([]);
    expect(
      read.intents.map((intent) => [
        intent.intentId,
        intent.status,
        intent.promotion,
        intent.workers,
        intent.closure,
      ]),
    ).toEqual([
      ["i-1", "open", null, [], null],
      ["i-2", "proposed", null, [], null],
    ]);
    expect(read.goal?.status).toBe("completed_met");
    expect(read.goal?.endedRoundId).toBeNull();
    expect(read.goal?.intentStatus.closedByPlanner).toBe(0);
    expect(read.settled.changed).toBe(true);
    expect(read.settled.finishedGoal).toBeUndefined();
    expect(read.after?.nothingNew).toBeNull();
  });
});

describe("0008: steers queued for a round's main agent (goal-loop's 0007, renumbered)", () => {
  /** The chain as it stood before `0008`: a database from slice 4a's first two rounds. */
  const before = SqliteMigrator.fromRecord(
    Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => key < "0008"),
    ),
  );

  test("a database with a running round migrates, and a steer can be queued on it after", async () => {
    const path = newDatabasePath();
    expect((await runChain(path, before))._tag).toBe("Success");
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'A coupon applies twice to one order', 1)`;
        yield* sql`INSERT INTO planner_rounds (
            id, goal_id, target_id, status, started_at_sequence, budget, started_at
          ) VALUES ('rnd-1', 'g-1', 't', 'running', 0, 5, 2)`;
      }),
    );
    const read = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const goalAgent = {
          _tag: "goal" as const,
          callerScope: "t/goal/g-1",
          targetId: "t",
          goalId: "g-1",
          goalSessionId: "g-1",
        };
        const queued = yield* store.queueRoundSteer(goalAgent, {
          operationId: "op-1",
          roundId: "rnd-1",
          urgency: "queued",
          messageId: "msg-1",
          directive: "Look at the refund path first.",
        });
        const delivered = yield* store.markSteersDelivered(
          "rnd-1",
          ["msg-1"],
          "opening",
        );
        return {
          queued,
          delivered,
          steers: yield* store.roundSteers("rnd-1"),
          round: yield* store.loadRound("rnd-1"),
        };
      }).pipe(Effect.scoped, Effect.provide(ObservationStore.layer(path))),
    );
    expect(read.round?.status).toBe("running");
    expect(read.queued).toMatchObject({ how: "queued", replayed: false });
    expect(read.delivered).toBe(1);
    expect(read.steers.map((steer) => steer.state)).toEqual(["delivered"]);
  });
});

describe("0017: the loop runs by itself (goal-loop's 0014_auto_loop, goal port B1)", () => {
  /** The chain as it stood before `0017`: a database from goal port slice F. */
  const before = SqliteMigrator.fromRecord(
    Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => key < "0017"),
    ),
  );

  test("every earlier stop was the operator's; earlier rounds record no start reason and earlier attempts were not started automatically", async () => {
    const path = newDatabasePath();
    expect((await runChain(path, before))._tag).toBe("Success");
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'Coupons are single use', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at)
          VALUES ('i-1', 'g-1', 't', 'q', 2)`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id, provider_id,
            model_id, status, started_at, ended_at, stopped_at, stop_reason)
          VALUES ('a-stopped', 'i-1', 't', 'w', 'p', 'm', 'interrupted', 10, 20, 20,
            'Strayed.')`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id, provider_id,
            model_id, status, started_at, ended_at)
          VALUES ('a-done', 'i-1', 't', 'w', 'p', 'm', 'succeeded', 30, 40)`;
        yield* sql`INSERT INTO planner_rounds (id, goal_id, target_id, status,
            started_at_sequence, budget, started_at)
          VALUES ('r-1', 'g-1', 't', 'settled', 0, 1, 5)`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const read = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const attempts = yield* sql<{
          id: string;
          stopped_by: string | null;
          started_automatically: number;
          stop_message: string | null;
        }>`SELECT id, stopped_by, started_automatically, stop_message
             FROM attempts ORDER BY id`;
        const rounds = yield* sql<{
          started_by: string | null;
          started_for: string | null;
          nothing_new_in_flight: number;
        }>`SELECT started_by, started_for, nothing_new_in_flight FROM planner_rounds`;
        return { attempts, rounds };
      }),
    );
    expect(read.attempts).toEqual([
      {
        id: "a-done",
        stopped_by: null,
        started_automatically: 0,
        stop_message: null,
      },
      {
        id: "a-stopped",
        stopped_by: "operator",
        started_automatically: 0,
        stop_message: null,
      },
    ]);
    expect(read.rounds).toEqual([
      { started_by: null, started_for: null, nothing_new_in_flight: 0 },
    ]);
  });
});

describe("0018: per-attempt folders and a per-target cap (goal port W1)", () => {
  /** The chain as it stood before `0018`: a database from goal port C1. */
  const before = SqliteMigrator.fromRecord(
    Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => key < "0018"),
    ),
  );

  test("earlier attempts keep no folder (they ran in the target's folder), and no target has a saved cap", async () => {
    const path = newDatabasePath();
    expect((await runChain(path, before))._tag).toBe("Success");
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'Coupons are single use', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at)
          VALUES ('i-1', 'g-1', 't', 'q', 2)`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id, provider_id,
            model_id, status, started_at, ended_at)
          VALUES ('a-old', 'i-1', 't', 'w', 'p', 'm', 'succeeded', 30, 40)`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const read = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const attempts = yield* sql<{
          id: string;
          folder: string | null;
        }>`SELECT id, folder FROM attempts`;
        const settings = yield* sql`SELECT * FROM target_settings`;
        // A cap below one is refused by the table itself.
        const zero = yield* Effect.result(
          sql`INSERT INTO target_settings (target_id, max_concurrent, updated_at)
            VALUES ('t', 0, 1)`,
        );
        return { attempts, settings, zero: zero._tag };
      }),
    );
    expect(read.attempts).toEqual([{ id: "a-old", folder: null }]);
    expect(read.settings).toEqual([]);
    expect(read.zero).toBe("Failure");
  });
});

describe("0019: observation → asset edges (goal port G1)", () => {
  /** The chain as it stood before `0019`: a database from goal port D1. */
  const before = SqliteMigrator.fromRecord(
    Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => key < "0019"),
    ),
  );

  test("an earlier observation keeps no links (no backfill from its text); a link is one per observation, asset and relation, tested or used, to rows that exist", async () => {
    const path = newDatabasePath();
    expect((await runChain(path, before))._tag).toBe("Success");
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'Coupons are single use', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at)
          VALUES ('i-1', 'g-1', 't', 'q', 2)`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id, provider_id,
            model_id, status, started_at, ended_at)
          VALUES ('a-1', 'i-1', 't', 'w', 'p', 'm', 'succeeded', 30, 40)`;
        // Its setup names an endpoint as text, as every observation before G1 did.
        yield* sql`INSERT INTO observations (id, sequence, record_format, target_id,
            intent_id, attempt_id, harness_session_id, worker_id, tested_claim,
            outcome, interpretation, limitations, untested_dimensions, recorded_at,
            setup, cases)
          VALUES ('o-1', 1, 'case_based', 't', 'i-1', 'a-1', 's', 'w', 'claim',
            'negative', 'i', '[]', '[]', 35, 'POST http://shop.test/cart/coupon', '[]')`;
        yield* sql`INSERT INTO assets (id, target_id, kind, identity, host, port, scheme,
            method, path, first_seen_at)
          VALUES ('as-1', 't', 'endpoint', 'POST http://shop.test:80/cart/coupon',
            'shop.test', 80, 'http:', 'POST', '/cart/coupon', 20)`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const read = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const links = yield* sql`SELECT * FROM observation_assets`;
        const link = (observation: string, asset: string, relation: string) =>
          Effect.result(
            sql`INSERT INTO observation_assets (observation_id, asset_id, relation,
                created_at)
              VALUES (${observation}, ${asset}, ${relation}, 50)`,
          );
        const tested = yield* link("o-1", "as-1", "tested");
        const used = yield* link("o-1", "as-1", "used");
        const again = yield* link("o-1", "as-1", "tested");
        const role = yield* link("o-1", "as-1", "admin");
        const ghost = yield* link("o-1", "as-none", "tested");
        const byAsset = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN
          SELECT observation_id FROM observation_assets WHERE asset_id = 'as-1'`;
        return {
          links,
          tested: tested._tag,
          used: used._tag,
          again: again._tag,
          role: role._tag,
          ghost: ghost._tag,
          byAsset: byAsset.map((row) => row.detail).join(" "),
        };
      }),
    );
    expect(read.links).toEqual([]);
    expect([read.tested, read.used]).toEqual(["Success", "Success"]);
    expect(read.again).toBe("Failure");
    expect(read.role).toBe("Failure");
    // Foreign keys are on (`sqliteLayer`): a link to an asset that does not exist is refused.
    expect(read.ghost).toBe("Failure");
    expect(read.byAsset).toContain("observation_assets_asset_idx");
  });
});

describe("0020: the order of an observation's links (goal port G2, G1 review L1)", () => {
  const before = SqliteMigrator.fromRecord(
    Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => key < "0020"),
    ),
  );

  test("a link written before it keeps no position (no backfill); a new one may carry one", async () => {
    const path = newDatabasePath();
    expect((await runChain(path, before))._tag).toBe("Success");
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'Coupons are single use', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at)
          VALUES ('i-1', 'g-1', 't', 'q', 2)`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id, provider_id,
            model_id, status, started_at, ended_at)
          VALUES ('a-1', 'i-1', 't', 'w', 'p', 'm', 'succeeded', 30, 40)`;
        yield* sql`INSERT INTO observations (id, sequence, record_format, target_id,
            intent_id, attempt_id, harness_session_id, worker_id, tested_claim,
            outcome, interpretation, limitations, untested_dimensions, recorded_at,
            setup, cases)
          VALUES ('o-1', 1, 'case_based', 't', 'i-1', 'a-1', 's', 'w', 'claim',
            'negative', 'i', '[]', '[]', 35, 'setup', '[]')`;
        yield* sql`INSERT INTO assets (id, target_id, kind, identity, host, port, scheme,
            method, path, first_seen_at)
          VALUES ('as-1', 't', 'endpoint', 'POST http://shop.test:80/cart/coupon',
            'shop.test', 80, 'http:', 'POST', '/cart/coupon', 20)`;
        yield* sql`INSERT INTO observation_assets (observation_id, asset_id, relation,
            created_at) VALUES ('o-1', 'as-1', 'tested', 35)`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const read = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const old = yield* sql<{
          position: number | null;
        }>`SELECT position FROM observation_assets`;
        yield* sql`INSERT INTO observation_assets (observation_id, asset_id, relation,
            created_at, position) VALUES ('o-1', 'as-1', 'used', 50, 0)`;
        const all = yield* sql<{
          relation: string;
          position: number | null;
        }>`SELECT relation, position FROM observation_assets ORDER BY relation`;
        return { old, all };
      }),
    );
    expect(read.old).toEqual([{ position: null }]);
    expect(read.all).toEqual([
      { relation: "tested", position: null },
      { relation: "used", position: 0 },
    ]);
  });
});

describe("0021: the point a round's briefing was prepared (goal port G2 fix 2)", () => {
  const before = SqliteMigrator.fromRecord(
    Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => key < "0021"),
    ),
  );

  test("a round written before it keeps no briefing point (no backfill); a new one may carry one", async () => {
    const path = newDatabasePath();
    expect((await runChain(path, before))._tag).toBe("Success");
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'Coupons are single use', 1)`;
        yield* sql`INSERT INTO planner_rounds (id, goal_id, target_id, status,
            started_at_sequence, budget, started_at, ended_at, ended_at_sequence)
          VALUES ('r-1', 'g-1', 't', 'settled', 3, 1, 10, 20, 7)`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const read = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO planner_rounds (id, goal_id, target_id, status,
            started_at_sequence, budget, started_at, briefed_at_sequence, briefed_at)
          VALUES ('r-2', 'g-1', 't', 'running', 9, 1, 30, 8, 29)`;
        return yield* sql<{
          id: string;
          briefed_at_sequence: number | null;
          briefed_at: number | null;
        }>`SELECT id, briefed_at_sequence, briefed_at FROM planner_rounds ORDER BY id`;
      }),
    );
    expect(read).toEqual([
      { id: "r-1", briefed_at_sequence: null, briefed_at: null },
      { id: "r-2", briefed_at_sequence: 8, briefed_at: 29 },
    ]);
  });
});

describe("0022: an observation's one-line result (thin briefing 1)", () => {
  const before = SqliteMigrator.fromRecord(
    Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => key < "0022"),
    ),
  );

  /** A real case list, so the store's read decodes the rows (it requires one case). */
  const cases = JSON.stringify(multiCaseInput().cases);

  test("an observation recorded before it reads no result line (no backfill); the column refuses a line break, a blank and 200 code points, and takes 199 emoji", async () => {
    const path = newDatabasePath();
    expect((await runChain(path, before))._tag).toBe("Success");
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'Coupons are single use', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at)
          VALUES ('i-1', 'g-1', 't', 'q', 2)`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id, provider_id,
            model_id, status, started_at, ended_at)
          VALUES ('a-1', 'i-1', 't', 'w', 'p', 'm', 'succeeded', 30, 40)`;
        yield* sql`INSERT INTO observations (id, sequence, record_format, target_id,
            intent_id, attempt_id, harness_session_id, worker_id, tested_claim,
            outcome, interpretation, limitations, untested_dimensions, recorded_at,
            setup, cases)
          VALUES ('o-1', 1, 'case_based', 't', 'i-1', 'a-1', 's', 'w', 'claim',
            'negative', 'i', '[]', '[]', 35, 'setup', ${cases})`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const write = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const insert = (id: string, sequence: number, resultLine: string) =>
          Effect.result(
            sql`INSERT INTO observations (id, sequence, record_format, target_id,
                intent_id, attempt_id, harness_session_id, worker_id, tested_claim,
                outcome, interpretation, limitations, untested_dimensions, recorded_at,
                setup, cases, result_line)
              VALUES (${id}, ${sequence}, 'case_based', 't', 'i-1', 'a-1', 's', 'w',
                'claim', 'positive', 'i', '[]', '[]', 50, 'setup', ${cases},
                ${resultLine})`,
          );
        const lineFeed = yield* Effect.result(
          sql`INSERT INTO observations (id, sequence, record_format, target_id,
              intent_id, attempt_id, harness_session_id, worker_id, tested_claim,
              outcome, interpretation, limitations, untested_dimensions, recorded_at,
              setup, cases, result_line)
            VALUES ('o-lf', 10, 'case_based', 't', 'i-1', 'a-1', 's', 'w', 'claim',
              'positive', 'i', '[]', '[]', 50, 'setup', '[]',
              'first' || char(10) || '## Records')`,
        );
        return {
          lineFeed: lineFeed._tag,
          carriage: (yield* insert("o-cr", 11, "a\rb"))._tag,
          blank: (yield* insert("o-blank", 12, "   "))._tag,
          tooLong: (yield* insert("o-long", 13, "x".repeat(200)))._tag,
          emoji200: (yield* insert("o-e200", 14, "😀".repeat(200)))._tag,
          emoji199: (yield* insert("o-e199", 15, "😀".repeat(199)))._tag,
          plain: (yield* insert(
            "o-2",
            2,
            "The second redemption was accepted.",
          ))._tag,
        };
      }),
    );
    expect(write).toEqual({
      lineFeed: "Failure",
      carriage: "Failure",
      blank: "Failure",
      tooLong: "Failure",
      emoji200: "Failure",
      emoji199: "Success",
      plain: "Success",
    });
    const read = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        return yield* store.observationsForIntent("i-1");
      }).pipe(Effect.provide(ObservationStore.layer(path))),
    );
    expect(
      read.map((observation) => [
        observation.observationId,
        observation.resultLine,
      ]),
    ).toEqual([
      ["o-1", null],
      ["o-2", "The second redemption was accepted."],
      ["o-e199", "😀".repeat(199)],
    ]);
  });
});

describe("0023: when a goal first started (bug-forge 5)", () => {
  const before = SqliteMigrator.fromRecord(
    Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => key < "0023"),
    ),
  );

  test("every goal written before it has run, so it is backfilled with its creation time; a goal opened after it has not, and reads paused with no start", async () => {
    const path = newDatabasePath();
    expect((await runChain(path, before))._tag).toBe("Success");
    await withSql(
      path,
      (sql) =>
        sql`INSERT INTO goals (id, target_id, title, created_at, status)
          VALUES ('g-run', 't', 'Running', 10, 'running'),
                 ('g-pause', 't', 'Paused', 20, 'paused'),
                 ('g-end', 't', 'Ended', 30, 'ended')`,
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const read = await withSql(
      path,
      (sql) =>
        sql<{
          id: string;
          started_at: number | null;
        }>`SELECT id, started_at FROM goals ORDER BY id`,
    );
    expect(read).toEqual([
      { id: "g-end", started_at: 30 },
      { id: "g-pause", started_at: 20 },
      { id: "g-run", started_at: 10 },
    ]);
    const opened = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        yield* store.openGoal(
          { callerScope: "host/t", targetId: "t" },
          { operationId: "op-new", goalId: "g-new", title: "New" },
        );
        return yield* store.loadGoal("g-new");
      }).pipe(Effect.provide(ObservationStore.layer(path))),
    );
    expect([opened?.status, opened?.startedAt]).toEqual(["paused", null]);
  });
});

describe("0011: intent outcomes and the worker chain (goal-loop's 0009, renumbered)", () => {
  /** The chain as it stood before `0011`: a database from goal port P4. */
  const before = SqliteMigrator.fromRecord(
    Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => key < "0011"),
    ),
  );

  test("answered intents get their derived outcome, abandoned ones become rejected, the rest keep theirs", async () => {
    const path = newDatabasePath();
    expect((await runChain(path, before))._tag).toBe("Success");
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'Coupons are single use', 1)`;
        const intent = (id: string, status: string) =>
          sql`INSERT INTO intents (id, goal_id, target_id, question, created_at, status)
            VALUES (${id}, 'g-1', 't', ${`question ${id}`}, 5, ${status})`;
        for (const [id, status] of [
          ["i-pos", "answered"],
          ["i-inc", "answered"],
          ["i-neg", "answered"],
          ["i-bare", "answered"],
          ["i-bare-2", "answered"],
          ["i-drop", "abandoned"],
          ["i-drop-old", "abandoned"],
          ["i-open", "open"],
          ["i-prop", "proposed"],
          ["i-closed", "closed_by_planner"],
        ] as const)
          yield* intent(id, status);
        const attempt = (id: string, intentId: string, endedAt: number) =>
          sql`INSERT INTO attempts (id, intent_id, target_id, worker_id, provider_id,
              model_id, status, started_at, ended_at)
            VALUES (${id}, ${intentId}, 't', 'w', 'p', 'm', 'succeeded', 10, ${endedAt})`;
        yield* attempt("a-pos", "i-pos", 40);
        yield* attempt("a-inc", "i-inc", 50);
        yield* attempt("a-neg", "i-neg", 60);
        const observation = (
          id: string,
          sequence: number,
          intentId: string,
          attemptId: string,
          outcome: string,
        ) =>
          sql`INSERT INTO observations (id, sequence, record_format, target_id,
              intent_id, attempt_id, harness_session_id, worker_id, tested_claim,
              outcome, interpretation, limitations, untested_dimensions, recorded_at,
              setup, cases)
            VALUES (${id}, ${sequence}, 'case_based', 't', ${intentId}, ${attemptId},
              's', 'w', 'claim', ${outcome}, 'i', '[]', '[]', 30, 'setup', '[]')`;
        yield* observation("o-1", 1, "i-pos", "a-pos", "negative");
        yield* observation("o-2", 2, "i-pos", "a-pos", "positive");
        yield* observation("o-3", 3, "i-inc", "a-inc", "negative");
        yield* observation("o-4", 4, "i-inc", "a-inc", "inconclusive");
        yield* observation("o-5", 5, "i-neg", "a-neg", "negative");
        yield* sql`INSERT INTO events (id, sequence, target_id, kind, payload,
            caller_scope, operation, subject_id, recorded_at)
          VALUES ('e-1', 1, 't', 'intent.abandoned', '{}', 't/operator',
            'abandon_intent', 'i-drop', 77)`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const rows = await withSql(
      path,
      (sql) =>
        sql<{
          id: string;
          status: string;
          rejection: string | null;
          completed_at: number | null;
          chain_run: number;
        }>`SELECT id, status, rejection, completed_at, chain_run FROM intents ORDER BY id`,
    );
    const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
    expect(byId["i-pos"]?.status).toBe("completed_positive");
    expect(byId["i-inc"]?.status).toBe("completed_inconclusive");
    expect(byId["i-neg"]?.status).toBe("completed_negative");
    expect(byId["i-neg"]?.completed_at).toBe(60);
    // Seeded by hand with no observation: nothing to derive an outcome from.
    expect(byId["i-bare"]?.status).toBe("open");
    expect(byId["i-bare"]?.completed_at).toBeNull();
    expect(byId["i-bare-2"]?.status).toBe("open");
    // Each says why in its history, numbered on past the event seeded at sequence 1.
    const reopened = await withSql(
      path,
      (sql) =>
        sql<{
          id: string;
          sequence: number;
          subject_id: string;
        }>`SELECT id, sequence, subject_id FROM events
          WHERE kind = 'intent.reopened_without_outcome' ORDER BY sequence`,
    );
    expect(reopened).toEqual([
      { id: "evt_000002", sequence: 2, subject_id: "i-bare" },
      { id: "evt_000003", sequence: 3, subject_id: "i-bare-2" },
    ]);
    const cursor = await withSql(
      path,
      (sql) =>
        sql<{
          value: number;
        }>`SELECT value FROM sequence_cursor WHERE name = 'events'`,
    );
    expect(cursor[0]?.value).toBe(3);
    expect(byId["i-drop"]?.status).toBe("rejected");
    expect(JSON.parse(byId["i-drop"]?.rejection ?? "{}")).toEqual({
      reason: "Abandoned before outcomes existed",
      at: 77,
    });
    expect(JSON.parse(byId["i-drop-old"]?.rejection ?? "{}")).toEqual({
      reason: "Abandoned before outcomes existed",
      at: 5,
    });
    expect(byId["i-open"]?.status).toBe("open");
    expect(byId["i-prop"]?.status).toBe("proposed");
    expect(byId["i-closed"]?.status).toBe("closed_by_planner");
    expect(rows.every((row) => row.chain_run === 0)).toBe(true);

    // And the store reads every one of them through the contract.
    const read = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const goal = yield* store.loadGoal("g-1");
        return {
          intents: yield* store.intentsForGoal("g-1"),
          history: yield* store.intentEvents("i-bare"),
          counts: goal?.intentStatus,
        };
      }).pipe(Effect.scoped, Effect.provide(ObservationStore.layer(path))),
    );
    expect(read.intents).toHaveLength(10);
    expect(
      read.history.map((event) => {
        const line = historyLine(event, () => null);
        return line === undefined ? event.kind : `${line.who}: ${line.text}`;
      }),
    ).toEqual([
      "loop: No observation was recorded; reopened when outcomes were introduced.",
    ]);
    expect(read.counts).toEqual({
      proposed: 1,
      open: 3,
      claimed: 0,
      completedPositive: 1,
      completedInconclusive: 1,
      completedNegative: 1,
      closedByPlanner: 1,
      rejected: 2,
    });
  });
});

describe("0013: several goal-agent sessions per goal (goal-loop's 0011, renumbered)", () => {
  const before = SqliteMigrator.fromRecord(
    Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => key < "0013"),
    ),
  );

  test("a goal's one session keeps its goal id as its session id, and a second can be added", async () => {
    const path = newDatabasePath();
    expect((await runChain(path, before))._tag).toBe("Success");
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'Accounts see only their own records', 1)`;
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-2', 't', 'A goal nobody talked to', 1)`;
        yield* sql`INSERT INTO goal_sessions (goal_id, target_id, harness_session_id,
            harness_instance_id, opened_at, model, model_options)
          VALUES ('g-1', 't', 'ses_old', 'claude-code', 40, 'anthropic/claude-haiku-4-5',
            '[{"id":"effort","value":"low"}]')`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const rows = await withSql(
      path,
      (sql) =>
        sql<{
          id: string;
          goal_id: string;
          harness_session_id: string;
          model_options: string | null;
          opened_at: number;
          last_active_at: number;
          ended_at: number | null;
        }>`SELECT id, goal_id, harness_session_id, model_options, opened_at,
            last_active_at, ended_at FROM goal_sessions ORDER BY id`,
    );
    expect(rows).toEqual([
      {
        id: "g-1",
        goal_id: "g-1",
        harness_session_id: "ses_old",
        model_options: '[{"id":"effort","value":"low"}]',
        opened_at: 40,
        last_active_at: 40,
        ended_at: null,
      },
    ]);
    // A second session of the same goal: the old primary key would have refused it.
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goal_sessions (id, goal_id, target_id,
            harness_session_id, opened_at, last_active_at)
          VALUES ('gas_2', 'g-1', 't', 'ses_new', 50, 50)`;
        yield* sql`PRAGMA foreign_key_check`;
      }),
    );
    const count = await withSql(
      path,
      (sql) =>
        sql<{
          n: number;
        }>`SELECT COUNT(*) AS n FROM goal_sessions WHERE goal_id = 'g-1'`,
    );
    expect(count[0]?.n).toBe(2);
  });
});

describe("0012: the definition each attempt ran as (goal-loop's 0010, renumbered)", () => {
  const before = SqliteMigrator.fromRecord(
    Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => key < "0012"),
    ),
  );

  test("an attempt takes its stored chain worker's definition, or bit's worker", async () => {
    const path = newDatabasePath();
    expect((await runChain(path, before))._tag).toBe("Success");
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'Coupons are single use', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at)
          VALUES ('i-1', 'g-1', 't', 'q', 5)`;
        const attempt = (id: string, worker: string | null) =>
          sql`INSERT INTO attempts (id, intent_id, target_id, worker_id, provider_id,
              model_id, status, started_at, worker)
            VALUES (${id}, 'i-1', 't', 'w', 'p', 'm', 'succeeded', 10, ${worker})`;
        yield* attempt(
          "a-custom",
          JSON.stringify({
            definitionId: "worker-idor",
            pill: { harness: null, model: null, thinking: null },
            from: "operator",
            stage: null,
          }),
        );
        yield* attempt(
          "a-builtin",
          JSON.stringify({
            definitionId: "worker",
            pill: { harness: null, model: null, thinking: null },
            from: "default",
            stage: null,
          }),
        );
        yield* attempt("a-none", null);
        yield* attempt("a-garbled", "not json");
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const rows = await withSql(
      path,
      (sql) =>
        sql<{
          id: string;
          definition_id: string | null;
        }>`SELECT id, definition_id FROM attempts ORDER BY id`,
    );
    expect(rows.map((row) => [row.id, row.definition_id])).toEqual([
      ["a-builtin", "worker"],
      ["a-custom", "worker-idor"],
      ["a-garbled", "worker"],
      ["a-none", "worker"],
    ]);
  });
});

describe("0009: the planner channels (goal-loop's 0008, renumbered)", () => {
  /** The chain as it stood before `0009`: a database from slice 4a. */
  const before = SqliteMigrator.fromRecord(
    Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => key < "0009"),
    ),
  );

  test("a database with a running round migrates; its goals read no questions, and notes and questions work after", async () => {
    const path = newDatabasePath();
    expect((await runChain(path, before))._tag).toBe("Success");
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'A coupon applies twice to one order', 1)`;
        yield* sql`INSERT INTO planner_rounds (
            id, goal_id, target_id, status, started_at_sequence, budget, started_at
          ) VALUES ('rnd-1', 'g-1', 't', 'running', 0, 5, 2)`;
      }),
    );
    const read = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const goalAgent = {
          _tag: "goal" as const,
          callerScope: "t/goal/g-1",
          targetId: "t",
          goalId: "g-1",
          goalSessionId: "g-1",
        };
        const goalBefore = yield* store.loadGoal("g-1");
        const sent = yield* store.sendNote(goalAgent, {
          operationId: "op-note",
          text: "Try the refund path.",
          intentIds: [],
        });
        const asked = yield* store.askOperator(
          {
            callerScope: "t/round/rnd-1",
            targetId: "t",
            goalId: "g-1",
            roundId: "rnd-1",
            roundFence: 0,
          },
          {
            operationId: "op-q",
            question: "Is the refund path in scope?",
            suggestedAnswers: [],
            why: "One draft needs it.",
            intentIds: [],
          },
        );
        return {
          goalBefore,
          sent,
          asked,
          goalAfter: yield* store.loadGoal("g-1"),
          notes: yield* store.plannerNotes("g-1"),
          roundNotes: yield* store.roundNotes("rnd-1"),
        };
      }).pipe(Effect.scoped, Effect.provide(ObservationStore.layer(path))),
    );
    expect(read.goalBefore?.attention.count).toBe(0);
    expect(read.sent).toMatchObject({
      number: 1,
      state: "waiting",
      runningRound: { roundId: "rnd-1", number: 1 },
    });
    // A round from before `0009` took no notes, and one sent now is not its.
    expect(read.roundNotes).toEqual([]);
    expect(read.asked).toMatchObject({ number: 1, askedThisRound: 1 });
    expect(read.goalAfter?.attention.reasons).toEqual([
      { kind: "planner_question", count: 1 },
    ]);
    expect(read.notes.map((note) => note.state)).toEqual(["waiting"]);
  });
});

describe("0005: the goal loop's goal record (goal-loop's 0004, renumbered)", () => {
  /**
   * The chain as it stood before `0005`: a main database, its `0004_import_session_process_gone`
   * included, which is what an operator's existing main data folder holds.
   */
  const before = SqliteMigrator.fromRecord(
    Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => key < "0005"),
    ),
  );

  test("the chain before it ends at main's 0004, and it is the next entry", () => {
    const ids = Object.keys(MIGRATIONS);
    expect(ids.indexOf("0005_goal_loop_goals")).toBe(
      ids.indexOf("0004_import_session_process_gone") + 1,
    );
  });

  test("goal-loop's 0005, prompt edits, follows it as 0006, in port order", () => {
    const ids = Object.keys(MIGRATIONS);
    expect(ids.indexOf("0006_prompt_edits")).toBe(
      ids.indexOf("0005_goal_loop_goals") + 1,
    );
  });

  test("its snapshot of the built-in settings is today's built-in record, but for Plan automatically", () => {
    // The migration carries its own copy on purpose (it must write the same bytes forever);
    // the two agreed on the day it was written. Since slice 6c (goal port B1) the built-in
    // record plans automatically, and a goal that existed keeps the value it was given.
    expect(JSON.parse(BUILT_IN_GOAL_SETTINGS_0005)).toEqual(BUILT_IN_AT_0005);
  });

  /** A database on the chain before `0005`, holding goals in each of the old statuses. */
  const seededBefore = async () => {
    const path = newDatabasePath();
    const seeded = await runChain(path, before);
    expect(seeded._tag).toBe("Success");
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, description, created_at)
          VALUES ('g-old', 't', 'A coupon applies twice to one order', 1)`;
        yield* sql`INSERT INTO goals (id, target_id, name, description, created_at,
            status, ended_at, ended_by, end_reason)
          VALUES ('g-met', 't', 'Coupons', 'Check that coupons are single use.', 2,
            'met', 5, 'planner', 'Shown twice.')`;
        yield* sql`INSERT INTO goals (id, target_id, name, description, created_at,
            status, ended_at, ended_by, end_reason)
          VALUES ('g-gone', 't', 'Webhooks', 'Deliveries reach registered URLs only.', 3,
            'abandoned', 6, 'goal_agent', '')`;
        // Rows in tables that reference `goals`, so the column swap is shown to keep them.
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at)
          VALUES ('i-1', 'g-met', 't', 'Does a second checkout reuse it?', 4)`;
        yield* sql`INSERT INTO goal_sessions (goal_id, target_id, harness_session_id, opened_at)
          VALUES ('g-gone', 't', 'ses_1', 4)`;
      }),
    );
    return path;
  };

  test("old statuses map onto the new ones, who ended a goal and why are kept, and the name joins the title", async () => {
    const path = await seededBefore();
    const read = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const applied = yield* migrate;
        const goals = yield* sql<{
          id: string;
          title: string;
          status: string;
          ended_by: string | null;
          end_reason: string | null;
        }>`SELECT id, title, status, ended_by, end_reason FROM goals ORDER BY id`;
        const orphans = yield* sql.unsafe<Record<string, unknown>>(
          "PRAGMA foreign_key_check",
        );
        const columns = yield* sql.unsafe<{ name: string }>(
          "PRAGMA table_info(goals)",
        );
        return {
          applied,
          goals,
          orphans,
          columns: columns.map((column) => column.name),
        };
      }),
    );
    // This entry and the ones after it: main's own 0004 was already applied, and is not
    // re-run.
    expect(read.applied).toEqual([
      [5, "goal_loop_goals"],
      [6, "prompt_edits"],
      [7, "planner_chain"],
      [8, "round_steers"],
      [9, "planner_channels"],
      [10, "conversation_turns"],
      [11, "worker_chain"],
      [12, "attempt_definition"],
      [13, "goal_agent_sessions"],
      [14, "critical_action_claims"],
      [15, "critical_action_told"],
      [16, "agent_files"],
      [17, "auto_loop"],
      [18, "attempt_folders"],
      [19, "observation_assets"],
      [20, "observation_asset_position"],
      [21, "round_briefed_at"],
      [22, "observation_result_line"],
      [23, "goal_started_at"],
      [24, "goal_wind_down"],
      [25, "attempt_wind_down_end"],
      [26, "agent_records"],
      [27, "agent_file_not_offered"],
      [28, "attempt_end"],
      [29, "attempt_session_reopen"],
      [30, "brief_records"],
      [31, "inconclusive_reason"],
      [32, "skill_records"],
      [33, "facts"],
      [34, "goal_session_facts"],
      [35, "citations_and_triage"],
      [36, "intent_kinds"],
      [37, "session_compactions"],
      [38, "surface_tree"],
      [39, "intent_nodes"],
      [40, "grpc_under_prefix"],
      [41, "butler_stage"],
      [42, "constraints"],
      [43, "constraint_node_path"],
      [44, "planner_note_outcomes"],
      [45, "constraint_sent_by"],
      [46, "ended_goal_proposals"],
      [47, "fact_nodes_goal_reads"],
      [48, "fact_check_revision"],
      [49, "drop_fact_check_revision"],
      [50, "draft_side_quest"],
      [51, "drop_worker_observations"],
      [52, "findings"],
      [53, "report_reviewer_role"],
      [54, "report_pipeline"],
      [55, "report_wakes"],
      [56, "drop_report_notice_sent_at"],
      [57, "retire_report_with_operator"],
      [58, "session_permissions"],
      [59, "identity_requests"],
      [60, "dimension_nodes"],
      [61, "observation_placements"],
      [62, "goal_definition"],
      [63, "intent_order"],
      [64, "execution_contexts"],
      [65, "context_permissions"],
      [66, "read_only_option_goes"],
      [67, "fallback_main_agent"],
      [68, "main_evaluator_role"],
      [69, "saved_from_chat"],
      [70, "goal_pauses"],
      [71, "yolo_mode"],
      [72, "fallback_worker"],
    ]);
    expect(read.goals).toEqual([
      {
        id: "g-gone",
        title: "Webhooks — Deliveries reach registered URLs only.",
        status: "ended",
        ended_by: "goal_agent",
        end_reason: "",
      },
      {
        // The name is already in the description, so it is not repeated.
        id: "g-met",
        title: "Check that coupons are single use.",
        status: "completed_met",
        ended_by: "planner",
        end_reason: "Shown twice.",
      },
      {
        id: "g-old",
        title: "A coupon applies twice to one order",
        status: "running",
        ended_by: null,
        end_reason: null,
      },
    ]);
    expect(read.orphans).toEqual([]);
    expect(read.columns).not.toContain("name");
    expect(read.columns).not.toContain("description");
  });

  test("a goal that predates it reads as the built-in settings, built_in, version 1, unpinned", async () => {
    const path = await seededBefore();
    const row = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* migrate;
        const rows = yield* sql<{
          settings: string;
          settings_origin: string;
          settings_baseline: string;
          settings_version: number;
          pinned: number;
          status_changed_at: number | null;
        }>`SELECT settings, settings_origin, settings_baseline, settings_version, pinned,
                  status_changed_at
             FROM goals WHERE id = 'g-old'`;
        const defaults = yield* sql<{
          n: number;
        }>`SELECT COUNT(*) AS n FROM goal_defaults`;
        return { goal: rows[0], defaults: defaults[0]?.n };
      }),
    );

    expect(JSON.parse(row.goal?.settings ?? "")).toEqual(BUILT_IN_AT_0005);
    expect(JSON.parse(row.goal?.settings_baseline ?? "")).toEqual(
      BUILT_IN_AT_0005,
    );
    expect(row.goal?.settings_origin).toBe('"built_in"');
    expect(row.goal?.settings_version).toBe(1);
    expect(row.goal?.pinned).toBe(0);
    expect(row.goal?.status_changed_at).toBeNull();
    // No target saved defaults before there were any: the table starts empty.
    expect(row.defaults).toBe(0);
  });

  test("an old status it does not know fails the migration and leaves the file as it was", async () => {
    const path = await seededBefore();
    await withSql(
      path,
      (sql) => sql`UPDATE goals SET status = 'finished' WHERE id = 'g-old'`,
    );
    const outcome = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const result = yield* Effect.result(migrate);
        const status = yield* sql<{
          status: string;
        }>`SELECT status FROM goals WHERE id = 'g-met'`;
        return { result: result._tag, status: status[0]?.status };
      }),
    );
    expect(outcome).toEqual({ result: "Failure", status: "met" });
  });

  test("the new status column has a check and defaults to running", async () => {
    const path = newDatabasePath();
    const outcome = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* migrate;
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g', 't', 'A goal', 1)`;
        const status = yield* sql<{
          status: string;
        }>`SELECT status FROM goals WHERE id = 'g'`;
        const refused = yield* Effect.result(
          sql`UPDATE goals SET status = 'active' WHERE id = 'g'`,
        );
        return { status: status[0]?.status, refused: refused._tag };
      }),
    );
    expect(outcome).toEqual({ status: "running", refused: "Failure" });
  });

  test("goal_defaults refuses a version below 1 and a blank editor", async () => {
    const path = newDatabasePath();
    const outcome = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* migrate;
        const zero = yield* Effect.result(
          sql`INSERT INTO goal_defaults (target_id, settings, version, updated_at, updated_by)
            VALUES ('t', '{}', 0, 1, 'operator')`,
        );
        const blank = yield* Effect.result(
          sql`INSERT INTO goal_defaults (target_id, settings, version, updated_at, updated_by)
            VALUES ('t', '{}', 1, 1, '')`,
        );
        return { zero: zero._tag, blank: blank._tag };
      }),
    );
    expect(outcome).toEqual({ zero: "Failure", blank: "Failure" });
  });
});

describe("a database that is already current", () => {
  test("re-running either chain applies nothing", async () => {
    const hunt = newDatabasePath();
    const first = await withSql(hunt, () => migrate);
    const second = await withSql(hunt, () => migrate);
    const third = await withSql(hunt, (sql) =>
      Effect.gen(function* () {
        const applied = yield* migrate;
        return { applied, journal: yield* journalOf(sql) };
      }),
    );
    const control = newDatabasePath();
    await withSql(control, () => migrateControl);
    const controlAgain = await withSql(control, () => migrateControl);

    expect(first).toHaveLength(Object.keys(MIGRATIONS).length);
    expect(second).toEqual([]);
    expect(third.applied).toEqual([]);
    expect(third.journal.map((row) => row.migration_id)).toEqual(
      HUNT_CHAIN.map(([id]) => id),
    );
    expect(controlAgain).toEqual([]);
  });

  test("rows written after migrating survive a later migrate call", async () => {
    const path = newDatabasePath();
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* migrate;
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g', 't', 'the goal', 1)`;
      }),
    );
    const goals = await withSql(path, (sql) =>
      Effect.flatMap(
        migrate,
        () => sql<{ title: string }>`SELECT title FROM goals`,
      ),
    );

    expect(goals.map((row) => row.title)).toEqual(["the goal"]);
  });
});

/**
 * The constraints the baseline carries, each checked for what it *refuses*.
 *
 * A `CHECK`, a `UNIQUE` or a trigger is only worth declaring if the database enforces it
 * against a hand-rolled statement that never went through the store. That is the whole
 * point of putting them in the schema rather than in a handler, so it is what is asserted.
 */
describe("what the schema refuses", () => {
  /** A goal, an intent and a running attempt, which most inserts below hang off. */
  const seedGraph = (sql: SqlClient.SqlClient) =>
    Effect.gen(function* () {
      yield* sql`INSERT INTO goals (id, target_id, title, created_at)
        VALUES ('g', 't', 'g', 1)`;
      yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at)
        VALUES ('i', 'g', 't', 'q', 1)`;
      yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
          provider_id, model_id, status, started_at)
        VALUES ('a', 'i', 't', 'w', 'p', 'm', 'running', 1)`;
    });

  test("an observation cannot claim both record formats at once", async () => {
    // The only thing standing between a hand-rolled insert and a row that is a case-based
    // and a summary observation at the same time.
    const refused = await withSql(newDatabasePath(), (sql) =>
      Effect.gen(function* () {
        yield* migrate;
        yield* seedGraph(sql);
        return yield* Effect.result(
          sql`INSERT INTO observations (
              id, sequence, record_format, target_id, intent_id, attempt_id,
              harness_session_id, worker_id, tested_claim, outcome, interpretation,
              limitations, untested_dimensions, recorded_at, setup, cases,
              summary_conditions, summary_observed_behavior, summary_evidence_refs
            ) VALUES ('o', 1, 'case_based', 't', 'i', 'a', 's', 'w', 'c', 'positive',
              'i', '[]', '[]', 1, 'setup', '[]', '{}', 'behaviour', '[]')`,
        );
      }),
    );

    expect(refused._tag).toBe("Failure");
    if (refused._tag === "Failure") {
      expect(refused.failure.reason._tag).toBe("ConstraintError");
    }
  });

  test("an intent cannot declare a dimension no row holds", async () => {
    // `intents.addresses_dimension` is a **forward reference** in the baseline:
    // `observation_dimensions` is created after `intents`, because it references
    // `observations`, which references `intents`. SQLite resolves a foreign key at DML
    // time, so this is what proves the cycle left a live constraint rather than a dead
    // clause nothing checks.
    const outcome = await withSql(newDatabasePath(), (sql) =>
      Effect.gen(function* () {
        yield* migrate;
        yield* seedGraph(sql);
        const refused = yield* Effect.result(
          sql`INSERT INTO intents (id, goal_id, target_id, question, created_at,
                addresses_dimension)
              VALUES ('i2', 'g', 't', 'q', 2, 'dim_nope')`,
        );
        const accepted = yield* Effect.result(
          sql`INSERT INTO intents (id, goal_id, target_id, question, created_at,
                addresses_dimension)
              VALUES ('i3', 'g', 't', 'q', 3, NULL)`,
        );
        return { refused: refused._tag, accepted: accepted._tag };
      }),
    );

    // Null is the ordinary case and means only that the intent did not say.
    expect(outcome.accepted).toBe("Success");
    expect(outcome.refused).toBe("Failure");
  });

  test("a planner lineage takes a goal that exists and refuses one that does not", async () => {
    // `goal_id` is a real foreign key where a target id would have been a bare column,
    // because a goal is ours and a target folder is not.
    const outcome = await withSql(newDatabasePath(), (sql) =>
      Effect.gen(function* () {
        yield* migrate;
        yield* seedGraph(sql);
        const accepted = yield* Effect.result(
          sql`INSERT INTO planner_lineages (goal_id, harness_session_id, created_at)
            VALUES ('g', 'ses_lineage', 200)`,
        );
        const refused = yield* Effect.result(
          sql`INSERT INTO planner_lineages (goal_id, harness_session_id, created_at)
            VALUES ('goal_absent', 'ses_orphan', 201)`,
        );
        return { accepted: accepted._tag, refused: refused._tag };
      }),
    );

    expect(outcome.accepted).toBe("Success");
    expect(outcome.refused).toBe("Failure");
  });

  test("a recovery record is identified by its whole reconciliation state", async () => {
    // The key is `(attempt_id, observed_status, prior_status, resulting_status,
    // disposition, fence_before, fence_after)`. A narrower one conflates dispositions: a
    // pass that settles a running attempt and a later pass that finds it already final
    // agree on the observed and the resulting status while deciding different things.
    const insert = (
      sql: SqlClient.SqlClient,
      prior: string,
      disposition: string,
      fenceBefore: number,
      at: number,
    ) =>
      Effect.result(
        sql`INSERT INTO attempt_recoveries (
            attempt_id, observed_status, prior_status, resulting_status, disposition,
            detail, harness_session_id, fence_before, fence_after,
            observations_at_recovery, first_reconciled_at, last_reconciled_at, times
          ) VALUES ('a', 'succeeded', ${prior}, 'succeeded', ${disposition},
            ${`${disposition} detail`}, 'ses', ${fenceBefore}, 1, 0, ${at}, ${at}, 1)`,
      );

    const outcome = await withSql(newDatabasePath(), (sql) =>
      Effect.gen(function* () {
        yield* migrate;
        yield* seedGraph(sql);
        const settled = yield* insert(sql, "running", "settled", 0, 100);
        // Same attempt, same observed status, same resulting status, different decision:
        // this is the row a three-column key would have landed on top of the first.
        const alongside = yield* insert(
          sql,
          "succeeded",
          "already_final",
          1,
          200,
        );
        // And the identity still has to be an identity.
        const duplicate = yield* insert(sql, "running", "settled", 0, 300);
        return {
          settled: settled._tag,
          alongside: alongside._tag,
          duplicate,
          // `rowid` order is "the order first seen", which is what
          // `recoveriesForAttempt` reads: two reconciliations in the same millisecond
          // are ordinary and a timestamp cannot order them.
          rows: yield* sql<{
            prior_status: string;
            disposition: string;
          }>`SELECT prior_status, disposition FROM attempt_recoveries ORDER BY rowid`,
        };
      }),
    );

    expect(outcome.settled).toBe("Success");
    expect(outcome.alongside).toBe("Success");
    expect(outcome.duplicate._tag).toBe("Failure");
    if (outcome.duplicate._tag === "Failure") {
      expect(outcome.duplicate.failure.reason._tag).toBe("ConstraintError");
    }
    expect(
      outcome.rows.map((row) => [row.prior_status, row.disposition]),
    ).toEqual([
      ["running", "settled"],
      ["succeeded", "already_final"],
    ]);
  });

  test("an asset whose columns contradict its kind is refused, and identity is per target", async () => {
    const outcome = await withSql(newDatabasePath(), (sql) =>
      Effect.gen(function* () {
        yield* migrate;
        const insert = (
          id: string,
          kind: string,
          scheme: string | null,
          method: string | null,
          path_: string | null,
        ) =>
          Effect.result(
            sql`INSERT INTO assets (id, target_id, kind, identity, host, port,
                  scheme, method, path, first_seen_at)
                VALUES (${id}, 't', ${kind}, ${id}, 'h', 80, ${scheme}, ${method},
                        ${path_}, 1)`,
          );
        return {
          hostOk: (yield* insert("a", "host", null, null, null))._tag,
          hostWithMethod: (yield* insert("b", "host", null, "GET", null))._tag,
          endpointOk: (yield* insert("c", "endpoint", "http:", "GET", "/x"))
            ._tag,
          endpointWithoutMethod: (yield* insert(
            "d",
            "endpoint",
            "http:",
            null,
            "/x",
          ))._tag,
          duplicateIdentity: (yield* Effect.result(
            sql`INSERT INTO assets (id, target_id, kind, identity, host, port,
                  scheme, method, path, first_seen_at)
                VALUES ('e', 't', 'host', 'a', 'h', 80, NULL, NULL, NULL, 1)`,
          ))._tag,
          otherTargetSameIdentity: (yield* Effect.result(
            sql`INSERT INTO assets (id, target_id, kind, identity, host, port,
                  scheme, method, path, first_seen_at)
                VALUES ('f', 'other', 'host', 'a', 'h', 80, NULL, NULL, NULL, 1)`,
          ))._tag,
        };
      }),
    );

    expect(outcome.hostOk).toBe("Success");
    expect(outcome.endpointOk).toBe("Success");
    // The `CHECK` is what stops a row claiming to be a host with a method, or an endpoint
    // without one, whatever a handler believes it is writing.
    expect(outcome.hostWithMethod).toBe("Failure");
    expect(outcome.endpointWithoutMethod).toBe("Failure");
    // Identity is unique within a target and kind, which is where the domain merge
    // happens — and it does not reach across targets, which it must not.
    expect(outcome.duplicateIdentity).toBe("Failure");
    expect(outcome.otherTargetSameIdentity).toBe("Success");
  });

  test("a recorded event is immutable and undeletable in the database", async () => {
    const outcome = await withSql(newDatabasePath(), (sql) =>
      Effect.gen(function* () {
        yield* migrate;
        yield* sql`INSERT INTO events (id, sequence, target_id, kind, payload,
            operation, subject_id, recorded_at)
          VALUES ('evt_000001', 1, 't', 'asset.recorded', '{}', 'record_asset',
                  'asset-1', 1)`;
        const updated = yield* Effect.result(
          sql`UPDATE events SET kind = 'something.else' WHERE id = 'evt_000001'`,
        );
        const deleted = yield* Effect.result(
          sql`DELETE FROM events WHERE id = 'evt_000001'`,
        );
        const duplicateSequence = yield* Effect.result(
          sql`INSERT INTO events (id, sequence, target_id, kind, payload,
              operation, subject_id, recorded_at)
            VALUES ('evt_000002', 1, 't', 'asset.recorded', '{}', 'record_asset',
                    'asset-2', 2)`,
        );
        return {
          updated: updated._tag,
          deleted: deleted._tag,
          duplicateSequence: duplicateSequence._tag,
          rows: yield* sql<{
            id: string;
            kind: string;
          }>`SELECT id, kind FROM events`,
        };
      }),
    );

    // Not "we never wrote an UPDATE": the database refuses one.
    expect(outcome.updated).toBe("Failure");
    expect(outcome.deleted).toBe("Failure");
    expect(outcome.duplicateSequence).toBe("Failure");
    expect(outcome.rows).toEqual([
      { id: "evt_000001", kind: "asset.recorded" },
    ]);
  });

  test("the outbox refuses an unknown status, an unknown policy and an orphan request", async () => {
    const outcome = await withSql(newDatabasePath(), (sql) =>
      Effect.gen(function* () {
        yield* migrate;
        yield* sql`INSERT INTO events (id, sequence, target_id, kind, payload,
            operation, subject_id, recorded_at)
          VALUES ('evt_000001', 1, 't', 'asset.recorded', '{}', 'record_asset',
                  'asset-1', 1)`;
        const enqueue = (
          id: string,
          sequence: number,
          status: string,
          policy: string,
          eventId: string,
        ) =>
          Effect.result(
            sql`INSERT INTO outbox (id, sequence, target_id, request_type, payload,
                  recovery_policy, caused_by_event_id, status, attempts, enqueued_at)
                VALUES (${id}, ${sequence}, 't', 'asset.enrich', '{}', ${policy},
                        ${eventId}, ${status}, 0, 1)`,
          );
        return {
          ok: (yield* enqueue(
            "out_1",
            1,
            "pending",
            "safe_to_retry",
            "evt_000001",
          ))._tag,
          badStatus: (yield* enqueue(
            "out_2",
            2,
            "queued",
            "safe_to_retry",
            "evt_000001",
          ))._tag,
          badPolicy: (yield* enqueue(
            "out_3",
            3,
            "pending",
            "just_retry",
            "evt_000001",
          ))._tag,
          orphan: (yield* enqueue(
            "out_4",
            4,
            "pending",
            "safe_to_retry",
            "evt_999999",
          ))._tag,
        };
      }),
    );

    expect(outcome.ok).toBe("Success");
    expect(outcome.badStatus).toBe("Failure");
    expect(outcome.badPolicy).toBe("Failure");
    // An obligation with no event behind it is an obligation nobody can explain.
    expect(outcome.orphan).toBe("Failure");
  });

  test("an import session takes only the five end reasons, and null", async () => {
    const outcome = await withSql(newDatabasePath(), (sql) =>
      Effect.gen(function* () {
        yield* migrate;
        yield* sql`INSERT INTO import_sessions (
            import_id, target_id, harness_session_id, harness_instance_id, model,
            caller_scope, opened_at, session_created_at, ended_at, ended_reason
          ) VALUES ('imp_1', 'acme-corp', 'ses_1', 'pi', 'p/m',
                    'acme-corp/import/imp_1', 100, 150, 300, 'shutdown')`;
        // Null passes the `CHECK`, which is the open row.
        const open = yield* Effect.result(
          sql`INSERT INTO import_sessions (
              import_id, target_id, harness_session_id, model, caller_scope, opened_at
            ) VALUES ('imp_2', 'acme-corp', 'ses_2', 'p/m',
                      'acme-corp/import/imp_2', 400)`,
        );
        const unknown = yield* Effect.result(
          sql`UPDATE import_sessions SET ended_reason = 'crashed'
            WHERE import_id = 'imp_1'`,
        );
        // `0004`: a session whose harness process had ended on its own.
        const gone = yield* Effect.result(
          sql`INSERT INTO import_sessions (
              import_id, target_id, harness_session_id, model, caller_scope, opened_at,
              ended_at, ended_reason
            ) VALUES ('imp_4', 'acme-corp', 'ses_4', 'p/m',
                      'acme-corp/import/imp_4', 600, 700, 'process_gone')`,
        );
        // The row is written before the session exists, so an empty session id would be
        // a row naming nothing.
        const emptySession = yield* Effect.result(
          sql`INSERT INTO import_sessions (
              import_id, target_id, harness_session_id, model, caller_scope, opened_at
            ) VALUES ('imp_3', 'acme-corp', '', 'p/m',
                      'acme-corp/import/imp_3', 500)`,
        );
        return {
          open: open._tag,
          unknown: unknown._tag,
          gone: gone._tag,
          emptySession: emptySession._tag,
          rows: yield* sql<{
            import_id: string;
            ended_reason: string | null;
          }>`SELECT import_id, ended_reason FROM import_sessions
               ORDER BY import_id`,
        };
      }),
    );

    expect(outcome.open).toBe("Success");
    expect(outcome.unknown).toBe("Failure");
    expect(outcome.gone).toBe("Success");
    expect(outcome.emptySession).toBe("Failure");
    expect(outcome.rows).toEqual([
      { import_id: "imp_1", ended_reason: "shutdown" },
      { import_id: "imp_2", ended_reason: null },
      { import_id: "imp_4", ended_reason: "process_gone" },
    ]);
  });

  test("0004 carries every import session row of a 0003 database across, column for column", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => Number(key.slice(0, 4)) < 4),
    );
    const upTo3 = await runChain(path, SqliteMigrator.fromRecord(before));
    expect(upTo3._tag).toBe("Success");
    const outcome = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO import_sessions (
            import_id, target_id, harness_session_id, harness_instance_id, model,
            caller_scope, opened_at, session_created_at, ended_at, ended_reason,
            model_options, pages, agent_id
          ) VALUES ('imp_1', 'acme-corp', 'ses_1', 'pi', 'p/m',
                    'acme-corp/import/imp_1', 100, 150, 300, 'refused',
                    '{"effort":"high"}', '["https://a.example"]', 'importer'),
                   ('imp_2', 'acme-corp', 'ses_1', NULL, 'p/m',
                    'acme-corp/import/imp_2', 400, NULL, NULL, NULL,
                    NULL, NULL, 'importer')`;
        const all = sql<Record<string, unknown>>`SELECT * FROM import_sessions
          ORDER BY import_id`;
        const was = yield* all;
        const applied = yield* migrate;
        const now = yield* all;
        // The old `CHECK` refused it; the rebuilt table takes it.
        yield* sql`UPDATE import_sessions SET ended_at = 500,
            ended_reason = 'process_gone' WHERE import_id = 'imp_2'`;
        return {
          applied,
          was,
          now,
          left: yield* tablesOf(sql),
          ended: yield* sql<{
            ended_reason: string | null;
          }>`SELECT ended_reason FROM import_sessions WHERE import_id = 'imp_2'`,
          index: yield* sql<{
            name: string;
          }>`SELECT name FROM sqlite_master WHERE type = 'index'
               AND tbl_name = 'import_sessions' AND sql IS NOT NULL`,
        };
      }),
    );
    // Every entry above 0003 ran; the one under test is the first of them.
    expect(outcome.applied[0]).toEqual([4, "import_session_process_gone"]);
    // Every column carried across; `0016` adds `system_prompt`, null on every old row.
    expect(outcome.now.map((row) => row["system_prompt"])).toEqual([
      null,
      null,
    ]);
    expect(
      outcome.now.map((row) => {
        const rest: Record<string, unknown> = { ...row };
        delete rest["system_prompt"];
        return rest;
      }),
    ).toEqual([...outcome.was]);
    expect(outcome.was.length).toBe(2);
    expect(outcome.left).not.toContain("import_sessions_0003");
    expect(outcome.ended).toEqual([{ ended_reason: "process_gone" }]);
    expect(outcome.index).toEqual([{ name: "import_sessions_target_idx" }]);
  });

  test("the control registry holds its per-target state to two values", async () => {
    const outcome = await withSql(newDatabasePath(), (sql) =>
      Effect.gen(function* () {
        yield* migrateControl;
        yield* sql`INSERT INTO targets (id, name, scope_note, created_at)
          VALUES ('acme-corp', 'Acme', 'a note', 1)`;
        const ready = yield* Effect.result(
          sql`INSERT INTO target_schema_state (target_id, state, applied_through,
                detail, checked_at)
              VALUES ('acme-corp', 'ready', 1, '', 2)`,
        );
        const nonsense = yield* Effect.result(
          sql`UPDATE target_schema_state SET state = 'probably_fine'
            WHERE target_id = 'acme-corp'`,
        );
        const orphan = yield* Effect.result(
          sql`INSERT INTO target_schema_state (target_id, state, applied_through,
                detail, checked_at)
              VALUES ('no-such-target', 'ready', 1, '', 2)`,
        );
        return {
          ready: ready._tag,
          nonsense: nonsense._tag,
          orphan: orphan._tag,
          // Nullable, and null is the honest state of a target with no operator-chosen
          // folder — including the one `main.ts` registers to serve a fixture.
          workspace: yield* sql<{
            workspace_path: string | null;
          }>`SELECT workspace_path FROM targets`,
        };
      }),
    );

    expect(outcome.ready).toBe("Success");
    expect(outcome.nonsense).toBe("Failure");
    expect(outcome.orphan).toBe("Failure");
    expect(outcome.workspace).toEqual([{ workspace_path: null }]);
  });
});

describe("a failing migration", () => {
  /** The real chain plus one migration that breaks part-way through. */
  const brokenLoader = SqliteMigrator.fromRecord({
    ...MIGRATIONS,
    [`${BROKEN_ID}_broken`]: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Succeeds, so there is a schema change that must be rolled back.
      yield* sql`ALTER TABLE observations ADD COLUMN half_applied TEXT`;
      // Fails: no such table. A misspelled identifier is exactly the class of mistake
      // TypeScript cannot catch, which is why this test exists in this shape.
      yield* sql`SELECT * FROM observatoins`;
    }),
  });

  /** The corrective migration: forward-only, because the migrator has no `down`. */
  const fixedLoader = SqliteMigrator.fromRecord({
    ...MIGRATIONS,
    [`${BROKEN_ID}_broken`]: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ALTER TABLE observations ADD COLUMN half_applied TEXT`;
    }),
  });

  /** A goal and one observation, so a rollback has rows it could have destroyed. */
  const seedRows = (sql: SqlClient.SqlClient) =>
    Effect.gen(function* () {
      yield* sql`INSERT INTO goals (id, target_id, title, created_at)
        VALUES ('g', 't', 'the goal', 1)`;
      yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at)
        VALUES ('i', 'g', 't', 'q', 1)`;
      yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
          provider_id, model_id, status, started_at)
        VALUES ('a', 'i', 't', 'w', 'p', 'm', 'running', 1)`;
      yield* sql`INSERT INTO observations (
          id, sequence, record_format, target_id, intent_id, attempt_id,
          harness_session_id, worker_id, tested_claim, outcome, interpretation,
          limitations, untested_dimensions, recorded_at,
          summary_conditions, summary_observed_behavior, summary_evidence_refs
        ) VALUES ('obs_1', 1, 'summary', 't', 'i', 'a', 's', 'w', 'c', 'positive',
          'r', '[]', '[]', 1, '{}', 'seen', '[]')`;
    });

  test("names the migration that failed, in a typed error", async () => {
    const path = newDatabasePath();
    await withSql(path, () => migrate);
    const failure = await runChain(path, brokenLoader);

    // The migrator dies rather than failing, so without the conversion in
    // `runMigrations` this would tear the fiber down with nothing to assert on.
    expect(failure._tag).toBe("Failure");
    if (failure._tag === "Failure") {
      expect(failure.failure).toBeInstanceOf(DatabaseError);
      expect((failure.failure as DatabaseError).operation).toBe("migrate");
      expect((failure.failure as DatabaseError).reason).toContain("Failed");
      expect((failure.failure as DatabaseError).reason).toContain("99_broken");
    }
  });

  test("rolls back only the pending migration when earlier ones are already applied", async () => {
    const path = newDatabasePath();
    await withSql(path, (sql) => Effect.flatMap(migrate, () => seedRows(sql)));

    await runChain(path, brokenLoader);

    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        return {
          journal: yield* journalOf(sql),
          columns: yield* columnsOf(sql, "observations"),
          rows: yield* sql<{ id: string }>`SELECT id FROM observations`,
        };
      }),
    );

    // No journal row for the broken entry, and no half-applied column.
    expect(after.journal.map((row) => row.migration_id)).toEqual(
      HUNT_CHAIN.map(([id]) => id),
    );
    expect(after.columns).not.toContain("half_applied");
    // The migration that had already succeeded is untouched, data included.
    expect(after.columns).toContain("record_format");
    expect(after.rows.map((row) => row.id)).toEqual(["obs_1"]);
  });

  test("rolls back the whole run when the failing migration is in the first batch", async () => {
    // Worth stating explicitly, because it is not what a per-migration transaction would
    // do: the migrator wraps the *entire* run in one transaction
    // (`effect/src/sql/Migrator.ts:321`), so a fresh database whose first migrate call
    // hits a bad migration is left completely empty rather than half-built. With one
    // baseline entry that is also the only shape a failure can take on a fresh file.
    const path = newDatabasePath();
    const failure = await runChain(path, brokenLoader);
    expect(failure._tag).toBe("Failure");

    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        return {
          journal: yield* journalOf(sql),
          tables: yield* tablesOf(sql),
        };
      }),
    );

    expect(after.journal).toEqual([]);
    expect(after.tables).toEqual(["effect_sql_migrations"]);
  });

  test("the database recovers once the migration is corrected", async () => {
    const path = newDatabasePath();
    await withSql(path, (sql) => Effect.flatMap(migrate, () => seedRows(sql)));
    await runChain(path, brokenLoader);

    const recovered = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const applied = yield* runMigrations({ loader: fixedLoader });
          return {
            applied,
            journal: yield* journalOf(sql),
            columns: yield* columnsOf(sql, "observations"),
            rows: yield* sql<{ id: string }>`SELECT id FROM observations`,
          };
        }).pipe(Effect.provide(sqliteLayer(path))),
      ),
    );

    // Only the corrected migration is outstanding; the baseline is not re-applied, which
    // matters more here than it did under a long chain: re-running it would try to create
    // every table a second time.
    expect(recovered.applied.map(([id]) => id)).toEqual([Number(BROKEN_ID)]);
    expect(recovered.journal.map((row) => row.migration_id)).toEqual([
      ...HUNT_CHAIN.map(([id]) => id),
      Number(BROKEN_ID),
    ]);
    expect(recovered.columns).toContain("half_applied");
    expect(recovered.rows.map((row) => row.id)).toEqual(["obs_1"]);
  });

  test("a duplicate migration id is refused rather than half-applied", async () => {
    const duplicates: SqliteMigrator.Loader = Effect.succeed([
      [1, "first", Effect.void],
      [1, "also_first", Effect.void],
    ]);
    const failure = await runChain(newDatabasePath(), duplicates);

    expect(failure._tag).toBe("Failure");
    if (failure._tag === "Failure") {
      expect((failure.failure as DatabaseError).reason).toContain("Duplicates");
    }
  });
});

describe("a database another build of bit wrote (journal guard, goal port S1)", () => {
  /**
   * The journal of a goal-loop data folder, as that branch writes it: the first three
   * entries are this chain's, then its own `0004` onwards, which this chain gives other
   * names or does not have. The SQL of those entries is beside the point, so they are
   * no-ops: what the guard reads is the journal.
   */
  const goalLoopLoader = SqliteMigrator.fromRecord({
    ...Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => Number(key.slice(0, 4)) < 4),
    ),
    "0004_goal_loop_goals": Effect.void,
    "0005_prompt_edits": Effect.void,
    "0013_critical_action_claims": Effect.void,
  });

  const journalAt = (path: string) =>
    withSql(path, (sql) =>
      Effect.map(journalOf(sql), (rows) =>
        rows.map((row) => `${String(row.migration_id)}_${row.name}`),
      ),
    );

  test("a goal-loop-shaped hunt database is refused by name, and left exactly as it was", async () => {
    const path = newDatabasePath();
    expect((await runChain(path, goalLoopLoader))._tag).toBe("Success");
    const before = await journalAt(path);
    const tablesBefore = await withSql(path, tablesOf);

    const outcome = await Effect.runPromise(
      Effect.result(
        Effect.scoped(migrate.pipe(Effect.provide(sqliteLayer(path)))),
      ),
    );

    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      const error = outcome.failure;
      expect(error).toBeInstanceOf(DatabaseError);
      expect(error.operation).toBe("migrate");
      // One sentence: the file, the first foreign entry, and what to do.
      expect(error.reason).toContain(path);
      expect(error.reason).toContain("0004_goal_loop_goals (and 2 more)");
      expect(error.reason).toContain("fresh data folder");
    }
    // Nothing of this chain's ran: no `0004_import_session_process_gone` in the journal,
    // and no table changed.
    expect(await journalAt(path)).toEqual(before);
    expect(await withSql(path, tablesOf)).toEqual(tablesBefore);
  });

  test("an id above the newest this chain has is refused too, though every lower entry is ours", async () => {
    const path = newDatabasePath();
    await withSql(path, () => migrate);
    const ahead = SqliteMigrator.fromRecord({
      ...MIGRATIONS,
      "0099_from_a_later_build": Effect.void,
    });
    expect((await runChain(path, ahead))._tag).toBe("Success");
    const outcome = await runChain(path, migrationLoader);
    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      expect((outcome.failure as DatabaseError).reason).toContain(
        "0099_from_a_later_build",
      );
    }
  });

  test("a database merely behind this chain is migrated forward, not refused", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => Number(key.slice(0, 4)) < 3),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const outcome = await runChain(path, migrationLoader);
    expect(outcome._tag).toBe("Success");
    expect(await journalAt(path)).toEqual(
      HUNT_CHAIN.map(([id, name]) => `${String(id)}_${name}`),
    );
  });

  test("a control database with a foreign entry is refused by name", async () => {
    const path = newDatabasePath();
    const foreign = SqliteMigrator.fromRecord({
      ...CONTROL_MIGRATIONS,
      "0099_from_another_build": Effect.void,
    });
    expect((await runChain(path, foreign))._tag).toBe("Success");
    const outcome = await Effect.runPromise(
      Effect.result(
        Effect.scoped(migrateControl.pipe(Effect.provide(sqliteLayer(path)))),
      ),
    );
    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      expect(outcome.failure.reason).toContain(path);
      expect(outcome.failure.reason).toContain("0099_from_another_build");
      expect(outcome.failure.reason).toContain("0002_browser_sessions");
    }
  });
});

describe("0010: the conversation turns in flight (goal port P4 fix 1, M2)", () => {
  /** The chain as it stood before `0010`: a database from slice 4b. */
  const before = SqliteMigrator.fromRecord(
    Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => key < "0010"),
    ),
  );

  test("a database with goal sessions migrates with no turn marked, and a mark is written, rewritten and taken away", async () => {
    const path = newDatabasePath();
    expect((await runChain(path, before))._tag).toBe("Success");
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'A coupon applies twice to one order', 1)`;
        yield* sql`INSERT INTO goal_sessions (
            goal_id, target_id, harness_session_id, opened_at
          ) VALUES ('g-1', 't', 'ses-1', 2)`;
      }),
    );
    const read = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const migrated = yield* store.openConversationTurns();
        yield* store.openConversationTurn({
          harnessSessionId: "ses-1",
          targetId: "t",
        });
        yield* store.openConversationTurn({
          harnessSessionId: "ses-1",
          targetId: "t",
        });
        yield* store.openConversationTurn({
          harnessSessionId: "ses-2",
          targetId: "t",
        });
        const marked = yield* store.openConversationTurns();
        yield* store.settleConversationTurn("ses-1");
        // Taking away a mark nobody wrote is not an error.
        yield* store.settleConversationTurn("ses-unknown");
        const after = yield* store.openConversationTurns();
        return {
          migrated: [...migrated],
          marked: [...marked].sort(),
          after: [...after],
        };
      }).pipe(Effect.scoped, Effect.provide(ObservationStore.layer(path))),
    );
    expect(read).toEqual({
      migrated: [],
      marked: ["ses-1", "ses-2"],
      after: ["ses-2"],
    });
  });

  test("each write of a mark answers a new identity, and a settle naming one takes away only that one (goal port P6, P5 review F3)", async () => {
    const path = newDatabasePath();
    const read = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const mark = () =>
          store.openConversationTurn({
            harnessSessionId: "ses-1",
            targetId: "t",
          });
        // Within one millisecond, as a follow-up right behind a message is.
        const first = yield* mark();
        const second = yield* mark();
        yield* store.settleConversationTurn("ses-1", { openedAt: first });
        const afterStale = yield* store.openConversationTurns();
        yield* store.settleConversationTurn("ses-1", { openedAt: second });
        const afterOwn = yield* store.openConversationTurns();
        return {
          moved: second > first,
          afterStale: [...afterStale],
          afterOwn: [...afterOwn],
        };
      }).pipe(
        Effect.scoped,
        Effect.provide(ObservationStore.layer(path)),
        Effect.provide(TestClock.layer()),
      ),
    );
    expect(read).toEqual({ moved: true, afterStale: ["ses-1"], afterOwn: [] });
  });
});

describe("0014: one claim per critical action (goal-loop's 0012, renumbered)", () => {
  const before = SqliteMigrator.fromRecord(
    Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => key < "0014"),
    ),
  );

  test("a pending action from before keeps no claim, and a claim outside the two words is refused", async () => {
    const path = newDatabasePath();
    expect((await runChain(path, before))._tag).toBe("Success");
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'A goal', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at)
          VALUES ('i-1', 'g-1', 't', 'A question?', 1)`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
            harness_instance_id, provider_id, model_id, status, started_at)
          VALUES ('a-1', 'i-1', 't', 'w', 'stub', 'p', 'm', 'running', 1)`;
        yield* sql`INSERT INTO goal_sessions (id, goal_id, target_id, harness_session_id,
            opened_at, last_active_at)
          VALUES ('g-1', 'g-1', 't', 'ses', 1, 1)`;
        yield* sql`INSERT INTO goal_critical_actions (id, goal_id, target_id,
            goal_session_id, kind, attempt_id, intent_id, caller_scope, operation_id,
            message, why, requested_at)
          VALUES ('cra_1', 'g-1', 't', 'g-1', 'message', 'a-1', 'i-1', 't/goal/g-1/g-1',
            'op-1', 'Change it.', 'it writes', 5)`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const rows = await withSql(
      path,
      (sql) =>
        sql<{
          id: string;
          state: string;
          claim: string | null;
          claimed_at: number | null;
        }>`SELECT id, state, claim, claimed_at FROM goal_critical_actions`,
    );
    expect(rows).toEqual([
      { id: "cra_1", state: "pending", claim: null, claimed_at: null },
    ]);
    const refused = await withSql(path, (sql) =>
      Effect.result(
        sql`UPDATE goal_critical_actions SET claim = 'sending' WHERE id = 'cra_1'`,
      ),
    );
    expect(refused._tag).toBe("Failure");
  });
});

describe("0016: agent definitions move to files (goal port slice F)", () => {
  test("every edit the in-app editor left is copied into retired_prompt_edits, unwritten, and the editor's tables are dropped", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 16,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const opening = JSON.stringify([{ kind: "text", text: "RACE persona" }]);
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO agent_definition_edits (
            target_id, definition_id, role, description, opening, archived, version,
            edited_at, edited_by
          ) VALUES ('acme', 'worker-race', 'worker', 'Races.', ${opening}, 1, 2, 10,
                    'operator'),
                   ('acme', 'worker', 'worker', NULL, ${opening}, 0, 1, 11, 'operator')`;
        yield* sql`INSERT INTO brief_edits (
            target_id, brief_id, text, version, edited_at, edited_by
          ) VALUES ('acme', 'worker-attempt', ${opening}, 1, 12, 'operator'),
                   ('acme', 'planner-round', NULL, 2, 13, 'operator')`;
      }),
    );
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        return {
          tables: yield* tablesOf(sql),
          retired: yield* sql<Record<string, unknown>>`SELECT target_id, kind,
              record_id, role, description, opening, archived, text, written_at
            FROM retired_prompt_edits ORDER BY kind, record_id`,
          sets: yield* sql<{ n: number }>`SELECT count(*) AS n FROM agent_sets`,
        };
      }),
    );
    expect(after.tables).not.toContain("agent_definition_edits");
    expect(after.tables).not.toContain("brief_edits");
    expect(after.tables).toContain("agent_sets");
    expect(after.sets).toEqual([{ n: 0 }]);
    expect(after.retired).toEqual([
      {
        target_id: "acme",
        kind: "brief",
        record_id: "worker-attempt",
        role: null,
        description: null,
        opening: null,
        archived: 0,
        text: opening,
        written_at: null,
      },
      {
        target_id: "acme",
        kind: "definition",
        record_id: "worker",
        role: "worker",
        description: null,
        opening,
        archived: 0,
        text: null,
        written_at: null,
      },
      {
        target_id: "acme",
        kind: "definition",
        record_id: "worker-race",
        role: "worker",
        description: "Races.",
        opening,
        archived: 1,
        text: null,
        written_at: null,
      },
    ]);
  });
});

describe("0026: agent definitions as records (A10, bug-forge D)", () => {
  test("each agent of a loaded set becomes a record, linked to its file, with no hash yet; the list is emptied", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 26,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const agents = JSON.stringify([
      {
        name: "worker",
        role: "worker",
        description: "Runs.",
        persona: "WORKER persona.",
        file: "worker.md",
      },
      {
        name: "boundary",
        role: "challenger",
        description: "Edges.",
        persona: "EDGES.",
        file: "boundary.md",
      },
      // Not a role this build has: left out rather than failing the migration.
      {
        name: "x",
        role: "hacker",
        description: "d",
        persona: "p",
        file: "x.md",
      },
    ]);
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO agent_sets (target_id, folder, loaded_at, agents, problems)
                   VALUES ('acme', '/w/agent_definitions', 42, ${agents}, '[]'),
                          ('beta', '/w/b', NULL, 'not json', '[]')`;
      }),
    );
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        return {
          records: yield* sql<
            Record<string, unknown>
          >`SELECT target_id, name, role,
              description, body, file, file_text, text_hash, loaded_at, first_seen_at,
              mark, state, claimed_by, seeded_revision
            FROM agent_records ORDER BY target_id, name`,
          sets: yield* sql<
            Record<string, unknown>
          >`SELECT target_id, agents, seeded_at,
              seeded_count FROM agent_sets ORDER BY target_id`,
        };
      }),
    );
    expect(after.records).toEqual([
      {
        target_id: "acme",
        name: "boundary",
        role: "challenger",
        description: "Edges.",
        body: "EDGES.",
        file: "boundary.md",
        file_text: null,
        text_hash: "",
        loaded_at: 42,
        first_seen_at: 42,
        mark: null,
        state: "loaded",
        claimed_by: "[]",
        seeded_revision: null,
      },
      {
        target_id: "acme",
        name: "worker",
        role: "worker",
        description: "Runs.",
        body: "WORKER persona.",
        file: "worker.md",
        file_text: null,
        text_hash: "",
        loaded_at: 42,
        first_seen_at: 42,
        mark: null,
        state: "loaded",
        claimed_by: "[]",
        seeded_revision: null,
      },
    ]);
    expect(after.sets).toEqual([
      { target_id: "acme", agents: "[]", seeded_at: null, seeded_count: null },
      { target_id: "beta", agents: "[]", seeded_at: null, seeded_count: null },
    ]);
  });
});

describe("0027: agent records rebuilt for file_not_offered (bug-forge D review 2, L-C)", () => {
  test("every column of every record is copied across with its real value", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 27,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    // Every column holds a value of its own, none a default, and the three states 0026
    // allowed each appear once.
    const rows = [
      {
        target_id: "acme",
        name: "racer",
        role: "worker",
        description: "Sends twice.",
        body: "RACE body.",
        file: "racer.md",
        file_text: "---\nname: racer\n---\nRACE body.",
        text_hash: "h-racer",
        loaded_at: 1001,
        first_seen_at: 901,
        mark: "changed",
        state: "claimed_twice",
        claimed_by: '["racer.md","racer copy.md"]',
        seeded_revision: "rev-3",
      },
      {
        target_id: "acme",
        name: "worker",
        role: "worker",
        description: "Runs.",
        body: "WORKER body.",
        file: "worker.md",
        file_text: "# Seeded by bit\nWORKER body.",
        text_hash: "h-worker",
        loaded_at: 1002,
        first_seen_at: 902,
        mark: "new",
        state: "loaded",
        claimed_by: '["worker.md"]',
        seeded_revision: "rev-1",
      },
      {
        target_id: "beta",
        name: "edges",
        role: "challenger",
        description: "Edges.",
        body: "EDGES body.",
        file: "edges.md",
        file_text: "edges text",
        text_hash: "h-edges",
        loaded_at: 1003,
        first_seen_at: 903,
        mark: "changed",
        state: "file_missing",
        claimed_by: '["edges.md"]',
        seeded_revision: "rev-2",
      },
    ];
    await withSql(path, (sql) =>
      Effect.forEach(
        rows,
        (row) => sql`INSERT INTO agent_records ${sql.insert(row)}`,
        { discard: true },
      ),
    );
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        return {
          records: yield* sql<
            Record<string, unknown>
          >`SELECT target_id, name, role, description, body, file, file_text, text_hash,
              loaded_at, first_seen_at, mark, state, claimed_by, seeded_revision
            FROM agent_records ORDER BY target_id, name`,
          aside: yield* sql<{
            name: string;
          }>`SELECT name FROM sqlite_master WHERE name = 'agent_records_0026'`,
        };
      }),
    );
    expect(after.records).toEqual(rows);
    expect(after.aside).toEqual([]);
  });
});

describe("0028: a worker's own end (bug-forge C3, end_attempt)", () => {
  test("upgrading a database that already holds attempts keeps every one as it was, with no end (fix 1, L2)", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 28,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const rows = [
      {
        id: "att-done",
        status: "succeeded",
        started_at: 11,
        ended_at: 21,
        handoff_state: "stored",
        handoff_summary: "Tried GET /a: 200.",
        chain_index: 0,
      },
      {
        id: "att-stopped",
        status: "interrupted",
        started_at: 12,
        ended_at: 22,
        handoff_state: "not_asked",
        handoff_summary: null,
        chain_index: 1,
      },
      {
        id: "att-running",
        status: "running",
        started_at: 13,
        ended_at: null,
        handoff_state: null,
        handoff_summary: null,
        chain_index: 2,
      },
    ];
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        // The attempts alone are under test: the intent they would name is not seeded.
        yield* sql.unsafe("PRAGMA foreign_keys = OFF");
        yield* Effect.forEach(
          rows,
          (row) =>
            sql`INSERT INTO attempts (
                  id, intent_id, target_id, worker_id, provider_id, model_id, status,
                  started_at, ended_at, handoff_state, handoff_summary, chain_run,
                  chain_index
                ) VALUES (
                  ${row.id}, 'int-1', 'acme', 'w', 'p', 'm', ${row.status},
                  ${row.started_at}, ${row.ended_at}, ${row.handoff_state},
                  ${row.handoff_summary}, 1, ${row.chain_index}
                )`,
          { discard: true },
        );
      }),
    );
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        return {
          rows: yield* sql<
            Record<string, unknown>
          >`SELECT id, status, started_at, ended_at, handoff_state, handoff_summary,
              chain_index
            FROM attempts ORDER BY id`,
          ends: yield* sql<
            Record<string, unknown>
          >`SELECT end_at, end_verdict, end_reason, end_summary, end_operation_id
            FROM attempts ORDER BY id`,
          integrity: yield* sql.unsafe<{
            integrity_check: string;
          }>("PRAGMA integrity_check"),
        };
      }),
    );
    expect(after.rows).toEqual(
      [...rows].sort((a, b) => a.id.localeCompare(b.id)),
    );
    expect(after.ends).toEqual(
      rows.map(() => ({
        end_at: null,
        end_verdict: null,
        end_reason: null,
        end_summary: null,
        end_operation_id: null,
      })),
    );
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
  });

  test("an attempt has five end columns, null until it ends; the verdict takes only the three outcomes, or null", async () => {
    const path = newDatabasePath();
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const read = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const columns = yield* sql.unsafe<{ name: string }>(
          "PRAGMA table_info(attempts)",
        );
        // The verdict's CHECK alone is under test: the intent it would name is not seeded.
        yield* sql.unsafe("PRAGMA foreign_keys = OFF");
        const insert = (id: string, verdict: string | null) =>
          sql`INSERT INTO attempts (
                id, intent_id, target_id, worker_id, provider_id, model_id, status,
                started_at, end_verdict
              ) VALUES (${id}, 'int-1', 'acme', 'w', 'p', 'm', 'running', 1, ${verdict})`;
        const kept = yield* Effect.forEach(
          [
            ["a-pos", "positive"],
            ["a-neg", "negative"],
            ["a-inc", "inconclusive"],
            ["a-none", null],
            ["a-bad", "maybe"],
          ] as const,
          ([id, verdict]) =>
            Effect.map(Effect.result(insert(id, verdict)), (result) => [
              id,
              result._tag,
            ]),
        );
        const fresh = yield* sql<
          Record<string, unknown>
        >`SELECT end_at, end_verdict, end_reason, end_summary, end_operation_id
            FROM attempts WHERE id = 'a-none'`;
        return {
          columns: columns
            .map((column) => column.name)
            // 0031's `end_inconclusive_reason` and 0036's result columns have their own
            // tests below.
            .filter(
              (name) =>
                name.startsWith("end_") &&
                name !== "end_inconclusive_reason" &&
                name !== "end_result" &&
                name !== "end_marker_results" &&
                name !== "end_constraint_id" &&
                name !== "end_outdated_fact_id",
            ),
          kept,
          fresh,
        };
      }),
    );
    expect(read.columns).toEqual([
      "end_at",
      "end_verdict",
      "end_reason",
      "end_summary",
      "end_operation_id",
    ]);
    expect(read.kept).toEqual([
      ["a-pos", "Success"],
      ["a-neg", "Success"],
      ["a-inc", "Success"],
      ["a-none", "Success"],
      ["a-bad", "Failure"],
    ]);
    expect(read.fresh).toEqual([
      {
        end_at: null,
        end_verdict: null,
        end_reason: null,
        end_summary: null,
        end_operation_id: null,
      },
    ]);
  });
});

describe("0029: Resume reopens the paused attempt's session (bug-forge C4)", () => {
  test("upgrading keeps every attempt, none continuing another; a second running attempt on one session is refused, a settled one beside it is not", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 29,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const insert = (
      sql: SqlClient.SqlClient,
      id: string,
      status: string,
      session: string | null,
      continues: string | null = null,
    ) =>
      continues === null
        ? sql`INSERT INTO attempts (
                id, intent_id, target_id, worker_id, provider_id, model_id, status,
                started_at, harness_session_id
              ) VALUES (${id}, 'int-1', 'acme', 'w', 'p', 'm', ${status}, 1, ${session})`
        : sql`INSERT INTO attempts (
                id, intent_id, target_id, worker_id, provider_id, model_id, status,
                started_at, harness_session_id, continues_attempt_id
              ) VALUES (${id}, 'int-1', 'acme', 'w', 'p', 'm', ${status}, 1, ${session},
                        ${continues})`;
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql.unsafe("PRAGMA foreign_keys = OFF");
        yield* insert(sql, "att-old", "interrupted", "ses-1");
        yield* insert(sql, "att-none", "running", null);
      }),
    );
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const read = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql.unsafe("PRAGMA foreign_keys = OFF");
        const kept = yield* sql<
          Record<string, unknown>
        >`SELECT id, continues_attempt_id, reopen_refused FROM attempts ORDER BY id`;
        const results = [];
        // A reopen of att-old: running on its session, continuing it.
        results.push(
          (yield* Effect.result(
            insert(sql, "att-new", "running", "ses-1", "att-old"),
          ))._tag,
        );
        // A second running attempt on the same session: refused.
        results.push(
          (yield* Effect.result(
            insert(sql, "att-twin", "running", "ses-1", "att-old"),
          ))._tag,
        );
        // Sessionless rows never collide.
        results.push(
          (yield* Effect.result(insert(sql, "att-none-2", "running", null)))
            ._tag,
        );
        return { kept, results };
      }),
    );
    expect(read.kept).toEqual([
      { id: "att-none", continues_attempt_id: null, reopen_refused: null },
      { id: "att-old", continues_attempt_id: null, reopen_refused: null },
    ]);
    expect(read.results).toEqual(["Success", "Failure", "Success"]);
  });
});

describe("0030: briefs as records (bug-forge E)", () => {
  test("upgrading a 0029 database keeps its agent folder row, adds the briefs columns empty, and the records' checks hold", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 30,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(path, (sql) =>
      Effect.asVoid(sql`INSERT INTO agent_sets
                          (target_id, folder, loaded_at, agents, problems, error, seeded_at,
                           seeded_count, ignored_files)
                        VALUES ('acme', '/ws/agent_definitions', 7, '[]',
                                '[{"file":"x.md","problem":"no front matter"}]', NULL, 7, 5,
                                '["old.md"]')`),
    );
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const read = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const row = yield* sql<
          Record<string, unknown>
        >`SELECT * FROM agent_sets`;
        const insert = (state: string, mark: string | null) =>
          sql`INSERT INTO brief_records
                (target_id, moment, body, file, file_text, text_hash, loaded_at,
                 first_seen_at, mark, state)
              VALUES ('acme', ${`m-${state}-${String(mark)}`}, 'b', 'f.md', 't', 'h', 1, 1,
                      ${mark}, ${state})`;
        const results = [];
        for (const [state, mark] of [
          ["loaded", "new"],
          ["file_missing", null],
          ["claimed_twice", "changed"],
          ["file_not_offered", null],
          ["gone", null],
          ["loaded", "moved"],
        ] as const)
          results.push((yield* Effect.result(insert(state, mark)))._tag);
        const defaults = yield* sql<
          Record<string, unknown>
        >`SELECT claimed_by, seeded_revision, unknown_variables FROM brief_records
          WHERE moment = 'm-loaded-new'`;
        return { row, results, defaults };
      }),
    );
    expect(read.row).toEqual([
      {
        target_id: "acme",
        folder: "/ws/agent_definitions",
        loaded_at: 7,
        agents: "[]",
        problems: '[{"file":"x.md","problem":"no front matter"}]',
        error: null,
        seeded_at: 7,
        seeded_count: 5,
        ignored_files: '["old.md"]',
        briefs_loaded_at: null,
        brief_problems: "[]",
        briefs_error: null,
        briefs_seeded_at: null,
        briefs_seeded_count: null,
      },
    ]);
    expect(read.results).toEqual([
      "Success",
      "Success",
      "Success",
      "Success",
      "Failure",
      "Failure",
    ]);
    expect(read.defaults).toEqual([
      { claimed_by: "[]", seeded_revision: null, unknown_variables: "[]" },
    ]);
  });
});

describe("0031: why an inconclusive result is inconclusive (findings loop F1)", () => {
  const observation = (
    sql: SqlClient.SqlClient,
    id: string,
    sequence: number,
    outcome: string,
    reason?: string | null,
  ) =>
    reason === undefined
      ? sql`INSERT INTO observations (id, sequence, record_format, target_id,
              intent_id, attempt_id, harness_session_id, worker_id, tested_claim,
              outcome, interpretation, limitations, untested_dimensions, recorded_at,
              setup, cases)
            VALUES (${id}, ${sequence}, 'case_based', 't', 'i-1', 'a-1', 's', 'w',
              'claim', ${outcome}, 'i', '[]', '[]', 35, 'setup', '[]')`
      : sql`INSERT INTO observations (id, sequence, record_format, target_id,
              intent_id, attempt_id, harness_session_id, worker_id, tested_claim,
              outcome, inconclusive_reason, interpretation, limitations,
              untested_dimensions, recorded_at, setup, cases)
            VALUES (${id}, ${sequence}, 'case_based', 't', 'i-1', 'a-1', 's', 'w',
              'claim', ${outcome}, ${reason}, 'i', '[]', '[]', 35, 'setup', '[]')`;
  const attempt = (
    sql: SqlClient.SqlClient,
    id: string,
    verdict: string | null,
    reason?: string | null,
  ) =>
    reason === undefined
      ? sql`INSERT INTO attempts (id, intent_id, target_id, worker_id, provider_id,
              model_id, status, started_at, ended_at, end_at, end_verdict, end_reason,
              end_summary, end_operation_id)
            VALUES (${id}, 'i-1', 't', 'w', 'p', 'm', 'succeeded', 30, 40, 39,
              ${verdict}, 'why', 'summary', ${`op-${id}`})`
      : sql`INSERT INTO attempts (id, intent_id, target_id, worker_id, provider_id,
              model_id, status, started_at, ended_at, end_at, end_verdict, end_reason,
              end_summary, end_operation_id, end_inconclusive_reason)
            VALUES (${id}, 'i-1', 't', 'w', 'p', 'm', 'succeeded', 30, 40, 39,
              ${verdict}, 'why', 'summary', ${`op-${id}`}, ${reason})`;

  test("upgrading a 0030 database keeps its inconclusive observations and attempt ends, with no reason invented", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 31,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        // The rows alone are under test: the goal and intent they would name are not seeded.
        yield* sql.unsafe("PRAGMA foreign_keys = OFF");
        yield* attempt(sql, "a-1", "inconclusive");
        yield* attempt(sql, "a-2", "negative");
        yield* attempt(sql, "a-3", null);
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id, provider_id,
              model_id, status, started_at)
            VALUES ('a-4', 'i-1', 't', 'w', 'p', 'm', 'running', 30)`;
        yield* observation(sql, "o-1", 1, "inconclusive");
        yield* observation(sql, "o-2", 2, "positive");
        yield* observation(sql, "o-3", 3, "negative");
      }),
    );
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        return {
          observations: yield* sql<
            Record<string, unknown>
          >`SELECT id, sequence, outcome, tested_claim, interpretation, setup,
              inconclusive_reason
            FROM observations ORDER BY id`,
          attempts: yield* sql<
            Record<string, unknown>
          >`SELECT id, status, end_at, end_verdict, end_reason, end_summary,
              end_operation_id, end_inconclusive_reason
            FROM attempts ORDER BY id`,
          integrity: yield* sql.unsafe<{
            integrity_check: string;
          }>("PRAGMA integrity_check"),
        };
      }),
    );
    expect(after.observations).toEqual(
      (
        [
          ["o-1", 1, "inconclusive"],
          ["o-2", 2, "positive"],
          ["o-3", 3, "negative"],
        ] as const
      ).map(([id, sequence, outcome]) => ({
        id,
        sequence,
        outcome,
        tested_claim: "claim",
        interpretation: "i",
        setup: "setup",
        inconclusive_reason: null,
      })),
    );
    expect(after.attempts).toEqual([
      {
        id: "a-1",
        status: "succeeded",
        end_at: 39,
        end_verdict: "inconclusive",
        end_reason: "why",
        end_summary: "summary",
        end_operation_id: "op-a-1",
        end_inconclusive_reason: null,
      },
      {
        id: "a-2",
        status: "succeeded",
        end_at: 39,
        end_verdict: "negative",
        end_reason: "why",
        end_summary: "summary",
        end_operation_id: "op-a-2",
        end_inconclusive_reason: null,
      },
      {
        id: "a-3",
        status: "succeeded",
        end_at: 39,
        end_verdict: null,
        end_reason: "why",
        end_summary: "summary",
        end_operation_id: "op-a-3",
        end_inconclusive_reason: null,
      },
      {
        id: "a-4",
        status: "running",
        end_at: null,
        end_verdict: null,
        end_reason: null,
        end_summary: null,
        end_operation_id: null,
        end_inconclusive_reason: null,
      },
    ]);
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
  });

  test("a reason is kept only on an inconclusive result; an inconclusive result may have none; a blank reason is refused", async () => {
    const path = newDatabasePath();
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const read = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql.unsafe("PRAGMA foreign_keys = OFF");
        const observations = [];
        for (const [id, outcome, reason] of [
          ["o-inc", "inconclusive", "rate_limited"],
          ["o-inc-none", "inconclusive", null],
          ["o-inc-blank", "inconclusive", ""],
          ["o-pos", "positive", "rate_limited"],
          ["o-neg", "negative", "other"],
          ["o-pos-none", "positive", null],
        ] as const)
          observations.push([
            id,
            (yield* Effect.result(
              observation(sql, id, observations.length + 1, outcome, reason),
            ))._tag,
          ]);
        const attempts = [];
        for (const [id, verdict, reason] of [
          ["a-inc", "inconclusive", "out_of_time"],
          ["a-inc-none", "inconclusive", null],
          ["a-inc-blank", "inconclusive", ""],
          ["a-pos", "positive", "out_of_time"],
          ["a-neg", "negative", "other"],
          // A wind-down's end without a verdict: a null verdict must not pass as unknown.
          ["a-none", null, "out_of_time"],
          ["a-none-none", null, null],
        ] as const)
          attempts.push([
            id,
            (yield* Effect.result(attempt(sql, id, verdict, reason)))._tag,
          ]);
        // An update cannot move a reason onto another result either.
        const moved = yield* Effect.result(
          sql`UPDATE attempts SET end_verdict = 'negative' WHERE id = 'a-inc'`,
        );
        return { observations, attempts, moved: moved._tag };
      }),
    );
    expect(read.observations).toEqual([
      ["o-inc", "Success"],
      ["o-inc-none", "Success"],
      ["o-inc-blank", "Failure"],
      ["o-pos", "Failure"],
      ["o-neg", "Failure"],
      ["o-pos-none", "Success"],
    ]);
    expect(read.attempts).toEqual([
      ["a-inc", "Success"],
      ["a-inc-none", "Success"],
      ["a-inc-blank", "Failure"],
      ["a-pos", "Failure"],
      ["a-neg", "Failure"],
      ["a-none", "Failure"],
      ["a-none-none", "Success"],
    ]);
    expect(read.moved).toBe("Failure");
  });

  /*
   * F1 review 1, L1 (the store's decision 6): `end_attempt`'s request hash carries the
   * reason only when one is given, so a receipt a server wrote before the field existed
   * still matches the worker's exact retry after the upgrade. The receipt is seeded here as
   * that server wrote it — the hash over the caller and the four fields the call then had,
   * spelled out below rather than taken from today's code — and the retry goes through the
   * current store.
   */
  test("an end_attempt accepted before the upgrade still replays after it: same operation id, replayed, no conflict", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 31,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    // The canonical JSON a receipt hash is taken over: keys sorted, as the store writes it.
    const canonical = (value: unknown): string => {
      if (value === null || typeof value !== "object")
        return JSON.stringify(value);
      if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
      return `{${Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, each]) => `${JSON.stringify(key)}:${canonical(each)}`)
        .join(",")}}`;
    };
    const caller = {
      _tag: "attempt",
      callerScope: "t/a-1",
      targetId: "t",
      intentId: "i-1",
      attemptId: "a-1",
      harnessSessionId: "s",
      workerId: "w",
      attemptFence: 0,
    } as const;
    // The hash covers the caller's authority fields, never its discriminant.
    const callerFields: Record<string, unknown> = { ...caller };
    delete callerFields["_tag"];
    // What a worker sent before F1: an inconclusive verdict, and no reason to give.
    const input = {
      operationId: "end-before-f1",
      verdict: "inconclusive",
      reason: "The target answered 429 from the third request on.",
      handoffSummary: "Tried POST /redeem three times; throttled after two.",
    } as const;
    const hashBeforeF1 = new Bun.CryptoHasher("sha256")
      .update(canonical({ caller: callerFields, input }))
      .digest("hex");
    const answered = {
      attemptId: "a-1",
      verdict: "inconclusive",
      endedAt: 39,
      replayed: false,
      next: "Your attempt has ended.",
    } as const;
    await withSql(
      path,
      (sql) =>
        sql`INSERT INTO command_receipts
              (key, caller_scope, operation, operation_id, request_hash, result, created_at)
            VALUES (${`${caller.callerScope}:end_attempt:${input.operationId}`},
              ${caller.callerScope}, 'end_attempt', ${input.operationId},
              ${hashBeforeF1}, ${JSON.stringify(answered)}, 39)`,
    );
    // Opening the store runs 0031 and everything after it.
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        return {
          // The worker's transport retries the call exactly as it first sent it.
          retry: yield* store.recordAttemptEnd(caller, input),
          // And again: a replay writes nothing, so it answers the same every time.
          again: yield* store.recordAttemptEnd(caller, input),
          // A reason added under the old operation id is other input.
          changed: yield* Effect.flip(
            store.recordAttemptEnd(caller, {
              ...input,
              inconclusiveReason: "rate_limited",
            }),
          ),
        };
      }).pipe(Effect.scoped, Effect.provide(ObservationStore.layer(path))),
    );
    expect(outcome.retry).toEqual({ ...answered, replayed: true });
    expect(outcome.again).toEqual({ ...answered, replayed: true });
    expect(outcome.changed).toMatchObject({ reason: "conflict" });
  });
});

describe("0032: the operator's skills, and the skills an intent's workers get (findings loop F3)", () => {
  test("upgrading a 0031 database adds the three tables empty and leaves its intents as they were, with no skills", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 32,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const intentsBefore = await withSql(path, (sql) =>
      Effect.gen(function* () {
        expect(yield* tablesOf(sql)).not.toContain("intent_skills");
        yield* sql`INSERT INTO goals (id, target_id, title, status, created_at)
            VALUES ('g-1', 't', 'A goal', 'running', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at, status)
            VALUES ('i-1', 'g-1', 't', 'Does it hold?', 2, 'open')`;
        return yield* sql<Record<string, unknown>>`SELECT * FROM intents`;
      }),
    );
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        return {
          intents: yield* sql<Record<string, unknown>>`SELECT * FROM intents`,
          counts: yield* sql<{ table: string; rows: number }>`
            SELECT 'skill_records' AS "table", COUNT(*) AS rows FROM skill_records
            UNION ALL SELECT 'skill_scans', COUNT(*) FROM skill_scans
            UNION ALL SELECT 'intent_skills', COUNT(*) FROM intent_skills`,
          integrity: yield* sql.unsafe<{
            integrity_check: string;
          }>("PRAGMA integrity_check"),
        };
      }),
    );
    // As they were; 0036 makes every older intent an exploration one, with no statement,
    // and 0047 one that tests no fact.
    expect(after.intents).toEqual(
      intentsBefore.map((row) => ({
        ...row,
        kind: "exploration",
        statement: null,
        fact_id: null,
        // 0063 gives no intent a turn of its own.
        turn_at: null,
      })),
    );
    expect(after.counts).toEqual([
      { table: "skill_records", rows: 0 },
      { table: "skill_scans", rows: 0 },
      { table: "intent_skills", rows: 0 },
    ]);
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    // And the store reads the old intent with no skills chosen.
    const read = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        return (yield* store.intent("i-1"))?.workerSkills;
      }).pipe(Effect.scoped, Effect.provide(ObservationStore.layer(path))),
    );
    expect(read).toEqual([]);
  });

  test("an intent's skills are names in order: one per position, each name once, only for an intent that exists", async () => {
    const path = newDatabasePath();
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const outcome = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, status, created_at)
            VALUES ('g-1', 't', 'A goal', 'running', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at, status)
            VALUES ('i-1', 'g-1', 't', 'Does it hold?', 2, 'open')`;
        const add = (intentId: string, position: number, name: string) =>
          Effect.map(
            Effect.result(
              sql`INSERT INTO intent_skills (intent_id, position, skill_name)
                  VALUES (${intentId}, ${position}, ${name})`,
            ),
            (result) => result._tag,
          );
        return {
          writes: [
            yield* add("i-1", 1, "second"),
            yield* add("i-1", 0, "first"),
            // The same position, the same name, an empty name, an intent that is not there.
            yield* add("i-1", 0, "another"),
            yield* add("i-1", 2, "first"),
            yield* add("i-1", 3, ""),
            yield* add("i-none", 0, "first"),
          ],
        };
      }),
    );
    expect(outcome.writes).toEqual([
      "Success",
      "Success",
      "Failure",
      "Failure",
      "Failure",
      "Failure",
    ]);
    const read = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        return (yield* store.intent("i-1"))?.workerSkills;
      }).pipe(Effect.scoped, Effect.provide(ObservationStore.layer(path))),
    );
    // Read in position order, whatever order they were written in.
    expect(read).toEqual(["first", "second"]);
  });
});

describe("0033: a target's facts (findings loop F2)", () => {
  test("upgrading a 0032 database adds the three tables empty and leaves its attempts and observations as they were, with no facts revision", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 33,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const rowsBefore = await withSql(path, (sql) =>
      Effect.gen(function* () {
        expect(yield* tablesOf(sql)).not.toContain("facts");
        yield* sql`INSERT INTO goals (id, target_id, title, status, created_at)
            VALUES ('g-1', 't', 'A goal', 'running', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at, status)
            VALUES ('i-1', 'g-1', 't', 'Does it hold?', 2, 'open')`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
              provider_id, model_id, status, started_at)
            VALUES ('a-1', 'i-1', 't', 'w', 'p', 'm', 'succeeded', 3)`;
        return yield* sql<Record<string, unknown>>`SELECT * FROM attempts`;
      }),
    );
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        return {
          attempts: yield* sql<Record<string, unknown>>`SELECT * FROM attempts`,
          counts: yield* sql<{ table: string; rows: number }>`
            SELECT 'facts' AS "table", COUNT(*) AS rows FROM facts
            UNION ALL SELECT 'fact_revisions', COUNT(*) FROM fact_revisions
            UNION ALL SELECT 'fact_history', COUNT(*) FROM fact_history`,
          integrity: yield* sql.unsafe<{
            integrity_check: string;
          }>("PRAGMA integrity_check"),
        };
      }),
    );
    // The old attempt is as it was, with no revision invented for it.
    expect(after.attempts).toEqual(
      rowsBefore.map((row) => ({
        ...row,
        facts_revision: null,
        // 0036's result columns: an older attempt gave none.
        end_result: null,
        end_marker_results: null,
        // 0037's stamps: an older attempt was started under neither setting.
        compaction_resend: null,
        compaction_handoff_after: null,
        // 0042's: nor given a constraint, nor ended on one.
        constraints_revision: null,
        end_constraint_id: null,
        // 0048's: nor ended on an older version of a fact (0049 drops its other column).
        end_outdated_fact_id: null,
        // 0055's: nor was it ever parked on a report.
        parked_at: null,
        // 0072's: nor was its run looked at.
        safety_stops: "[]",
        checked: null,
      })),
    );
    expect(after.counts).toEqual([
      { table: "facts", rows: 0 },
      { table: "fact_revisions", rows: 0 },
      { table: "fact_history", rows: 0 },
    ]);
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    // And the store reads the old target with no facts at revision 0.
    const read = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        return {
          set: yield* store.approvedFactsAt("t"),
          attempt: (yield* store.loadAttempt("a-1", "t"))?.facts_revision,
        };
      }).pipe(Effect.scoped, Effect.provide(ObservationStore.layer(path))),
    );
    expect(read).toEqual({ set: { revision: 0, facts: [] }, attempt: null });
  });

  test("the columns' own rules: one status of four, an agent's fact names its role, a decline carries its reason, a history row belongs to a fact", async () => {
    const path = newDatabasePath();
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const writes = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const tried = (statement: Effect.Effect<unknown, unknown>) =>
          Effect.map(Effect.result(statement), (result) => result._tag);
        return [
          yield* tried(sql`INSERT INTO facts (id, target_id, body, status, created_by, created_at)
              VALUES ('f-1', 't', 'A fact.', 'approved', 'operator', 1)`),
          // An unknown status, an empty body.
          yield* tried(sql`INSERT INTO facts (id, target_id, body, status, created_by, created_at)
              VALUES ('f-2', 't', 'A fact.', 'draft', 'operator', 1)`),
          yield* tried(sql`INSERT INTO facts (id, target_id, body, status, created_by, created_at)
              VALUES ('f-3', 't', '', 'approved', 'operator', 1)`),
          // An agent's fact with no role, and an operator's with one.
          yield* tried(sql`INSERT INTO facts (id, target_id, body, status, created_by, created_at)
              VALUES ('f-4', 't', 'A fact.', 'pending', 'agent', 1)`),
          yield* tried(sql`INSERT INTO facts (id, target_id, body, status, created_by, agent_role, created_at)
              VALUES ('f-5', 't', 'A fact.', 'approved', 'operator', 'worker', 1)`),
          yield* tried(sql`INSERT INTO facts (id, target_id, body, status, created_by, agent_role, created_at)
              VALUES ('f-6', 't', 'A fact.', 'pending', 'agent', 'importer', 1)`),
          // Declined without a reason, and a reason on a fact that is not declined.
          yield* tried(sql`INSERT INTO facts (id, target_id, body, status, created_by, agent_role, created_at)
              VALUES ('f-7', 't', 'A fact.', 'declined', 'agent', 'worker', 1)`),
          yield* tried(sql`INSERT INTO facts (id, target_id, body, status, created_by, decline_reason, created_at)
              VALUES ('f-8', 't', 'A fact.', 'approved', 'operator', 'why', 1)`),
          // History: for a fact that exists, once per revision, never revision 0.
          yield* tried(sql`INSERT INTO fact_history (fact_id, revision, body, at)
              VALUES ('f-1', 1, 'A fact.', 1)`),
          yield* tried(sql`INSERT INTO fact_history (fact_id, revision, body, at)
              VALUES ('f-1', 1, 'Again.', 2)`),
          yield* tried(sql`INSERT INTO fact_history (fact_id, revision, body, at)
              VALUES ('f-none', 2, 'A fact.', 1)`),
          yield* tried(sql`INSERT INTO fact_history (fact_id, revision, body, at)
              VALUES ('f-1', 0, 'A fact.', 1)`),
          // A retirement is a row with no text.
          yield* tried(sql`INSERT INTO fact_history (fact_id, revision, body, at)
              VALUES ('f-1', 2, NULL, 3)`),
        ];
      }),
    );
    expect(writes).toEqual([
      "Success",
      "Failure",
      "Failure",
      "Failure",
      "Failure",
      "Failure",
      "Failure",
      "Failure",
      "Success",
      "Failure",
      "Failure",
      "Failure",
      "Success",
    ]);
  });
});

describe("0034: the facts a goal-agent session was last told (findings loop F2, fix 1)", () => {
  test("upgrading a 0033 database keeps a goal-agent session as it was, told no facts, and the store reads it so", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 34,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const rowsBefore = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, status, created_at)
            VALUES ('g-1', 't', 'A goal', 'running', 1)`;
        yield* sql`INSERT INTO goal_sessions (id, goal_id, target_id,
              harness_session_id, harness_instance_id, model, opened_at,
              last_active_at, system_prompt)
            VALUES ('g-1', 'g-1', 't', 'ses-1', 'claude-code', 'm', 2, 3,
                    'PERSONA AND RULES, NO FACTS')`;
        return yield* sql<Record<string, unknown>>`SELECT * FROM goal_sessions`;
      }),
    );
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        return {
          rows: yield* sql<
            Record<string, unknown>
          >`SELECT * FROM goal_sessions`,
          integrity: yield* sql.unsafe<{
            integrity_check: string;
          }>("PRAGMA integrity_check"),
        };
      }),
    );
    expect(after.rows).toEqual(
      rowsBefore.map((row) => ({
        ...row,
        facts_revision: null,
        permissions_told: null,
      })),
    );
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    const read = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const row = yield* store.goalSessionById("g-1");
        return {
          factsRevision: row?.factsRevision,
          systemPrompt: row?.systemPrompt,
        };
      }).pipe(Effect.scoped, Effect.provide(ObservationStore.layer(path))),
    );
    expect(read).toEqual({
      factsRevision: null,
      systemPrompt: "PERSONA AND RULES, NO FACTS",
    });
  });
});

describe("0036: intent kinds, results and the read gate (findings loop F5)", () => {
  test("upgrading a 0035 database makes every intent an exploration one, keeps its triage rows as observation claims, and leaves the hidden-dismissal view working", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 36,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        expect(yield* tablesOf(sql)).not.toContain("attempt_reads");
        yield* sql`INSERT INTO goals (id, target_id, title, status, created_at)
            VALUES ('g-1', 't', 'A goal', 'running', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at, status)
            VALUES ('i-1', 'g-1', 't', 'Does it hold?', 2, 'open')`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
              provider_id, model_id, status, started_at)
            VALUES ('a-1', 'i-1', 't', 'w', 'p', 'm', 'succeeded', 3)`;
        // Two positives of the attempt: one the triager found valid, one dismissed
        // after it was recorded — which the view must go on hiding.
        for (const [id, sequence] of [
          ["o-valid", 1],
          ["o-dismissed", 2],
        ] as const)
          yield* sql`INSERT INTO observations (id, sequence, record_format, target_id,
                intent_id, attempt_id, harness_session_id, worker_id, tested_claim,
                outcome, interpretation, limitations, untested_dimensions, recorded_at,
                setup, cases)
              VALUES (${id}, ${sequence}, 'case_based', 't', 'i-1', 'a-1', 's', 'w',
                'A claim', 'positive', 'i', '[]', '[]', 4, 'setup', '[]')`;
        for (const [id, observation, status] of [
          ["tri-1", "o-valid", "valid"],
          ["tri-2", "o-dismissed", "dismissed"],
        ] as const)
          yield* sql`INSERT INTO observation_triage (id, target_id, intent_id, attempt_id,
                operation_key, operation_id, caller_scope, harness_session_id, worker_id,
                request_hash, claim_key, tested_claim, result_line, input, requests,
                observation_id, status, created_at, updated_at)
              VALUES (${id}, 't', 'i-1', 'a-1', ${`k-${id}`}, ${`op-${id}`}, 't/a-1', 's',
                'w', 'h', 'c', 'A claim', 'r', '{}', '[]', ${observation}, ${status}, 5, 5)`;
        yield* sql`INSERT INTO triage_runs (id, triage_id, target_id, number, trigger,
              harness_instance_id, started_at)
            VALUES ('run-1', 'tri-1', 't', 1, 'call', 'pi-main', 6)`;
      }),
    );
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        // A result's claim may rest on an observation that already has its own triage
        // row: the one-row-per-observation index holds observation claims only.
        yield* sql`INSERT INTO observation_triage (id, target_id, intent_id, attempt_id,
              operation_key, operation_id, caller_scope, harness_session_id, worker_id,
              request_hash, claim_key, tested_claim, result_line, input, requests,
              observation_id, status, subject, created_at, updated_at)
            VALUES ('tri-result', 't', 'i-1', 'a-1', 'k-result', 'op-result', 't/a-1', 's',
              'w', 'h', 'c2', 'Fact check confirmed', 'r', '{}', '[]', 'o-valid',
              'dismissed', 'result', 7, 7)`;
        const second = yield* Effect.result(
          sql`INSERT INTO observation_triage (id, target_id, intent_id, attempt_id,
                operation_key, operation_id, caller_scope, harness_session_id, worker_id,
                request_hash, claim_key, tested_claim, result_line, input, requests,
                observation_id, status, created_at, updated_at)
              VALUES ('tri-twice', 't', 'i-1', 'a-1', 'k-twice', 'op-twice', 't/a-1', 's',
                'w', 'h', 'c3', 'A claim', 'r', '{}', '[]', 'o-valid', 'valid', 8, 8)`,
        );
        const badKind = yield* Effect.result(
          sql`INSERT INTO intents (id, goal_id, target_id, question, created_at, status, kind)
              VALUES ('i-bad', 'g-1', 't', 'q', 9, 'open', 'hunch')`,
        );
        return {
          intents: yield* sql<{
            id: string;
            kind: string;
            statement: string | null;
          }>`SELECT id, kind, statement FROM intents ORDER BY id`,
          triage: yield* sql<{
            id: string;
            subject: string;
          }>`SELECT id, subject FROM observation_triage ORDER BY id`,
          counted: yield* sql<{
            id: string;
          }>`SELECT id FROM counted_observations ORDER BY id`,
          run: yield* sql<{
            driver: string | null;
          }>`SELECT driver FROM triage_runs WHERE id = 'run-1'`,
          attempt: yield* sql<{
            end_result: string | null;
            end_marker_results: string | null;
          }>`SELECT end_result, end_marker_results FROM attempts WHERE id = 'a-1'`,
          empty: yield* sql<{ rows: number }>`
            SELECT (SELECT COUNT(*) FROM finding_intent_markers)
                 + (SELECT COUNT(*) FROM finding_intent_links)
                 + (SELECT COUNT(*) FROM attempt_reads) AS rows`,
          second: second._tag,
          badKind: badKind._tag,
          integrity: yield* sql.unsafe<{
            integrity_check: string;
          }>("PRAGMA integrity_check"),
        };
      }),
    );
    expect(after.intents).toEqual([
      { id: "i-1", kind: "exploration", statement: null },
    ]);
    // Every claim that was there is an observation's; the one written since is a result's.
    expect(after.triage).toEqual([
      { id: "tri-1", subject: "observation" },
      { id: "tri-2", subject: "observation" },
      { id: "tri-result", subject: "result" },
    ]);
    // The dismissed observation stays hidden. The valid one stays counted although a
    // dismissed *result* rests on it: a result's dismissal hides no observation.
    expect(after.counted).toEqual([{ id: "o-valid" }]);
    // A second observation claim on one observation is still refused.
    expect(after.second).toBe("Failure");
    expect(after.badKind).toBe("Failure");
    // A run from before the column recorded no driver; an attempt, no result.
    expect(after.run).toEqual([{ driver: null }]);
    expect(after.attempt).toEqual([
      { end_result: null, end_marker_results: null },
    ]);
    expect(after.empty).toEqual([{ rows: 0 }]);
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
  });
});

describe("0037: a session's compactions (findings loop PC)", () => {
  test("upgrading a 0036 database keeps every attempt's wind-down reason across the column swap, stamps no old attempt, and adds the table empty", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 37,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const rowsBefore = await withSql(path, (sql) =>
      Effect.gen(function* () {
        expect(yield* tablesOf(sql)).not.toContain("session_compactions");
        yield* sql`INSERT INTO goals (id, target_id, title, status, created_at)
            VALUES ('g-1', 't', 'A goal', 'running', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at, status)
            VALUES ('i-1', 'g-1', 't', 'Does it hold?', 2, 'open')`;
        for (const [id, why] of [
          ["a-paused", "paused"],
          ["a-ended", "ended"],
          ["a-completed", "completed"],
          ["a-none", null],
        ] as const) {
          yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
                provider_id, model_id, status, started_at, wind_down_at, wind_down_why)
              VALUES (${id}, 'i-1', 't', 'w', 'p', 'm', 'interrupted', 3,
                      ${why === null ? null : 4}, ${why})`;
        }
        // The old CHECK knows three reasons.
        const early = yield* Effect.result(
          sql`UPDATE attempts SET wind_down_why = 'compactions' WHERE id = 'a-none'`,
        );
        expect(early._tag).toBe("Failure");
        return yield* sql<
          Record<string, unknown>
        >`SELECT * FROM attempts ORDER BY id`;
      }),
    );
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const attempts = yield* sql<
          Record<string, unknown>
        >`SELECT * FROM attempts ORDER BY id`;
        const columns = yield* sql.unsafe<{ name: string }>(
          "PRAGMA table_info(attempts)",
        );
        // The wider CHECK takes the new reason, and still refuses a word it does not know.
        const widened = yield* Effect.result(
          sql`UPDATE attempts SET wind_down_at = 9, wind_down_why = 'compactions'
              WHERE id = 'a-none'`,
        );
        const unknown = yield* Effect.result(
          sql`UPDATE attempts SET wind_down_why = 'bored' WHERE id = 'a-none'`,
        );
        const badResend = yield* Effect.result(
          sql`UPDATE attempts SET compaction_resend = 2 WHERE id = 'a-none'`,
        );
        const badNumber = yield* Effect.result(
          sql`UPDATE attempts SET compaction_handoff_after = 0 WHERE id = 'a-none'`,
        );
        const stamped = yield* Effect.result(
          sql`UPDATE attempts SET compaction_resend = 0, compaction_handoff_after = 1
              WHERE id = 'a-none'`,
        );
        yield* sql`INSERT INTO session_compactions
              (session_id, compaction_id, at, "trigger", attempt_id)
            VALUES ('ses-1', 'cmp-1', 10, 'auto', 'a-none')`;
        const twice = yield* Effect.result(
          sql`INSERT INTO session_compactions
                (session_id, compaction_id, at, "trigger", attempt_id)
              VALUES ('ses-1', 'cmp-1', 11, 'manual', NULL)`,
        );
        // The same compaction id under another session is another compaction.
        const elsewhere = yield* Effect.result(
          sql`INSERT INTO session_compactions
                (session_id, compaction_id, at, "trigger")
              VALUES ('ses-2', 'cmp-1', 12, 'threshold')`,
        );
        const badOwed = yield* Effect.result(
          sql`UPDATE session_compactions SET owed = 2`,
        );
        const orphan = yield* Effect.result(
          sql`INSERT INTO session_compactions
                (session_id, compaction_id, at, "trigger", attempt_id)
              VALUES ('ses-3', 'cmp-1', 13, 'auto', 'a-missing')`,
        );
        return {
          attempts,
          columns: columns.map((column) => column.name),
          widened: widened._tag,
          unknown: unknown._tag,
          badResend: badResend._tag,
          badNumber: badNumber._tag,
          stamped: stamped._tag,
          twice: twice._tag,
          elsewhere: elsewhere._tag,
          badOwed: badOwed._tag,
          orphan: orphan._tag,
          compactions: yield* sql<{
            session_id: string;
            owed: number;
            attempt_id: string | null;
          }>`SELECT session_id, owed, attempt_id FROM session_compactions
              ORDER BY session_id`,
          orphans: yield* sql.unsafe<Record<string, unknown>>(
            "PRAGMA foreign_key_check",
          ),
          integrity: yield* sql.unsafe<{
            integrity_check: string;
          }>("PRAGMA integrity_check"),
        };
      }),
    );
    // Every attempt is as it was — its wind-down reason copied across the swap — with no
    // stamp invented for it.
    expect(after.attempts).toEqual(
      rowsBefore.map((row) => ({
        ...row,
        compaction_resend: null,
        compaction_handoff_after: null,
        // 0042's stamps, which the whole chain adds after this migration.
        constraints_revision: null,
        end_constraint_id: null,
        // 0048's, the same (0049 drops its other column).
        end_outdated_fact_id: null,
        // 0055's: nor was it ever parked on a report.
        parked_at: null,
        // 0072's: nor was its run looked at.
        safety_stops: "[]",
        checked: null,
      })),
    );
    expect(after.attempts.map((row) => row["wind_down_why"])).toEqual([
      "completed",
      "ended",
      null,
      "paused",
    ]);
    // The swap left one column of that name and none of its stand-in.
    expect(
      after.columns.filter((name) => name.startsWith("wind_down_why")),
    ).toEqual(["wind_down_why"]);
    expect(after.widened).toBe("Success");
    expect(after.unknown).toBe("Failure");
    expect(after.badResend).toBe("Failure");
    expect(after.badNumber).toBe("Failure");
    expect(after.stamped).toBe("Success");
    expect(after.twice).toBe("Failure");
    expect(after.elsewhere).toBe("Success");
    expect(after.badOwed).toBe("Failure");
    expect(after.orphan).toBe("Failure");
    expect(after.compactions).toEqual([
      { session_id: "ses-1", owed: 0, attempt_id: "a-none" },
      { session_id: "ses-2", owed: 0, attempt_id: null },
    ]);
    expect(after.orphans).toEqual([]);
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    // And the store reads an old attempt's wind-down as before, with no compactions.
    const read = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        return {
          why: (yield* store.loadAttempt("a-paused", "t"))?.wind_down_why,
          stamp: (yield* store.loadAttempt("a-paused", "t"))?.compaction_resend,
          compactions: (yield* store.compactionsOfAttempts(["a-paused"])).size,
        };
      }).pipe(Effect.scoped, Effect.provide(ObservationStore.layer(path))),
    );
    expect(read).toEqual({ why: "paused", stamp: null, compactions: 0 });
  });
});

describe("0038: the surface tree (surface tree ST1)", () => {
  test("the backfill's own id inference, rule by rule: a number, a UUID and sixteen or more hex characters are ids in either case, and nothing shorter or mixed is — pinned here because the migration keeps a frozen copy", async () => {
    // What each segment is, written out: this is the migration's copy of the rule, and it
    // stays what it was when the contract's `isIdSegment` later changes.
    const SEGMENTS: readonly (readonly [string, boolean])[] = [
      ["17", true],
      ["0", true],
      ["0b8f2d3c-1e2a-4b5c-9d8e-7f6a5b4c3d2e", true],
      ["0B8F2D3C-1E2A-4B5C-9D8E-7F6A5B4C3D2E", true],
      ["0123456789abcdef", true],
      ["0123456789ABCDEF0123", true],
      ["deadbeefdeadbeefdeadbeefdeadbeef", true],
      // Fifteen hex characters, sixteen with one that is not hex, and words.
      ["0123456789abcde", false],
      ["0123456789abcdeg", false],
      ["0b8f2d3c-1e2a-4b5c-9d8e", false],
      ["17a", false],
      ["v2", false],
      ["latest", false],
    ];
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 38,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        for (const [index, [segment]] of SEGMENTS.entries()) {
          // Each under its own parent, so every id-like one makes its own template.
          const assetPath = `/pin-${String(index)}/${segment}`;
          yield* sql`INSERT INTO assets (id, target_id, kind, identity, host, port,
                scheme, method, path, first_seen_at)
              VALUES (${`as-${String(index)}`}, 't', 'endpoint',
                ${`GET http://shop.test:80${assetPath}`}, 'shop.test', 80, 'http:',
                'GET', ${assetPath}, ${index})`;
        }
      }),
    );
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const placed = await withSql(
      path,
      (sql) =>
        sql<{ asset_id: string; key: string; inferred: number }>`
        SELECT p.asset_id AS asset_id, segment.key AS key,
               segment.inferred_template AS inferred
          FROM surface_node_assets p
          JOIN surface_nodes method ON method.id = p.node_id
          JOIN surface_nodes segment ON segment.id = method.parent_id`,
    );
    const byAsset = new Map(placed.map((row) => [row.asset_id, row]));
    expect(
      SEGMENTS.map(([segment], index) => {
        const row = byAsset.get(`as-${String(index)}`);
        return [segment, row?.key, row?.inferred];
      }),
    ).toEqual(
      SEGMENTS.map(([segment, isId]) =>
        isId ? [segment, "/{id}", 1] : [segment, `/${segment}`, 0],
      ),
    );
  });

  test("upgrading a 0037 database gives every asset its node — path segments as namespaces, id-like ones under one inferred template, per target — and every asset link its node row; the store reads the result as the tree it would have written", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 38,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        expect(yield* tablesOf(sql)).not.toContain("surface_nodes");
        yield* sql`INSERT INTO goals (id, target_id, title, status, created_at)
            VALUES ('g-1', 't', 'A goal', 'running', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at, status)
            VALUES ('i-1', 'g-1', 't', 'Does it hold?', 2, 'open')`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
              provider_id, model_id, status, started_at)
            VALUES ('a-1', 'i-1', 't', 'w', 'p', 'm', 'succeeded', 3)`;
        yield* sql`INSERT INTO observations (id, sequence, record_format, target_id,
              intent_id, attempt_id, harness_session_id, worker_id, tested_claim,
              outcome, interpretation, limitations, untested_dimensions, recorded_at,
              setup, cases)
            VALUES ('o-1', 1, 'case_based', 't', 'i-1', 'a-1', 's', 'w', 'claim',
              'negative', 'i', '[]', '[]', 35, 'setup', '[]')`;
        const asset = (
          id: string,
          target: string,
          method: string | null,
          host: string,
          port: number,
          assetPath: string | null,
          at: number,
        ) =>
          sql`INSERT INTO assets (id, target_id, kind, identity, host, port, scheme,
                method, path, first_seen_at)
              VALUES (${id}, ${target}, ${method === null ? "host" : "endpoint"},
                ${`${method ?? ""} ${host}:${String(port)}${assetPath ?? ""}`}, ${host},
                ${port}, ${method === null ? null : "http:"}, ${method}, ${assetPath},
                ${at})`;
        yield* asset("as-host", "t", null, "shop.test", 80, null, 10);
        yield* asset(
          "as-17",
          "t",
          "GET",
          "shop.test",
          80,
          "/api/orders/17",
          11,
        );
        yield* asset(
          "as-uuid",
          "t",
          "GET",
          "shop.test",
          80,
          "/api/orders/0b8f2d3c-1e2a-4b5c-9d8e-7f6a5b4c3d2e",
          12,
        );
        yield* asset(
          "as-del",
          "t",
          "DELETE",
          "shop.test",
          80,
          "/api/orders/17",
          13,
        );
        yield* asset("as-root", "t", "GET", "shop.test", 80, "/", 14);
        yield* asset("as-gql", "t", "POST", "shop.test", 80, "/graphql", 15);
        yield* asset("as-v6", "t", "GET", "::1", 8080, "/v1/health/", 16);
        // Another target in the same file is another tree.
        yield* asset(
          "as-other",
          "t2",
          "GET",
          "shop.test",
          80,
          "/api/orders/9",
          17,
        );
        const link = (
          asset: string,
          relation: string,
          position: number | null,
        ) =>
          sql`INSERT INTO observation_assets (observation_id, asset_id, relation,
                created_at, position)
              VALUES ('o-1', ${asset}, ${relation}, 40, ${position})`;
        yield* link("as-gql", "tested", 0);
        yield* link("as-17", "tested", 1);
        yield* link("as-17", "used", 2);
        // A link from before 0020 has no position.
        yield* link("as-host", "used", null);
      }),
    );
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const insert = (
          id: string,
          parent: string | null,
          level: string,
          key: string,
          protocol: string | null,
        ) =>
          Effect.map(
            Effect.result(
              sql`INSERT INTO surface_nodes (id, target_id, parent_id, level, key,
                    protocol, created_at)
                  VALUES (${id}, 't', ${parent}, ${level}, ${key}, ${protocol}, 50)`,
            ),
            (result) => result._tag,
          );
        const host =
          (yield* sql<{ id: string }>`SELECT id FROM surface_nodes
            WHERE target_id = 't' AND key = 'shop.test:80'`)[0]?.id ?? "";
        return {
          nodes: yield* sql<{ target_id: string; n: number }>`
            SELECT target_id, COUNT(*) AS n FROM surface_nodes GROUP BY target_id
             ORDER BY target_id`,
          ids: (yield* sql<{ id: string }>`SELECT id FROM surface_nodes
              ORDER BY id LIMIT 2`).map((row) => row.id),
          placed: yield* sql<{ asset_id: string; key: string; level: string }>`
            SELECT p.asset_id, n.key, n.level FROM surface_node_assets p
              JOIN surface_nodes n ON n.id = p.node_id ORDER BY p.asset_id`,
          rows: yield* sql<{
            asset_id: string;
            relation: string;
            position: number;
            key: string;
          }>`SELECT o.asset_id, o.relation, o.position, n.key FROM observation_nodes o
               JOIN surface_nodes n ON n.id = o.node_id
              ORDER BY o.position, o.asset_id`,
          // One host per target and key, though its parent is NULL.
          secondHost: yield* insert("n-h", null, "host", "shop.test:80", null),
          otherHost: yield* insert("n-h2", null, "host", "other.test:80", null),
          hostWithParent: yield* insert("n-x", host, "host", "x", null),
          orphanNamespace: yield* insert(
            "n-y",
            null,
            "namespace",
            "/y",
            "rest",
          ),
          hostProtocol: yield* insert("n-z", null, "host", "z.test:80", "rest"),
          noProtocol: yield* insert("n-w", host, "namespace", "/w", null),
          sibling: yield* insert("n-api", host, "namespace", "/api", "rest"),
          ghostParent: yield* insert(
            "n-g",
            "nod_none",
            "namespace",
            "/g",
            "rest",
          ),
          orphans: yield* sql.unsafe<Record<string, unknown>>(
            "PRAGMA foreign_key_check",
          ),
          integrity: yield* sql.unsafe<Record<string, unknown>>(
            "PRAGMA integrity_check",
          ),
        };
      }),
    );
    expect(after.nodes).toEqual([
      // host; /, GET; /api, /orders, /{id}, GET, DELETE; /graphql, POST;
      // [::1]:8080, /v1, /health, /, GET.
      { target_id: "t", n: 15 },
      { target_id: "t2", n: 5 },
    ]);
    expect(after.ids).toEqual(["nod_0038_000001", "nod_0038_000002"]);
    expect(after.placed).toEqual([
      { asset_id: "as-17", key: "GET", level: "operation" },
      { asset_id: "as-del", key: "DELETE", level: "operation" },
      { asset_id: "as-gql", key: "POST", level: "operation" },
      { asset_id: "as-host", key: "shop.test:80", level: "host" },
      { asset_id: "as-other", key: "GET", level: "operation" },
      { asset_id: "as-root", key: "GET", level: "operation" },
      { asset_id: "as-uuid", key: "GET", level: "operation" },
      { asset_id: "as-v6", key: "GET", level: "operation" },
    ]);
    expect(after.rows).toEqual([
      { asset_id: "as-gql", relation: "tested", position: 0, key: "POST" },
      {
        asset_id: "as-host",
        relation: "used",
        position: 0,
        key: "shop.test:80",
      },
      { asset_id: "as-17", relation: "tested", position: 1, key: "GET" },
      { asset_id: "as-17", relation: "used", position: 2, key: "GET" },
    ]);
    expect(after.secondHost).toBe("Failure");
    expect(after.otherHost).toBe("Success");
    expect(after.hostWithParent).toBe("Failure");
    expect(after.orphanNamespace).toBe("Failure");
    expect(after.hostProtocol).toBe("Failure");
    expect(after.noProtocol).toBe("Failure");
    expect(after.sibling).toBe("Failure");
    expect(after.ghostParent).toBe("Failure");
    expect(after.orphans).toEqual([]);
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);

    // The store reads the backfilled tree as the one it writes, and adds to it in place.
    const read = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM surface_nodes WHERE id = 'n-h2'`;
        const tree = yield* store.surfaceTree("t");
        return tree.map(
          (node) =>
            `${node.path} [${node.level}] ${String(node.assets)}/${String(node.observations)}`,
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          ObservationStore.layerWithClient.pipe(
            Layer.provideMerge(sqliteLayer(path)),
          ),
        ),
      ),
    );
    expect(read).toEqual([
      "[::1]:8080 [host] 0/0",
      "[::1]:8080/v1 [namespace] 0/0",
      "[::1]:8080/v1/health [namespace] 0/0",
      "[::1]:8080/v1/health/ [namespace] 0/0",
      "GET [::1]:8080/v1/health/ [operation] 1/0",
      "shop.test:80 [host] 1/1",
      "shop.test:80/ [namespace] 0/0",
      "GET shop.test:80/ [operation] 1/0",
      "shop.test:80/api [namespace] 0/0",
      "shop.test:80/api/orders [namespace] 0/0",
      "shop.test:80/api/orders/{id} [namespace] 0/0",
      "DELETE shop.test:80/api/orders/{id} [operation] 1/0",
      "GET shop.test:80/api/orders/{id} [operation] 2/1",
      "shop.test:80/graphql [namespace] 0/0",
      "POST shop.test:80/graphql [operation] 1/1",
    ]);
  });
});

describe("0039: the nodes an intent names, and how an attempt gets its observations (surface tree ST2)", () => {
  test("upgrading a 0038 database gives every intent the nodes its anchors tested, then the ones its own observations tested, and failing both the target's hosts; an intent of a target with no tree has none; no old attempt is stamped", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 39,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        expect(yield* tablesOf(sql)).not.toContain("intent_nodes");
        yield* sql`INSERT INTO goals (id, target_id, title, status, created_at)
            VALUES ('g-1', 't', 'A goal', 'running', 1)`;
        for (const [id, target] of [
          ["i-own", "t"],
          ["i-anchored", "t"],
          ["i-bare", "t"],
          ["i-far", "t2"],
        ] as const)
          yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at, status)
              VALUES (${id}, 'g-1', ${target}, 'Does it hold?', 2, 'open')`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
              provider_id, model_id, status, started_at)
            VALUES ('a-1', 'i-own', 't', 'w', 'p', 'm', 'succeeded', 3)`;
        for (const [id, sequence] of [
          ["o-1", 1],
          ["o-2", 2],
        ] as const)
          yield* sql`INSERT INTO observations (id, sequence, record_format, target_id,
                intent_id, attempt_id, harness_session_id, worker_id, tested_claim,
                outcome, interpretation, limitations, untested_dimensions, recorded_at,
                setup, cases)
              VALUES (${id}, ${sequence}, 'case_based', 't', 'i-own', 'a-1', 's', 'w',
                'claim', 'negative', 'i', '[]', '[]', 35, 'setup', '[]')`;
        const node = (
          id: string,
          parent: string | null,
          key: string,
          at: number,
        ) =>
          sql`INSERT INTO surface_nodes (id, target_id, parent_id, level, key, protocol,
                created_at)
              VALUES (${id}, 't', ${parent}, ${parent === null ? "host" : "namespace"},
                ${key}, ${parent === null ? null : "http"}, ${at})`;
        yield* node("n-host", null, "shop.test:80", 10);
        yield* node("n-host-2", null, "api.shop.test:80", 11);
        yield* node("n-cart", "n-host", "/cart", 12);
        yield* node("n-coupon", "n-cart", "/coupon", 13);
        yield* node("n-login", "n-host", "/login", 14);
        for (const [id, assetPath] of [
          ["as-cart", "/cart"],
          ["as-coupon", "/cart/coupon"],
          ["as-login", "/login"],
        ] as const)
          yield* sql`INSERT INTO assets (id, target_id, kind, identity, host, port,
                scheme, method, path, first_seen_at)
              VALUES (${id}, 't', 'endpoint', ${`POST http://shop.test:80${assetPath}`},
                'shop.test', 80, 'http:', 'POST', ${assetPath}, 20)`;
        for (const [observation, nodeId, relation, position, asset] of [
          ["o-1", "n-coupon", "tested", 0, "as-coupon"],
          ["o-1", "n-login", "used", 1, "as-login"],
          ["o-2", "n-cart", "tested", 0, "as-cart"],
        ] as const)
          yield* sql`INSERT INTO observation_nodes (observation_id, node_id, relation,
                position, asset_id)
              VALUES (${observation}, ${nodeId}, ${relation}, ${position}, ${asset})`;
        // Anchored to the later observation first: an anchor's order is the intent's.
        for (const [observation, position] of [
          ["o-2", 0],
          ["o-1", 1],
        ] as const)
          yield* sql`INSERT INTO intent_anchors (intent_id, observation_id, position,
                created_at)
              VALUES ('i-anchored', ${observation}, ${position}, 30)`;
      }),
    );
    // Through 0050: 0051 drops the stamp column this migration added (Follow-ups E).
    const through0050 = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 51,
      ),
    );
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(through0050)))._tag,
    ).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const rows = yield* sql<{
          intent_id: string;
          node_id: string;
          position: number;
        }>`SELECT intent_id, node_id, position FROM intent_nodes
            ORDER BY intent_id, position`;
        const stamped = yield* sql<{
          worker_observations: string | null;
        }>`SELECT worker_observations FROM attempts`;
        const stamp = (value: string) =>
          Effect.map(
            Effect.result(
              sql`UPDATE attempts SET worker_observations = ${value}
                   WHERE id = 'a-1'`,
            ),
            (result) => result._tag,
          );
        const unknownNode = yield* Effect.map(
          Effect.result(
            sql`INSERT INTO intent_nodes (intent_id, node_id, position)
                VALUES ('i-far', 'n-nowhere', 0)`,
          ),
          (result) => result._tag,
        );
        // A node an intent names cannot be deleted from under it.
        const deleted = yield* Effect.map(
          Effect.result(sql`DELETE FROM surface_nodes WHERE id = 'n-host-2'`),
          (result) => result._tag,
        );
        return {
          rows: rows.map(
            (row) => `${row.intent_id} ${String(row.position)} ${row.node_id}`,
          ),
          stamped,
          pulled: yield* stamp("pulled"),
          other: yield* stamp("streamed"),
          unknownNode,
          deleted,
        };
      }),
    );
    expect(after.rows).toEqual([
      // Its anchors, in their order: o-2 tested the cart, o-1 the coupon.
      "i-anchored 0 n-cart",
      "i-anchored 1 n-coupon",
      // No anchor and nothing recorded: the target's hosts, oldest first.
      "i-bare 0 n-host",
      "i-bare 1 n-host-2",
      // What its own observations tested, oldest first; never the login they only used.
      "i-own 0 n-coupon",
      "i-own 1 n-cart",
      // i-far: its target has no tree, so it names nothing.
    ]);
    expect(after.stamped).toEqual([{ worker_observations: null }]);
    expect(after.pulled).toBe("Success");
    expect(after.other).toBe("Failure");
    expect(after.unknownNode).toBe("Failure");
    expect(after.deleted).toBe("Failure");
  });
});

describe("0040: gRPC under the path it is served at (surface tree ST3a)", () => {
  test("upgrading a 0039 database re-hangs every gRPC asset whose path has a prefix under that prefix's namespace, with its own observation rows; an intent moves only when its old node keeps no asset; what empties is deleted; native gRPC and a target without gRPC are left as they were", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 40,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    /** Every surface row of one target, as text: what "left as it was" compares. */
    const dump = (sql: SqlClient.SqlClient, target: string) =>
      Effect.gen(function* () {
        const nodes = yield* sql<Record<string, unknown>>`
          SELECT * FROM surface_nodes WHERE target_id = ${target} ORDER BY id`;
        const placed = yield* sql<Record<string, unknown>>`
          SELECT p.* FROM surface_node_assets p
            JOIN surface_nodes n ON n.id = p.node_id
           WHERE n.target_id = ${target} ORDER BY p.asset_id`;
        const rows = yield* sql<Record<string, unknown>>`
          SELECT o.* FROM observation_nodes o
            JOIN surface_nodes n ON n.id = o.node_id
           WHERE n.target_id = ${target}
           ORDER BY o.observation_id, o.node_id, o.asset_id`;
        const named = yield* sql<Record<string, unknown>>`
          SELECT i.* FROM intent_nodes i
            JOIN surface_nodes n ON n.id = i.node_id
           WHERE n.target_id = ${target} ORDER BY i.intent_id, i.position`;
        return JSON.stringify({ nodes, placed, rows, named });
      });
    const untouched = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, status, created_at)
            VALUES ('g-1', 't', 'A goal', 'running', 1)`;
        for (const [id, target] of [
          ["i-get", "t"],
          ["i-list", "t"],
          ["i-service", "t"],
          ["i-transport", "t"],
          ["i-billing", "t"],
          ["i-both", "t"],
          ["i-plain", "t2"],
        ] as const)
          yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at, status)
              VALUES (${id}, 'g-1', ${target}, 'Does it hold?', 2, 'open')`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
              provider_id, model_id, status, started_at)
            VALUES ('a-1', 'i-get', 't', 'w', 'p', 'm', 'succeeded', 3)`;
        for (const [id, sequence] of [
          ["o-1", 1],
          ["o-2", 2],
        ] as const)
          yield* sql`INSERT INTO observations (id, sequence, record_format, target_id,
                intent_id, attempt_id, harness_session_id, worker_id, tested_claim,
                outcome, interpretation, limitations, untested_dimensions, recorded_at,
                setup, cases)
              VALUES (${id}, ${sequence}, 'case_based', 't', 'i-get', 'a-1', 's', 'w',
                'claim', 'negative', 'i', '[]', '[]', 35, 'setup', '[]')`;
        const node = (
          id: string,
          target: string,
          parent: string | null,
          level: string,
          key: string,
          protocol: string | null,
          inferred = 0,
        ) =>
          sql`INSERT INTO surface_nodes (id, target_id, parent_id, level, key, protocol,
                inferred_template, created_at)
              VALUES (${id}, ${target}, ${parent}, ${level}, ${key}, ${protocol},
                ${inferred}, 10)`;
        // Target t, as the store wrote it before this migration: every gRPC method under
        // the host's own transport, whatever its path.
        yield* node("h", "t", null, "host", "shop.test:80", null);
        yield* node("tr", "t", "h", "transport", "grpc:/", "grpc");
        yield* node("pkg", "t", "tr", "namespace", "acme", "grpc");
        yield* node("orders", "t", "pkg", "namespace", "Orders", "grpc");
        yield* node("get", "t", "orders", "operation", "/Get", "grpc");
        yield* node("list", "t", "orders", "operation", "/List", "grpc");
        yield* node("billing", "t", "pkg", "namespace", "Billing", "grpc");
        yield* node("pay", "t", "billing", "operation", "/Pay", "grpc");
        // REST nodes that are there already: /api with an endpoint, /tenants with its
        // inferred template, and a template the operator made for a literal segment.
        yield* node("api", "t", "h", "namespace", "/api", "rest");
        yield* node("api-get", "t", "api", "operation", "GET", "rest");
        yield* node("tenants", "t", "h", "namespace", "/tenants", "rest");
        yield* node("tenant", "t", "tenants", "namespace", "/{id}", "rest", 1);
        yield* node("tenant-get", "t", "tenant", "operation", "GET", "rest");
        yield* node("zone", "t", "h", "namespace", "/{zone}", "rest");
        yield* node("zone-get", "t", "zone", "operation", "GET", "rest");
        yield* sql`INSERT INTO surface_segment_rules (parent_id, segment, node_id, created_at)
            VALUES ('h', 'legacy', 'zone', 11)`;
        // Target t2: a plain endpoint, no gRPC.
        yield* node("h2", "t2", null, "host", "other.test:80", null);
        yield* node("h2-x", "t2", "h2", "namespace", "/x", "rest");
        yield* node("h2-get", "t2", "h2-x", "operation", "GET", "rest");
        const asset = (
          id: string,
          target: string,
          host: string,
          method: string,
          assetPath: string,
          nodeId: string,
          at: number,
        ) =>
          Effect.andThen(
            sql`INSERT INTO assets (id, target_id, kind, identity, host, port,
                  scheme, method, path, first_seen_at)
                VALUES (${id}, ${target}, 'endpoint',
                  ${`${method} http://${host}:80${assetPath}`}, ${host}, 80, 'http:',
                  ${method}, ${assetPath}, ${at})`,
            sql`INSERT INTO surface_node_assets (asset_id, node_id)
                VALUES (${id}, ${nodeId})`,
          );
        const S = "shop.test";
        yield* asset(
          "as-native",
          "t",
          S,
          "POST",
          "/acme.Orders/Get",
          "get",
          20,
        );
        yield* asset(
          "as-api",
          "t",
          S,
          "POST",
          "/api/grpc/acme.Orders/Get",
          "get",
          21,
        );
        yield* asset(
          "as-admin",
          "t",
          S,
          "POST",
          "/admin/grpc/acme.Orders/Get",
          "get",
          22,
        );
        yield* asset(
          "as-list",
          "t",
          S,
          "POST",
          "/api/grpc/acme.Orders/List",
          "list",
          23,
        );
        yield* asset(
          "as-pay-17",
          "t",
          S,
          "POST",
          "/tenants/17/rpc/acme.Billing/Pay",
          "pay",
          24,
        );
        yield* asset(
          "as-pay-old",
          "t",
          S,
          "POST",
          "/legacy/acme.Billing/Pay",
          "pay",
          25,
        );
        yield* asset("as-api-get", "t", S, "GET", "/api", "api-get", 26);
        yield* asset(
          "as-tenant",
          "t",
          S,
          "GET",
          "/tenants/5",
          "tenant-get",
          27,
        );
        yield* asset("as-zone", "t", S, "GET", "/eu", "zone-get", 28);
        yield* asset("as-x", "t2", "other.test", "GET", "/x", "h2-get", 29);
        for (const [observation, nodeId, relation, position, assetId] of [
          // One observation tested the native method and the gateway's: one node then.
          ["o-1", "get", "tested", 0, "as-native"],
          ["o-1", "get", "tested", 1, "as-api"],
          ["o-1", "api-get", "used", 2, "as-api-get"],
          ["o-2", "list", "tested", 0, "as-list"],
          ["o-2", "pay", "tested", 1, "as-pay-17"],
          ["o-2", "get", "used", 2, "as-admin"],
        ] as const)
          yield* sql`INSERT INTO observation_nodes (observation_id, node_id, relation,
                position, asset_id)
              VALUES (${observation}, ${nodeId}, ${relation}, ${position}, ${assetId})`;
        for (const [intent, nodeId, position] of [
          ["i-get", "get", 0],
          ["i-list", "list", 0],
          ["i-service", "orders", 0],
          ["i-transport", "tr", 0],
          ["i-billing", "h", 0],
          ["i-billing", "billing", 1],
          // Names the old method and, already, the /api it will hang under.
          ["i-both", "api", 0],
          ["i-both", "list", 1],
          ["i-plain", "h2-get", 0],
        ] as const)
          yield* sql`INSERT INTO intent_nodes (intent_id, node_id, position)
              VALUES (${intent}, ${nodeId}, ${position})`;
        return yield* dump(sql, "t2");
      }),
    );
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const after = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const sql = yield* SqlClient.SqlClient;
        const tree = yield* store.surfaceTree("t");
        const byId = new Map(tree.map((each) => [each.nodeId, each.path]));
        const intents: Record<string, readonly string[]> = {};
        for (const intent of [
          "i-get",
          "i-list",
          "i-service",
          "i-transport",
          "i-billing",
          "i-both",
        ])
          intents[intent] = yield* store.intentNodePaths(intent);
        return {
          tree: tree.map(
            (each) =>
              `${each.path} [${each.level}] ${String(each.assets)}/${String(each.observations)}`,
          ),
          rows: (yield* sql<{
            observation_id: string;
            node_id: string;
            relation: string;
            asset_id: string;
            position: number;
          }>`SELECT observation_id, node_id, relation, asset_id, position
               FROM observation_nodes ORDER BY observation_id, position`).map(
            (row) =>
              `${row.observation_id} ${row.relation} ${row.asset_id} ${byId.get(row.node_id) ?? "?"}`,
          ),
          intents,
          made: (yield* sql<{ id: string }>`SELECT id FROM surface_nodes
              WHERE id LIKE 'nod_0040_%' ORDER BY id`).map((row) => row.id),
          gone: (yield* sql<{ id: string }>`SELECT id FROM surface_nodes
              WHERE id IN ('tr', 'pkg', 'orders', 'get', 'list', 'billing', 'pay')
              ORDER BY id`).map((row) => row.id),
          other: yield* dump(sql, "t2"),
          orphans: yield* sql.unsafe<Record<string, unknown>>(
            "PRAGMA foreign_key_check",
          ),
        };
      }).pipe(
        Effect.scoped,
        Effect.provide(
          ObservationStore.layerWithClient.pipe(
            Layer.provideMerge(sqliteLayer(path)),
          ),
        ),
      ),
    );
    expect(after.tree).toEqual([
      "shop.test:80 [host] 0/0",
      // Native: where it was, with its own asset and its own row of o-1.
      "shop.test:80 grpc:/ [transport] 0/0",
      "shop.test:80 grpc:/acme [namespace] 0/0",
      "shop.test:80 grpc:/acme.Orders [namespace] 0/0",
      "shop.test:80 grpc:/acme.Orders/Get [operation] 1/1",
      "shop.test:80/admin [namespace] 0/0",
      "shop.test:80/admin/grpc [namespace] 0/0",
      "shop.test:80/admin/grpc grpc:/ [transport] 0/0",
      "shop.test:80/admin/grpc grpc:/acme [namespace] 0/0",
      "shop.test:80/admin/grpc grpc:/acme.Orders [namespace] 0/0",
      "shop.test:80/admin/grpc grpc:/acme.Orders/Get [operation] 1/1",
      // /api was there: the gateway hangs under the same node as GET /api.
      "shop.test:80/api [namespace] 0/0",
      "GET shop.test:80/api [operation] 1/1",
      "shop.test:80/api/grpc [namespace] 0/0",
      "shop.test:80/api/grpc grpc:/ [transport] 0/0",
      "shop.test:80/api/grpc grpc:/acme [namespace] 0/0",
      "shop.test:80/api/grpc grpc:/acme.Orders [namespace] 0/0",
      "shop.test:80/api/grpc grpc:/acme.Orders/Get [operation] 1/1",
      "shop.test:80/api/grpc grpc:/acme.Orders/List [operation] 1/1",
      "shop.test:80/tenants [namespace] 0/0",
      // Tenant 17 is an id: the template that was there.
      "shop.test:80/tenants/{id} [namespace] 0/0",
      "GET shop.test:80/tenants/{id} [operation] 1/0",
      "shop.test:80/tenants/{id}/rpc [namespace] 0/0",
      "shop.test:80/tenants/{id}/rpc grpc:/ [transport] 0/0",
      "shop.test:80/tenants/{id}/rpc grpc:/acme [namespace] 0/0",
      "shop.test:80/tenants/{id}/rpc grpc:/acme.Billing [namespace] 0/0",
      "shop.test:80/tenants/{id}/rpc grpc:/acme.Billing/Pay [operation] 1/1",
      // `legacy` is where the operator's rule says: the {zone} template.
      "shop.test:80/{zone} [namespace] 0/0",
      "GET shop.test:80/{zone} [operation] 1/0",
      "shop.test:80/{zone} grpc:/ [transport] 0/0",
      "shop.test:80/{zone} grpc:/acme [namespace] 0/0",
      "shop.test:80/{zone} grpc:/acme.Billing [namespace] 0/0",
      "shop.test:80/{zone} grpc:/acme.Billing/Pay [operation] 1/0",
    ]);
    // Each row went with its own asset, relation and position kept.
    expect(after.rows).toEqual([
      "o-1 tested as-native shop.test:80 grpc:/acme.Orders/Get",
      "o-1 tested as-api shop.test:80/api/grpc grpc:/acme.Orders/Get",
      "o-1 used as-api-get GET shop.test:80/api",
      "o-2 tested as-list shop.test:80/api/grpc grpc:/acme.Orders/List",
      "o-2 tested as-pay-17 shop.test:80/tenants/{id}/rpc grpc:/acme.Billing/Pay",
      "o-2 used as-admin shop.test:80/admin/grpc grpc:/acme.Orders/Get",
    ]);
    expect(after.intents).toEqual({
      // The native method is still on its node: the intent keeps it and gains the two.
      "i-get": [
        "shop.test:80 grpc:/acme.Orders/Get",
        "shop.test:80/api/grpc grpc:/acme.Orders/Get",
        "shop.test:80/admin/grpc grpc:/acme.Orders/Get",
      ],
      // Its only asset went: the intent went with it.
      "i-list": ["shop.test:80/api/grpc grpc:/acme.Orders/List"],
      // A service and the transport, each with the native method still below it.
      "i-service": [
        "shop.test:80 grpc:/acme.Orders",
        "shop.test:80/api/grpc grpc:/acme.Orders",
        "shop.test:80/admin/grpc grpc:/acme.Orders",
      ],
      "i-transport": [
        "shop.test:80 grpc:/",
        "shop.test:80/api/grpc grpc:/",
        "shop.test:80/admin/grpc grpc:/",
        "shop.test:80/tenants/{id}/rpc grpc:/",
        "shop.test:80/{zone} grpc:/",
      ],
      // A service left with nothing: the intent names its two copies, after the host.
      "i-billing": [
        "shop.test:80",
        "shop.test:80/tenants/{id}/rpc grpc:/acme.Billing",
        "shop.test:80/{zone} grpc:/acme.Billing",
      ],
      "i-both": [
        "shop.test:80/api",
        "shop.test:80/api/grpc grpc:/acme.Orders/List",
      ],
    });
    // The emptied nodes are gone; the ones the native method needs are not.
    expect(after.gone).toEqual(["get", "orders", "pkg", "tr"]);
    expect(after.made[0]).toBe("nod_0040_000001");
    expect(after.other).toBe(untouched);
    expect(after.orphans).toEqual([]);
  });

  test("a database with no gRPC asset, or only native gRPC, is left exactly as it was", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 40,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const surface = (sql: SqlClient.SqlClient) =>
      Effect.gen(function* () {
        return JSON.stringify([
          yield* sql<
            Record<string, unknown>
          >`SELECT * FROM surface_nodes ORDER BY id`,
          yield* sql<
            Record<string, unknown>
          >`SELECT * FROM surface_node_assets ORDER BY asset_id`,
        ]);
      });
    const untouched = await withSql(path, (sql) =>
      Effect.gen(function* () {
        for (const [id, parent, level, key, protocol] of [
          ["h", null, "host", "shop.test:80", null],
          ["tr", "h", "transport", "grpc:/", "grpc"],
          ["svc", "tr", "namespace", "Orders", "grpc"],
          ["get", "svc", "operation", "/Get", "grpc"],
          ["x", "h", "namespace", "/x", "rest"],
          ["x-get", "x", "operation", "GET", "rest"],
        ] as const)
          yield* sql`INSERT INTO surface_nodes (id, target_id, parent_id, level, key,
                protocol, created_at)
              VALUES (${id}, 't', ${parent}, ${level}, ${key}, ${protocol}, 10)`;
        for (const [id, method, assetPath, nodeId] of [
          ["as-get", "POST", "/Orders/Get", "get"],
          ["as-x", "GET", "/x", "x-get"],
        ] as const) {
          yield* sql`INSERT INTO assets (id, target_id, kind, identity, host, port,
                scheme, method, path, first_seen_at)
              VALUES (${id}, 't', 'endpoint', ${`${method} http://shop.test:80${assetPath}`},
                'shop.test', 80, 'http:', ${method}, ${assetPath}, 20)`;
          yield* sql`INSERT INTO surface_node_assets (asset_id, node_id)
              VALUES (${id}, ${nodeId})`;
        }
        return yield* surface(sql);
      }),
    );
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    expect(await withSql(path, surface)).toBe(untouched);
  });

  test("a prefix segment of sixteen hex characters or more is an id, as the store's own rule has it, so the method hangs under {id}; fifteen are a name (ST3a review 1, F5)", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 40,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        for (const [id, parent, level, key, protocol] of [
          ["h", null, "host", "shop.test:80", null],
          ["tr", "h", "transport", "grpc:/", "grpc"],
          ["svc", "tr", "namespace", "Orders", "grpc"],
          ["get", "svc", "operation", "/Get", "grpc"],
        ] as const)
          yield* sql`INSERT INTO surface_nodes (id, target_id, parent_id, level, key,
                protocol, created_at)
              VALUES (${id}, 't', ${parent}, ${level}, ${key}, ${protocol}, 10)`;
        // Three gateways' paths to the one method, as the store placed them before: a
        // sixteen-character hex segment, one of fifteen, and one in capitals.
        for (const [id, prefix, at] of [
          ["as-hex", "/t/0123456789abcdef", 20],
          ["as-short", "/u/0123456789abcde", 21],
          ["as-caps", "/v/0123456789ABCDEF0", 22],
        ] as const) {
          const assetPath = `${prefix}/Orders/Get`;
          yield* sql`INSERT INTO assets (id, target_id, kind, identity, host, port,
                scheme, method, path, first_seen_at)
              VALUES (${id}, 't', 'endpoint', ${`POST http://shop.test:80${assetPath}`},
                'shop.test', 80, 'http:', 'POST', ${assetPath}, ${at})`;
          yield* sql`INSERT INTO surface_node_assets (asset_id, node_id)
              VALUES (${id}, 'get')`;
        }
      }),
    );
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(MIGRATIONS)))._tag,
    ).toBe("Success");
    const made = await withSql(path, (sql) =>
      Effect.map(
        sql<{
          key: string;
          inferred_template: number;
        }>`SELECT key, inferred_template FROM surface_nodes
            WHERE id LIKE 'nod_0040_%' AND protocol = 'rest' ORDER BY id`,
        (rows) =>
          rows.map((row) => `${row.key} ${String(row.inferred_template)}`),
      ),
    );
    expect(made).toEqual([
      "/t 0",
      "/{id} 1",
      "/u 0",
      "/0123456789abcde 0",
      "/v 0",
      "/{id} 1",
    ]);
  });
});

describe("0041: a round's butler stage (surface tree ST3b-1)", () => {
  test("upgrading a 0040 database keeps every stage row as it was, and then takes a butler at stage 0; a kind it does not know and a stage below 0 are still refused", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 41,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const stageRows = (sql: SqlClient.SqlClient) =>
      sql<
        Record<string, unknown>
      >`SELECT * FROM round_stages ORDER BY round_id, stage`;
    const old = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, status, created_at)
            VALUES ('g-1', 't', 'A goal', 'running', 1)`;
        yield* sql`INSERT INTO planner_rounds (id, goal_id, target_id, status,
            write_fence, started_at_sequence, budget, started_at)
          VALUES ('rnd-1', 'g-1', 't', 'settled', 0, 0, 5, 5),
                 ('rnd-2', 'g-1', 't', 'running', 0, 0, 5, 6)`;
        yield* sql`INSERT INTO round_stages (round_id, stage, kind, definition_id, brief,
            pill_harness, pill_model, pill_thinking, status, failure,
            harness_session_id, harness_instance_id, provider_id, model_id, thinking,
            message, given_drafts, given_suggestions, started_at, ended_at)
          VALUES ('rnd-1', 1, 'challenger', 'challenger', 'Narrow it.', 'pi', 'gpt',
                  'high', 'skipped', 'it failed', 'ses_1', 'pi', 'openai', 'gpt',
                  'high', 'THE MESSAGE', 2, 1, 10, 11),
                 ('rnd-1', 2, 'main', 'main-agent', '', NULL, NULL, NULL, 'done',
                  NULL, 'ses_2', 'claude', 'anthropic', 'haiku', NULL, 'M2', 0, 0,
                  12, 13)`;
        yield* sql`INSERT INTO round_stages (round_id, stage, kind, definition_id, brief)
          VALUES ('rnd-2', 1, 'main', 'main-agent', '')`;
        // What 0007 refuses, which is why the table is rebuilt.
        const butler = yield* Effect.exit(
          sql`INSERT INTO round_stages (round_id, stage, kind, definition_id, brief)
              VALUES ('rnd-2', 0, 'butler', 'butler', '')`,
        );
        return { rows: yield* stageRows(sql), butler: butler._tag };
      }),
    );
    expect(old.butler).toBe("Failure");
    expect(old.rows.length).toBe(3);

    // Through 0057: 0058 adds a column to these rows (Follow-ups L).
    const through0057 = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 58,
      ),
    );
    expect(
      (await runChain(path, SqliteMigrator.fromRecord(through0057)))._tag,
    ).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const kept = yield* stageRows(sql);
        const insert = (stage: number, kind: string) =>
          Effect.map(
            Effect.exit(
              sql`INSERT INTO round_stages (round_id, stage, kind, definition_id, brief)
                  VALUES ('rnd-2', ${stage}, ${kind}, 'butler', '')`,
            ),
            (exit) => exit._tag,
          );
        return {
          kept,
          butler: yield* insert(0, "butler"),
          // The primary key still holds: one row per round and stage.
          again: yield* insert(0, "butler"),
          unknownKind: yield* insert(3, "housekeeper"),
          belowZero: yield* insert(-1, "butler"),
          // A row of a round that does not exist is still refused.
          orphan: (yield* Effect.exit(
            sql`INSERT INTO round_stages (round_id, stage, kind, definition_id, brief)
                VALUES ('rnd-none', 0, 'butler', 'butler', '')`,
          ))._tag,
          tables: yield* tablesOf(sql),
          defaults: yield* sql<{
            status: string;
            given_drafts: number;
          }>`SELECT status, given_drafts FROM round_stages
              WHERE round_id = 'rnd-2' AND stage = 0`,
        };
      }),
    );
    // Every column of every row, byte for byte.
    expect(after.kept).toEqual(old.rows);
    expect(after.butler).toBe("Success");
    expect(after.again).toBe("Failure");
    expect(after.unknownKind).toBe("Failure");
    expect(after.belowZero).toBe("Failure");
    expect(after.orphan).toBe("Failure");
    expect(after.tables).toContain("round_stages");
    expect(after.tables).not.toContain("round_stages_with_butler");
    expect(after.defaults).toEqual([{ status: "waiting", given_drafts: 0 }]);
  });

  test("a target's agent records are kept as they were, and a record of role butler is taken where it was refused; a role nobody has is still refused, and so is a second record of one name", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 41,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const records = (sql: SqlClient.SqlClient) =>
      sql<
        Record<string, unknown>
      >`SELECT * FROM agent_records ORDER BY target_id, name`;
    const insert = (sql: SqlClient.SqlClient, name: string, role: string) =>
      Effect.map(
        Effect.exit(
          sql`INSERT INTO agent_records (target_id, name, role, description, body, file,
                loaded_at, first_seen_at)
              VALUES ('t', ${name}, ${role}, 'D', 'B', ${`${name}.md`}, 1, 1)`,
        ),
        (exit) => exit._tag,
      );
    const old = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO agent_records (target_id, name, role, description, body,
              file, file_text, text_hash, loaded_at, first_seen_at, mark, state,
              claimed_by, seeded_revision)
            VALUES ('t', 'triager', 'triager', 'Checks a claim', 'BODY', 'triager.md',
                    'TEXT', 'hash', 5, 4, 'changed', 'file_not_offered', '["a.md"]',
                    'rev-1'),
                   ('t', 'main-agent', 'main', 'Plans', 'B2', 'main-agent.md', NULL, '',
                    6, 6, NULL, 'loaded', '[]', NULL)`;
        // What 0035 refuses, which is why the table is rebuilt.
        const butler = yield* insert(sql, "butler", "butler");
        return { rows: yield* records(sql), butler };
      }),
    );
    expect(old.butler).toBe("Failure");
    expect(old.rows.length).toBe(2);

    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const kept = yield* records(sql);
        return {
          kept,
          butler: yield* insert(sql, "butler", "butler"),
          again: yield* insert(sql, "butler", "butler"),
          unknownRole: yield* insert(sql, "valet", "valet"),
          tables: yield* tablesOf(sql),
        };
      }),
    );
    // Every column of every row, byte for byte.
    expect(after.kept).toEqual(old.rows);
    expect(after.butler).toBe("Success");
    expect(after.again).toBe("Failure");
    expect(after.unknownRole).toBe("Failure");
    expect(after.tables).toContain("agent_records");
    expect(after.tables).not.toContain("agent_records_with_butler");
  });
});

describe("0042: constraints (surface tree ST3b-2)", () => {
  test("upgrading a 0041 database adds the four tables empty, leaves every attempt as it was with no stamp and no end constraint, and declines the facts nobody decided — and only those", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 42,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const old = await withSql(path, (sql) =>
      Effect.gen(function* () {
        expect(yield* tablesOf(sql)).not.toContain("constraints");
        yield* sql`INSERT INTO goals (id, target_id, title, status, created_at)
            VALUES ('g-1', 't', 'A goal', 'running', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at, status)
            VALUES ('i-1', 'g-1', 't', 'Does it hold?', 2, 'open')`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
              provider_id, model_id, status, started_at)
            VALUES ('a-1', 'i-1', 't', 'w', 'p', 'm', 'succeeded', 3)`;
        yield* sql`INSERT INTO facts (id, target_id, body, status, created_by,
              agent_role, decline_reason, created_at, decided_at)
            VALUES ('f-pending', 't', 'Pending.', 'pending', 'agent', 'worker', NULL, 4, NULL),
                   ('f-approved', 't', 'Approved.', 'approved', 'operator', NULL, NULL, 5, 6),
                   ('f-declined', 't', 'Declined.', 'declined', 'agent', 'main', 'No.', 7, 8),
                   ('f-retired', 't', 'Retired.', 'retired', 'operator', NULL, NULL, 9, 10)`;
        return yield* sql<Record<string, unknown>>`SELECT * FROM attempts`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const insert = (
          status: string,
          createdBy: string,
          attempt: string | null,
        ) =>
          Effect.map(
            Effect.exit(
              sql`INSERT INTO constraints (id, target_id, kind, rule, status, created_by,
                    attempt_id, created_at)
                  VALUES (${`c-${status}-${createdBy}`}, 't', 'policy', 'R', ${status},
                          ${createdBy}, ${attempt}, 1)`,
            ),
            (exit) => exit._tag,
          );
        return {
          attempts: yield* sql<Record<string, unknown>>`SELECT * FROM attempts`,
          counts: yield* sql<{ table: string; rows: number }>`
            SELECT 'constraints' AS "table", COUNT(*) AS rows FROM constraints
            UNION ALL SELECT 'constraint_evidence', COUNT(*) FROM constraint_evidence
            UNION ALL SELECT 'constraint_revisions', COUNT(*) FROM constraint_revisions
            UNION ALL SELECT 'attempt_constraints', COUNT(*) FROM attempt_constraints`,
          facts: yield* sql<{
            id: string;
            status: string;
            decline_reason: string | null;
            decided: number;
          }>`SELECT id, status, decline_reason, decided_at IS NOT NULL AS decided
               FROM facts ORDER BY created_at`,
          // The states and writers the table takes, and the ones it does not.
          approved: yield* insert("approved", "operator", null),
          unknownStatus: yield* insert("declined", "operator", null),
          workerWithoutAttempt: yield* insert("pending", "worker", null),
          operatorWithAttempt: yield* insert("rejected", "operator", "a-1"),
          // A constraint on a node that does not exist is refused.
          orphanNode: (yield* Effect.exit(
            sql`INSERT INTO constraints (id, target_id, node_id, kind, rule, status,
                  created_by, created_at)
                VALUES ('c-orphan', 't', 'node-none', 'policy', 'R', 'approved',
                        'operator', 1)`,
          ))._tag,
          integrity: yield* sql<{
            integrity_check: string;
          }>`PRAGMA integrity_check`,
        };
      }),
    );
    expect(after.attempts).toEqual(
      old.map((row) => ({
        // 0039's stamp, which the whole chain drops again in 0051 (Follow-ups E).
        ...Object.fromEntries(
          Object.entries(row).filter(([key]) => key !== "worker_observations"),
        ),
        constraints_revision: null,
        end_constraint_id: null,
        // 0048's, which the whole chain adds after this migration (0049 drops its other).
        end_outdated_fact_id: null,
        // 0055's: nor was it ever parked on a report.
        parked_at: null,
        // 0072's: nor was its run looked at.
        safety_stops: "[]",
        checked: null,
      })),
    );
    expect(after.counts).toEqual([
      { table: "constraints", rows: 0 },
      { table: "constraint_evidence", rows: 0 },
      { table: "constraint_revisions", rows: 0 },
      { table: "attempt_constraints", rows: 0 },
    ]);
    expect(after.facts).toEqual([
      {
        id: "f-pending",
        status: "declined",
        decline_reason:
          "Agents no longer save facts: register_fact was removed. Nobody had decided this one.",
        decided: 1,
      },
      {
        id: "f-approved",
        status: "approved",
        decline_reason: null,
        decided: 1,
      },
      {
        id: "f-declined",
        status: "declined",
        decline_reason: "No.",
        decided: 1,
      },
      { id: "f-retired", status: "retired", decline_reason: null, decided: 1 },
    ]);
    expect(after.approved).toBe("Success");
    expect(after.unknownStatus).toBe("Failure");
    expect(after.workerWithoutAttempt).toBe("Failure");
    expect(after.operatorWithAttempt).toBe("Failure");
    expect(after.orphanNode).toBe("Failure");
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
  });
});

describe("0043: a constraint's node path (ST3c, L5)", () => {
  test("upgrading a 0042 database keeps every constraint as it was, with no node path", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 43,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(
      path,
      (sql) =>
        sql`INSERT INTO constraints (id, target_id, node_id, kind, rule, status,
              created_by, created_at, retired_at)
            VALUES ('con-1', 't', NULL, 'policy', 'No admin.', 'retired',
              'operator', 1, 2)`,
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(
      path,
      (sql) =>
        sql<{
          id: string;
          status: string;
          node_path: string | null;
        }>`SELECT id, status, node_path FROM constraints`,
    );
    expect(after).toEqual([
      { id: "con-1", status: "retired", node_path: null },
    ]);
  });
});

describe("0044: a note says who acted on it, and a goal's end closes the waiting ones (ST3c, items 16 and 17)", () => {
  const upTo43 = () =>
    SqliteMigrator.fromRecord(
      Object.fromEntries(
        Object.entries(MIGRATIONS).filter(
          ([key]) => Number(key.slice(0, 4)) < 44,
        ),
      ),
    );

  test("every note and its rounds survive the rebuild; an ended goal's waiting note is closed at its end", async () => {
    const path = newDatabasePath();
    expect((await runChain(path, upTo43()))._tag).toBe("Success");
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-run', 't', 'Running', 1)`;
        yield* sql`INSERT INTO goals (id, target_id, title, created_at, status,
            ended_at, ended_by, end_reason)
          VALUES ('g-end', 't', 'Ended', 2, 'ended', 90, 'operator', 'Enough.')`;
        // Paused, not ended: its note waits for its next round (ST3c fix 1, RV-T1: R3).
        yield* sql`INSERT INTO goals (id, target_id, title, created_at, status)
          VALUES ('g-pause', 't', 'Paused', 3, 'paused')`;
        yield* sql`INSERT INTO planner_rounds (id, goal_id, target_id, status,
            write_fence, started_at_sequence, budget, started_at)
          VALUES ('rnd-1', 'g-run', 't', 'settled', 0, 0, 5, 5),
                 ('rnd-2', 'g-end', 't', 'settled', 0, 0, 5, 6)`;
        yield* sql`INSERT INTO planner_notes (id, goal_id, target_id, number, caller_scope,
            operation_id, text, sent_at, state, outcome_reason, resolved_intent_ids,
            resolved_round_id, resolved_at)
          VALUES ('n-1', 'g-run', 't', 1, 's', 'op-1', 'Adopted one.', 3, 'adopted', '',
                  '["i-1"]', 'rnd-1', 7),
                 ('n-2', 'g-run', 't', 2, 's', 'op-2', 'Still waiting.', 4, 'waiting',
                  NULL, NULL, NULL, NULL),
                 ('n-3', 'g-end', 't', 1, 's', 'op-3', 'Left over.', 5, 'waiting',
                  NULL, NULL, NULL, NULL),
                 ('n-4', 'g-pause', 't', 1, 's', 'op-4', 'Paused one.', 6, 'waiting',
                  NULL, NULL, NULL, NULL)`;
        yield* sql`INSERT INTO round_notes (round_id, note_id)
          VALUES ('rnd-1', 'n-1'), ('rnd-1', 'n-2'), ('rnd-2', 'n-3')`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const rows = await withSql(
      path,
      (sql) =>
        sql<{
          id: string;
          state: string;
          outcome_reason: string | null;
          resolved_round_id: string | null;
          resolved_at: number | null;
        }>`SELECT id, state, outcome_reason, resolved_round_id, resolved_at
             FROM planner_notes ORDER BY id`,
    );
    expect(rows).toEqual([
      {
        id: "n-1",
        state: "adopted",
        outcome_reason: "",
        resolved_round_id: "rnd-1",
        resolved_at: 7,
      },
      {
        id: "n-2",
        state: "waiting",
        outcome_reason: null,
        resolved_round_id: null,
        resolved_at: null,
      },
      {
        id: "n-3",
        state: "goal_ended",
        outcome_reason: "The goal ended before it was acted on.",
        resolved_round_id: null,
        resolved_at: 90,
      },
      {
        id: "n-4",
        state: "waiting",
        outcome_reason: null,
        resolved_round_id: null,
        resolved_at: null,
      },
    ]);
    const links = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const count = yield* sql<{
          n: number;
        }>`SELECT count(*) AS n FROM round_notes`;
        const broken = yield* sql`PRAGMA foreign_key_check`;
        return { count: count[0]?.n, broken: broken.length };
      }),
    );
    expect(links).toEqual({ count: 3, broken: 0 });
  });

  test("the new states hold their shape: done names a round, goal_ended none and a reason", async () => {
    const path = newDatabasePath();
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const write = (values: string) =>
      Effect.runPromise(
        Effect.result(
          Effect.scoped(
            Effect.flatMap(SqlClient.SqlClient, (sql) =>
              Effect.gen(function* () {
                yield* sql`INSERT OR IGNORE INTO goals (id, target_id, title, created_at)
                  VALUES ('g', 't', 'G', 1)`;
                yield* sql`INSERT OR IGNORE INTO planner_rounds (id, goal_id, target_id,
                    status, write_fence, started_at_sequence, budget, started_at)
                  VALUES ('rnd', 'g', 't', 'settled', 0, 0, 5, 5)`;
                yield* sql.unsafe(
                  `INSERT INTO planner_notes (id, goal_id, target_id, number, caller_scope,
                     operation_id, text, sent_at, state, outcome_reason, resolved_round_id,
                     resolved_at) VALUES ${values}`,
                );
              }),
            ).pipe(Effect.provide(sqliteLayer(path))),
          ),
        ),
      );
    expect(
      (
        await write(
          `('a', 'g', 't', 1, 's', 'o1', 'x', 1, 'done', '', 'rnd', 2)`,
        )
      )._tag,
    ).toBe("Success");
    expect(
      (
        await write(
          `('b', 'g', 't', 2, 's', 'o2', 'x', 1, 'goal_ended', 'Ended.', NULL, 2)`,
        )
      )._tag,
    ).toBe("Success");
    // done without its round, goal_ended with one or with no reason: refused.
    for (const bad of [
      `('c', 'g', 't', 3, 's', 'o3', 'x', 1, 'done', '', NULL, 2)`,
      `('d', 'g', 't', 4, 's', 'o4', 'x', 1, 'goal_ended', 'Ended.', 'rnd', 2)`,
      `('e', 'g', 't', 5, 's', 'o5', 'x', 1, 'goal_ended', '', NULL, 2)`,
    ])
      expect((await write(bad))._tag).toBe("Failure");
  });
});

describe("0045: a rule waiting for the operator says who sent it (ST3c, L6)", () => {
  test("a waiting rule is backfilled from its remark: the goal's end's own words, or the butler; a decided one keeps null", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 45,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(
      path,
      (sql) =>
        sql`INSERT INTO constraints (id, target_id, node_id, kind, rule, status,
              created_by, goal_id, attempt_id, remark, created_at)
            VALUES
              ('con-ended', 't', NULL, 'behavioural', 'One a minute.', 'operator_review',
                'worker', 'g', 'a-1', 'its goal ended before its butler judged it', 1),
              ('con-butler', 't', NULL, 'policy', 'No admin.', 'operator_review',
                'worker', 'g', 'a-2', NULL, 2),
              ('con-decided', 't', NULL, 'behavioural', 'Wait on 429.', 'approved',
                'worker', 'g', 'a-3', 'Not sure.', 3)`,
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(
      path,
      (sql) =>
        sql<{
          id: string;
          sent_by: string | null;
        }>`SELECT id, sent_by FROM constraints ORDER BY created_at`,
    );
    expect(after).toEqual([
      { id: "con-ended", sent_by: "goal_end" },
      { id: "con-butler", sent_by: "butler" },
      { id: "con-decided", sent_by: null },
    ]);
    const refused = await withSql(path, (sql) =>
      Effect.result(
        sql`UPDATE constraints SET sent_by = 'operator' WHERE id = 'con-ended'`,
      ),
    );
    expect(refused._tag).toBe("Failure");
  });
});

describe("0046: an already-ended goal's undecided proposals go to the operator (ST3c fix 1, RV-M1b)", () => {
  test("a pending proposal of an ended or completed goal is handed on as the goal's end hands one; a running or paused goal's, and every decided one, stay", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 46,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at, status)
          VALUES ('g-run', 't', 'Running', 1, 'running'),
                 ('g-pause', 't', 'Paused', 2, 'paused')`;
        yield* sql`INSERT INTO goals (id, target_id, title, created_at, status,
            ended_at, ended_by, end_reason)
          VALUES ('g-end', 't', 'Ended', 3, 'ended', 90, 'operator', 'Enough.'),
                 ('g-done', 't', 'Done', 4, 'completed_met', 91, 'planner', 'Met.')`;
        yield* sql`INSERT INTO constraints (id, target_id, node_id, kind, rule, status,
              created_by, goal_id, attempt_id, remark, sent_by, created_at)
            VALUES
              ('con-run', 't', NULL, 'behavioural', 'A.', 'pending', 'worker', 'g-run',
                'a-1', NULL, NULL, 1),
              ('con-pause', 't', NULL, 'behavioural', 'B.', 'pending', 'worker',
                'g-pause', 'a-2', NULL, NULL, 2),
              ('con-end', 't', NULL, 'policy', 'C.', 'pending', 'worker', 'g-end',
                'a-3', NULL, NULL, 3),
              ('con-done', 't', NULL, 'behavioural', 'D.', 'pending', 'worker', 'g-done',
                'a-4', NULL, NULL, 4),
              ('con-decided', 't', NULL, 'behavioural', 'E.', 'approved', 'worker',
                'g-end', 'a-5', NULL, NULL, 5),
              ('con-sent', 't', NULL, 'policy', 'F.', 'operator_review', 'worker',
                'g-end', 'a-6', 'Over to you.', 'butler', 6)`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(
      path,
      (sql) =>
        sql<{
          id: string;
          status: string;
          remark: string | null;
          sent_by: string | null;
        }>`SELECT id, status, remark, sent_by FROM constraints ORDER BY created_at`,
    );
    const handed = {
      status: "operator_review",
      remark: "its goal ended before its butler judged it",
      sent_by: "goal_end",
    };
    expect(after).toEqual([
      { id: "con-run", status: "pending", remark: null, sent_by: null },
      { id: "con-pause", status: "pending", remark: null, sent_by: null },
      { id: "con-end", ...handed },
      { id: "con-done", ...handed },
      { id: "con-decided", status: "approved", remark: null, sent_by: null },
      {
        id: "con-sent",
        status: "operator_review",
        remark: "Over to you.",
        sent_by: "butler",
      },
    ]);
  });
});

describe("0049: a fact check's own revision column is dropped (ST4b, RV2-L1 and N3)", () => {
  test("upgrading a 0048 database keeps every attempt and its told facts revision and outdated fact; only fact_revision goes", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 49,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'Goal', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at)
          VALUES ('i-1', 'g-1', 't', 'Question?', 1)`;
        yield* sql`INSERT INTO facts (id, target_id, body, status, created_by, created_at)
          VALUES ('f-1', 't', 'Users are numbered.', 'approved', 'operator', 1)`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
            provider_id, model_id, status, started_at, facts_revision, fact_revision,
            end_outdated_fact_id)
          VALUES ('a-1', 'i-1', 't', 'w', 'p', 'm', 'succeeded', 1, 3, 2, 'f-1'),
                 ('a-2', 'i-1', 't', 'w', 'p', 'm', 'running', 2, NULL, NULL, NULL)`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        return {
          rows: yield* sql<{
            id: string;
            status: string;
            facts_revision: number | null;
            end_outdated_fact_id: string | null;
          }>`SELECT id, status, facts_revision, end_outdated_fact_id FROM attempts
            ORDER BY id`,
          columns: (yield* sql<{
            name: string;
          }>`SELECT name FROM pragma_table_info('attempts')`).map(
            (row) => row.name,
          ),
          integrity: yield* sql<{
            integrity_check: string;
          }>`PRAGMA integrity_check`,
          keys: yield* sql.unsafe("PRAGMA foreign_key_check"),
        };
      }),
    );
    expect(after.rows).toEqual([
      {
        id: "a-1",
        status: "succeeded",
        facts_revision: 3,
        end_outdated_fact_id: "f-1",
      },
      {
        id: "a-2",
        status: "running",
        facts_revision: null,
        end_outdated_fact_id: null,
      },
    ]);
    expect(after.columns).not.toContain("fact_revision");
    expect(after.columns).toContain("facts_revision");
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    expect(after.keys).toEqual([]);
  });
});

describe("0050: a challenger's draft may be a side-quest (F8b fix 1, RV-M1)", () => {
  test("upgrading a 0049 database keeps every draft, each with no side-quest mark", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 50,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'Goal', 1)`;
        yield* sql`INSERT INTO planner_rounds (id, target_id, goal_id, status, started_at,
            started_at_sequence, budget, write_fence)
          VALUES ('r-1', 't', 'g-1', 'running', 1, 0, 5, 0)`;
        yield* sql`INSERT INTO round_drafts (id, round_id, goal_id, target_id, stage,
            thesis, conditions, requests, why_new, created_at, intent_id)
          VALUES ('d-1', 'r-1', 'g-1', 't', 1, 'Thesis', 'Conditions', 'Requests',
                  'Why new', 1, NULL)`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        return {
          rows: yield* sql<{
            id: string;
            thesis: string;
            why_new: string;
            side_quest_why: string | null;
          }>`SELECT id, thesis, why_new, side_quest_why FROM round_drafts`,
          integrity: yield* sql<{
            integrity_check: string;
          }>`PRAGMA integrity_check`,
          keys: yield* sql.unsafe("PRAGMA foreign_key_check"),
        };
      }),
    );
    expect(after.rows).toEqual([
      { id: "d-1", thesis: "Thesis", why_new: "Why new", side_quest_why: null },
    ]);
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    expect(after.keys).toEqual([]);
  });
});

describe("0051: the Workers' observations stamp is dropped (Follow-ups E)", () => {
  test("upgrading a 0050 database keeps every attempt, a pulled one included, and its other stamps; only worker_observations goes", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 51,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'Goal', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at)
          VALUES ('i-1', 'g-1', 't', 'Question?', 1)`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
            provider_id, model_id, status, started_at, compaction_resend,
            compaction_handoff_after, worker_observations)
          VALUES ('a-pulled', 'i-1', 't', 'w', 'p', 'm', 'succeeded', 1, 1, 5, 'pulled'),
                 ('a-pushed', 'i-1', 't', 'w', 'p', 'm', 'running', 2, 0, 3, 'pushed'),
                 ('a-old', 'i-1', 't', 'w', 'p', 'm', 'failed', 3, NULL, NULL, NULL)`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        return {
          rows: yield* sql<{
            id: string;
            status: string;
            compaction_resend: number | null;
            compaction_handoff_after: number | null;
          }>`SELECT id, status, compaction_resend, compaction_handoff_after
              FROM attempts ORDER BY started_at`,
          columns: (yield* sql<{
            name: string;
          }>`SELECT name FROM pragma_table_info('attempts')`).map(
            (row) => row.name,
          ),
          integrity: yield* sql<{
            integrity_check: string;
          }>`PRAGMA integrity_check`,
          keys: yield* sql.unsafe("PRAGMA foreign_key_check"),
        };
      }),
    );
    expect(after.rows).toEqual([
      {
        id: "a-pulled",
        status: "succeeded",
        compaction_resend: 1,
        compaction_handoff_after: 5,
      },
      {
        id: "a-pushed",
        status: "running",
        compaction_resend: 0,
        compaction_handoff_after: 3,
      },
      {
        id: "a-old",
        status: "failed",
        compaction_resend: null,
        compaction_handoff_after: null,
      },
    ]);
    expect(after.columns).not.toContain("worker_observations");
    expect(after.columns).toContain("compaction_handoff_after");
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    expect(after.keys).toEqual([]);
  });
});

describe("0052: findings, their revisions and reports (findings loop F6a)", () => {
  test("upgrading a 0051 database adds the three tables empty — a finding intent confirmed before the upgrade is not backfilled — and their checks hold", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 52,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'Goal', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at,
            kind, status)
          VALUES ('i-1', 'g-1', 't', 'Question?', 1, 'finding', 'completed_positive')`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const empty = yield* sql<{
          n: number;
        }>`SELECT (SELECT COUNT(*) FROM findings) + (SELECT COUNT(*) FROM finding_revisions)
              + (SELECT COUNT(*) FROM reports) AS n`;
        const refused = (statement: Effect.Effect<unknown, unknown>) =>
          Effect.map(Effect.result(statement), (result) => result._tag);
        yield* sql`INSERT INTO findings (id, number, target_id, source_goal_id,
            source_intent_id, source_settled_at, revision, created_at)
          VALUES ('F-1', 1, 't', 'g-1', 'i-1', 5, 1, 5)`;
        yield* sql`INSERT INTO finding_revisions (finding_id, revision, claim,
            observation_ids, evidence_ids, author, what_changed, created_at)
          VALUES ('F-1', 1, 'Claim.', '[]', '[]', 'bit', 'Confirmed.', 5)`;
        return {
          empty: empty[0]?.n,
          wrongId:
            yield* refused(sql`INSERT INTO findings (id, number, target_id,
              source_goal_id, source_intent_id, source_settled_at, revision, created_at)
            VALUES ('F-9', 2, 't', 'g-1', 'i-1', 6, 1, 6)`),
          sameSettling:
            yield* refused(sql`INSERT INTO findings (id, number, target_id,
              source_goal_id, source_intent_id, source_settled_at, revision, created_at)
            VALUES ('F-2', 2, 't', 'g-1', 'i-1', 5, 1, 6)`),
          reasonless: yield* refused(
            sql`UPDATE findings SET withdrawn_at = 9 WHERE id = 'F-1'`,
          ),
          plannerWithoutRound: yield* refused(sql`INSERT INTO finding_revisions
              (finding_id, revision, claim, observation_ids, evidence_ids, author,
               what_changed, created_at)
            VALUES ('F-1', 2, 'Claim.', '[]', '[]', 'planner', 'X.', 6)`),
          reportOnMissingRevision: yield* refused(sql`INSERT INTO reports (id,
              finding_id, source_revision, content, created_at)
            VALUES ('rep-1', 'F-1', 3, 'Body.', 7)`),
          reportOnRevision:
            yield* refused(sql`INSERT INTO reports (id, finding_id,
              source_revision, content, created_at)
            VALUES ('rep-2', 'F-1', 1, 'Body.', 7)`),
          integrity: yield* sql<{
            integrity_check: string;
          }>`PRAGMA integrity_check`,
          keys: yield* sql.unsafe("PRAGMA foreign_key_check"),
        };
      }),
    );
    expect(after.empty).toBe(0);
    expect(after.wrongId).toBe("Failure");
    expect(after.sameSettling).toBe("Failure");
    expect(after.reasonless).toBe("Failure");
    expect(after.plannerWithoutRound).toBe("Failure");
    expect(after.reportOnMissingRevision).toBe("Failure");
    expect(after.reportOnRevision).toBe("Success");
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    expect(after.keys).toEqual([]);
  });
});

describe("0053: the report reviewer's role (findings loop F6b-1)", () => {
  test("upgrading a 0052 database keeps every agent record as it was, and takes a report_reviewer definition it refused before", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 53,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const records = (sql: SqlClient.SqlClient) =>
      sql<
        Record<string, unknown>
      >`SELECT * FROM agent_records ORDER BY target_id, name`;
    const insert = (sql: SqlClient.SqlClient, name: string, role: string) =>
      Effect.map(
        Effect.exit(
          sql`INSERT INTO agent_records (target_id, name, role, description, body, file,
                loaded_at, first_seen_at)
              VALUES ('t', ${name}, ${role}, 'D', 'B', ${`${name}.md`}, 1, 1)`,
        ),
        (exit) => exit._tag,
      );
    const old = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO agent_records (target_id, name, role, description, body,
              file, file_text, text_hash, loaded_at, first_seen_at, mark, state,
              claimed_by, seeded_revision)
            VALUES ('t', 'butler', 'butler', 'Tidies', 'BODY', 'butler.md', 'TEXT',
                    'hash', 5, 4, 'new', 'claimed_twice', '["b.md"]', 'rev-2')`;
        const reviewer = yield* insert(
          sql,
          "report-reviewer",
          "report_reviewer",
        );
        return { rows: yield* records(sql), reviewer };
      }),
    );
    expect(old.reviewer).toBe("Failure");
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const rows = yield* records(sql);
        const reviewer = yield* insert(
          sql,
          "report-reviewer",
          "report_reviewer",
        );
        const unknown = yield* insert(sql, "stranger", "stranger");
        return { rows, reviewer, unknown };
      }),
    );
    expect(after.rows).toEqual(old.rows);
    expect(after.reviewer).toBe("Success");
    expect(after.unknown).toBe("Failure");
  });
});

describe("0054: the report pipeline (findings loop F6b-1)", () => {
  test("upgrading a 0053 database adds the two tables empty and the findings' report columns null — a finding stored before is left as it was — and their checks hold", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 54,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'Goal', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at,
            kind, status)
          VALUES ('i-1', 'g-1', 't', 'Question?', 1, 'finding', 'completed_positive')`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
            provider_id, model_id, status, started_at)
          VALUES ('a-1', 'i-1', 't', 'w', 'p', 'm', 'running', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at,
            kind, status)
          VALUES ('i-2', 'g-1', 't', 'Explore?', 1, 'exploration', 'completed_positive')`;
        // A finding's Positive end from before: no result. An exploration's, and a
        // finding's negative, are left alone.
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
            provider_id, model_id, status, started_at, end_at, end_verdict, end_result)
          VALUES ('a-pos', 'i-1', 't', 'w', 'p', 'm', 'succeeded', 1, 2, 'positive', NULL),
                 ('a-neg', 'i-1', 't', 'w', 'p', 'm', 'succeeded', 1, 2, 'negative',
                  'markers_absent'),
                 ('a-exp', 'i-2', 't', 'w', 'p', 'm', 'succeeded', 1, 2, 'positive', NULL)`;
        yield* sql`INSERT INTO findings (id, number, target_id, source_goal_id,
            source_intent_id, source_settled_at, revision, created_at)
          VALUES ('F-1', 1, 't', 'g-1', 'i-1', 5, 1, 5)`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const refused = (statement: Effect.Effect<unknown, unknown>) =>
          Effect.map(Effect.result(statement), (result) => result._tag);
        const old = yield* sql<{
          source_report_id: string | null;
          proofs_folder: string | null;
          proofs_copied_at: number | null;
        }>`SELECT source_report_id, proofs_folder, proofs_copied_at FROM findings`;
        const empty = yield* sql<{
          n: number;
        }>`SELECT (SELECT COUNT(*) FROM report_submissions)
              + (SELECT COUNT(*) FROM report_runs) AS n`;
        const submission = (
          id: string,
          key: string,
          state: string,
          extra: { finding?: string; settled?: number; failure?: string } = {},
        ) =>
          sql`INSERT INTO report_submissions (id, target_id, goal_id, intent_id,
              attempt_id, session_attempt_id, operation_key, operation_id, caller_scope,
              request_hash, claim, impact, limitations, marker_results, cited_requests,
              body, proof_files, snapshot_folder, state, finding_id, settled_at, failure,
              created_at, updated_at)
            VALUES (${id}, 't', 'g-1', 'i-1', 'a-1', 'a-1', ${key}, 'op', 's', 'h',
              'Claim.', 'Impact.', 'None.', '[]', '[]', 'Body.', '[]', '/snap', ${state},
              ${extra.finding ?? null}, ${extra.settled ?? null}, ${extra.failure ?? null},
              7, 7)`;
        const received = yield* refused(submission("rpt_1", "k1", "received"));
        const sameKey = yield* refused(submission("rpt_2", "k1", "received"));
        const acceptedWithoutFinding = yield* refused(
          submission("rpt_3", "k3", "accepted", { settled: 8 }),
        );
        const acceptedUnsettled = yield* refused(
          submission("rpt_4", "k4", "accepted", { finding: "F-1" }),
        );
        const failedWithoutWhy = yield* refused(
          submission("rpt_5", "k5", "review_failed"),
        );
        const unknownState = yield* refused(submission("rpt_6", "k6", "lost"));
        const accepted = yield* refused(
          submission("rpt_7", "k7", "accepted", { finding: "F-1", settled: 8 }),
        );
        const run = (id: string, number: number, stage: string) =>
          sql`INSERT INTO report_runs (id, report_id, target_id, stage, number, trigger,
              started_at)
            VALUES (${id}, 'rpt_1', 't', ${stage}, ${number}, 'submit', 9)`;
        const firstRun = yield* refused(run("rr-1", 1, "triage"));
        const sameNumber = yield* refused(run("rr-2", 1, "triage"));
        const otherStage = yield* refused(run("rr-3", 1, "review"));
        const linked = yield* refused(
          sql`UPDATE findings SET source_report_id = 'rpt_7' WHERE id = 'F-1'`,
        );
        yield* sql`INSERT INTO findings (id, number, target_id, source_goal_id,
            source_intent_id, source_settled_at, revision, created_at)
          VALUES ('F-2', 2, 't', 'g-1', 'i-1', 6, 1, 6)`;
        const linkedTwice = yield* refused(
          sql`UPDATE findings SET source_report_id = 'rpt_7' WHERE id = 'F-2'`,
        );
        const results = yield* sql<{
          id: string;
          end_result: string | null;
        }>`SELECT id, end_result FROM attempts WHERE end_at IS NOT NULL ORDER BY id`;
        return {
          old,
          results,
          empty: empty[0]?.n,
          received,
          sameKey,
          acceptedWithoutFinding,
          acceptedUnsettled,
          failedWithoutWhy,
          unknownState,
          accepted,
          firstRun,
          sameNumber,
          otherStage,
          linked,
          linkedTwice,
          integrity: yield* sql<{
            integrity_check: string;
          }>`PRAGMA integrity_check`,
          keys: yield* sql.unsafe("PRAGMA foreign_key_check"),
        };
      }),
    );
    expect(after.old).toEqual([
      { source_report_id: null, proofs_folder: null, proofs_copied_at: null },
    ]);
    expect(after.results).toEqual([
      { id: "a-exp", end_result: null },
      { id: "a-neg", end_result: "markers_absent" },
      { id: "a-pos", end_result: "confirmed" },
    ]);
    expect(after.empty).toBe(0);
    expect(after.received).toBe("Success");
    expect(after.sameKey).toBe("Failure");
    expect(after.acceptedWithoutFinding).toBe("Failure");
    expect(after.acceptedUnsettled).toBe("Failure");
    expect(after.failedWithoutWhy).toBe("Failure");
    expect(after.unknownState).toBe("Failure");
    expect(after.accepted).toBe("Success");
    expect(after.firstRun).toBe("Success");
    expect(after.sameNumber).toBe("Failure");
    expect(after.otherStage).toBe("Success");
    expect(after.linked).toBe("Success");
    expect(after.linkedTwice).toBe("Failure");
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    expect(after.keys).toEqual([]);
  });
});

describe("0055: a parked attempt and the verdict it is owed (findings loop F6c)", () => {
  test("upgrading a 0054 database leaves every attempt unparked and every settled report without a wake, and the wake table's checks hold", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 55,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'Goal', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at,
            kind, status)
          VALUES ('i-1', 'g-1', 't', 'Question?', 1, 'finding', 'open')`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
            provider_id, model_id, status, started_at)
          VALUES ('a-1', 'i-1', 't', 'w', 'p', 'm', 'succeeded', 1)`;
        // A report settled before the migration: returned, and never told.
        yield* sql`INSERT INTO report_submissions (id, target_id, goal_id, intent_id,
            attempt_id, session_attempt_id, operation_key, operation_id, caller_scope,
            request_hash, claim, impact, limitations, marker_results, cited_requests,
            body, proof_files, snapshot_folder, state, settled_at, created_at, updated_at)
          VALUES ('rpt_old', 't', 'g-1', 'i-1', 'a-1', 'a-1', 'k-old', 'op', 's', 'h',
            'Claim.', 'Impact.', 'None.', '[]', '[]', 'Body.', '[]', '/snap', 'returned',
            8, 7, 8),
           ('rpt_new', 't', 'g-1', 'i-1', 'a-1', 'a-1', 'k-new', 'op2', 's', 'h',
            'Claim.', 'Impact.', 'None.', '[]', '[]', 'Body.', '[]', '/snap', 'returned',
            9, 8, 9)`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const refused = (statement: Effect.Effect<unknown, unknown>) =>
          Effect.map(Effect.result(statement), (result) => result._tag);
        const parked = yield* sql<{
          parked_at: number | null;
        }>`SELECT parked_at FROM attempts`;
        const wakes = yield* sql<{ n: number }>`SELECT COUNT(*) AS n
          FROM report_wakes`;
        const wake = (
          reportId: string,
          verdict: string,
          delivered: {
            at?: number;
            to?: string;
            by?: string;
          } = {},
        ) =>
          sql`INSERT INTO report_wakes (report_id, target_id, intent_id, attempt_id,
              verdict, created_at, delivered_at, delivered_to_attempt_id, delivered_by)
            VALUES (${reportId}, 't', 'i-1', 'a-1', ${verdict}, 9,
              ${delivered.at ?? null}, ${delivered.to ?? null}, ${delivered.by ?? null})`;
        const owed = yield* refused(wake("rpt_old", "returned"));
        const twice = yield* refused(wake("rpt_old", "returned"));
        const noSuchReport = yield* refused(wake("rpt_none", "returned"));
        const notAVerdict = yield* refused(wake("rpt_new", "review_failed"));
        const deliveredWithoutHow = yield* refused(
          wake("rpt_new", "returned", { at: 10, to: "a-1" }),
        );
        const deliveredToNobody = yield* refused(
          wake("rpt_new", "returned", { at: 10, by: "wake" }),
        );
        const unknownHow = yield* refused(
          wake("rpt_new", "returned", { at: 10, to: "a-1", by: "notice" }),
        );
        const delivered = yield* refused(
          wake("rpt_new", "returned", { at: 10, to: "a-1", by: "fresh" }),
        );
        const parkedNow = yield* refused(
          sql`UPDATE attempts SET parked_at = 11 WHERE id = 'a-1'`,
        );
        return {
          parked,
          wakes: wakes[0]?.n,
          owed,
          twice,
          noSuchReport,
          notAVerdict,
          deliveredWithoutHow,
          deliveredToNobody,
          unknownHow,
          delivered,
          parkedNow,
          integrity: yield* sql<{
            integrity_check: string;
          }>`PRAGMA integrity_check`,
          keys: yield* sql.unsafe("PRAGMA foreign_key_check"),
        };
      }),
    );
    expect(after.parked).toEqual([{ parked_at: null }]);
    expect(after.wakes).toBe(0);
    expect(after.owed).toBe("Success");
    expect(after.twice).toBe("Failure");
    expect(after.noSuchReport).toBe("Failure");
    expect(after.notAVerdict).toBe("Failure");
    expect(after.deliveredWithoutHow).toBe("Failure");
    expect(after.deliveredToNobody).toBe("Failure");
    expect(after.unknownHow).toBe("Failure");
    expect(after.delivered).toBe("Success");
    expect(after.parkedNow).toBe("Success");
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    expect(after.keys).toEqual([]);
  });
});

describe("0056: a report's notice column is dropped (Follow-ups K)", () => {
  test("upgrading a 0055 database keeps every report, its told time and its wake; only notice_sent_at goes", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 56,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'Goal', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at,
            kind, status)
          VALUES ('i-1', 'g-1', 't', 'Question?', 1, 'finding', 'open')`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
            provider_id, model_id, status, started_at)
          VALUES ('a-1', 'i-1', 't', 'w', 'p', 'm', 'succeeded', 1)`;
        // A report told by the pre-F6c notice, and one told by its await.
        yield* sql`INSERT INTO report_submissions (id, target_id, goal_id, intent_id,
            attempt_id, session_attempt_id, operation_key, operation_id, caller_scope,
            request_hash, claim, impact, limitations, marker_results, cited_requests,
            body, proof_files, snapshot_folder, state, settled_at, told_at,
            notice_sent_at, created_at, updated_at)
          VALUES ('rpt_notice', 't', 'g-1', 'i-1', 'a-1', 'a-1', 'k-1', 'op', 's', 'h',
            'Claim.', 'Impact.', 'None.', '[]', '[]', 'Body.', '[]', '/snap', 'returned',
            8, NULL, 9, 7, 9),
           ('rpt_told', 't', 'g-1', 'i-1', 'a-1', 'a-1', 'k-2', 'op2', 's', 'h',
            'Claim.', 'Impact.', 'None.', '[]', '[]', 'Body.', '[]', '/snap', 'dismissed',
            10, 11, NULL, 9, 11)`;
        yield* sql`INSERT INTO report_wakes (report_id, target_id, intent_id, attempt_id,
            verdict, created_at, delivered_at, delivered_to_attempt_id, delivered_by)
          VALUES ('rpt_told', 't', 'i-1', 'a-1', 'dismissed', 10, 11, 'a-1', 'await')`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        return {
          rows: yield* sql<{
            id: string;
            state: string;
            settled_at: number | null;
            told_at: number | null;
          }>`SELECT id, state, settled_at, told_at FROM report_submissions
              ORDER BY created_at`,
          wakes: yield* sql<{
            report_id: string;
            delivered_by: string | null;
          }>`SELECT report_id, delivered_by FROM report_wakes`,
          columns: (yield* sql<{
            name: string;
          }>`SELECT name FROM pragma_table_info('report_submissions')`).map(
            (row) => row.name,
          ),
          integrity: yield* sql<{
            integrity_check: string;
          }>`PRAGMA integrity_check`,
          keys: yield* sql.unsafe("PRAGMA foreign_key_check"),
        };
      }),
    );
    expect(after.rows).toEqual([
      { id: "rpt_notice", state: "returned", settled_at: 8, told_at: null },
      { id: "rpt_told", state: "dismissed", settled_at: 10, told_at: 11 },
    ]);
    expect(after.wakes).toEqual([
      { report_id: "rpt_told", delivered_by: "await" },
    ]);
    expect(after.columns).not.toContain("notice_sent_at");
    expect(after.columns).toContain("told_at");
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    expect(after.keys).toEqual([]);
  });
});

describe("0057: F6b-2's report_with_operator reason becomes other (Follow-ups K)", () => {
  test("upgrading a 0056 database rewrites the retired reason on attempts and observations, keeps their free text and every other reason, and leaves the immutable event as it was", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 57,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'Goal', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at,
            kind, status)
          VALUES ('i-1', 'g-1', 't', 'Question?', 1, 'finding', 'completed_inconclusive')`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
            provider_id, model_id, status, started_at, end_at, end_verdict, end_reason,
            end_inconclusive_reason)
          VALUES ('a-op', 'i-1', 't', 'w', 'p', 'm', 'succeeded', 1, 5, 'inconclusive',
                  'Report rpt_1 waits for the operator.', 'report_with_operator'),
                 ('a-time', 'i-1', 't', 'w', 'p', 'm', 'succeeded', 2, 6, 'inconclusive',
                  'Ran out.', 'out_of_time'),
                 ('a-neg', 'i-1', 't', 'w', 'p', 'm', 'succeeded', 3, 7, 'negative',
                  'Nothing.', NULL)`;
        for (const [id, sequence, reason] of [
          ["o-op", 1, "report_with_operator"],
          ["o-time", 2, "rate_limited"],
        ] as const)
          yield* sql`INSERT INTO observations (id, sequence, record_format, target_id,
                intent_id, attempt_id, harness_session_id, worker_id, tested_claim,
                outcome, interpretation, limitations, untested_dimensions, recorded_at,
                setup, cases, inconclusive_reason)
              VALUES (${id}, ${sequence}, 'case_based', 't', 'i-1', 'a-op', 's', 'w',
                'claim', 'inconclusive', 'Report rpt_1 waits for the operator.', '[]',
                '[]', 35, 'setup', '[]', ${reason})`;
        yield* sql`INSERT INTO events (id, sequence, target_id, kind, payload,
            operation, subject_id, recorded_at)
          VALUES ('evt_000001', 1, 't', 'intent.attempt_ended',
                  '{"verdict":"inconclusive","inconclusiveReason":"report_with_operator"}',
                  'end_attempt', 'i-1', 5)`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        return {
          attempts: yield* sql<{
            id: string;
            end_reason: string | null;
            end_inconclusive_reason: string | null;
          }>`SELECT id, end_reason, end_inconclusive_reason FROM attempts
              ORDER BY started_at`,
          observations: yield* sql<{
            id: string;
            interpretation: string;
            inconclusive_reason: string | null;
          }>`SELECT id, interpretation, inconclusive_reason FROM observations
              ORDER BY sequence`,
          events: yield* sql<{ payload: string }>`SELECT payload FROM events`,
          integrity: yield* sql<{
            integrity_check: string;
          }>`PRAGMA integrity_check`,
          keys: yield* sql.unsafe("PRAGMA foreign_key_check"),
        };
      }),
    );
    expect(after.attempts).toEqual([
      {
        id: "a-op",
        end_reason: "Report rpt_1 waits for the operator.",
        end_inconclusive_reason: "other",
      },
      {
        id: "a-time",
        end_reason: "Ran out.",
        end_inconclusive_reason: "out_of_time",
      },
      { id: "a-neg", end_reason: "Nothing.", end_inconclusive_reason: null },
    ]);
    expect(after.observations).toEqual([
      {
        id: "o-op",
        interpretation: "Report rpt_1 waits for the operator.",
        inconclusive_reason: "other",
      },
      {
        id: "o-time",
        interpretation: "Report rpt_1 waits for the operator.",
        inconclusive_reason: "rate_limited",
      },
    ]);
    expect(after.events).toEqual([
      {
        payload:
          '{"verdict":"inconclusive","inconclusiveReason":"report_with_operator"}',
      },
    ]);
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    expect(after.keys).toEqual([]);
  });
});

describe("0058: what a check or a planner stage ran with (Follow-ups L, fuh R1-L3)", () => {
  test("upgrading a 0057 database adds a nullable permissions column to the three tables, leaves every row's value null, and checks what it may hold", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 58,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-1', 't', 'Goal', 1)`;
        yield* sql`INSERT INTO planner_rounds (id, goal_id, target_id, status,
            started_at_sequence, budget, started_at)
          VALUES ('r-1', 'g-1', 't', 'settled', 0, 5, 1)`;
        yield* sql`INSERT INTO round_stages (round_id, stage, kind, definition_id,
            brief, status, harness_session_id, harness_instance_id, started_at)
          VALUES ('r-1', 1, 'challenger', 'challenger', 'b', 'done', 's-1', 'pi', 1)`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const columns = (table: string) =>
          sql.unsafe<{ name: string; type: string; notnull: number }>(
            `PRAGMA table_info(${table})`,
          );
        const bad = yield* Effect.result(
          sql`UPDATE round_stages SET permissions = 'everything'
              WHERE round_id = 'r-1'`,
        );
        yield* sql`UPDATE round_stages SET permissions = 'reads'
            WHERE round_id = 'r-1'`;
        return {
          triage: (yield* columns("triage_runs")).find(
            (column) => column.name === "permissions",
          ),
          report: (yield* columns("report_runs")).find(
            (column) => column.name === "permissions",
          ),
          stage: (yield* columns("round_stages")).find(
            (column) => column.name === "permissions",
          ),
          bad: bad._tag,
          stages: yield* sql<{
            permissions: string | null;
          }>`SELECT permissions FROM round_stages`,
          integrity: yield* sql<{
            integrity_check: string;
          }>`PRAGMA integrity_check`,
          keys: yield* sql.unsafe("PRAGMA foreign_key_check"),
        };
      }),
    );
    for (const column of [after.triage, after.report, after.stage])
      expect(column).toMatchObject({ type: "TEXT", notnull: 0 });
    expect(after.bad).toBe("Failure");
    expect(after.stages).toEqual([{ permissions: "reads" }]);
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    expect(after.keys).toEqual([]);
  });
});

describe("0062: a goal's definition (round goaldef)", () => {
  test("upgrading a 0061 database: every goal already there ends on a finding and has no criteria and no basis; the checkbox holds 0 or 1 only", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 62,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g-run', 't', 'Running', 1)`;
        yield* sql`INSERT INTO goals (id, target_id, title, created_at, status,
            ended_at, ended_by, end_reason)
          VALUES ('g-met', 't', 'Met', 1, 'completed_met', 2, 'planner', 'done')`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const bad = yield* Effect.result(
          sql`UPDATE goals SET ends_on_finding = 2 WHERE id = 'g-run'`,
        );
        return {
          bad: bad._tag,
          goals: yield* sql<{
            id: string;
            ends_on_finding: number;
            positive_criterion: string | null;
            negative_criterion: string | null;
            end_basis: string | null;
          }>`SELECT id, ends_on_finding, positive_criterion, negative_criterion,
                    end_basis
               FROM goals ORDER BY id`,
          integrity: yield* sql<{
            integrity_check: string;
          }>`PRAGMA integrity_check`,
          keys: yield* sql.unsafe("PRAGMA foreign_key_check"),
        };
      }),
    );
    expect(after.bad).toBe("Failure");
    expect(after.goals).toEqual([
      {
        id: "g-met",
        ends_on_finding: 1,
        positive_criterion: null,
        negative_criterion: null,
        end_basis: null,
      },
      {
        id: "g-run",
        ends_on_finding: 1,
        positive_criterion: null,
        negative_criterion: null,
        end_basis: null,
      },
    ]);
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    expect(after.keys).toEqual([]);
  });
});

describe("0063: the order a goal's waiting intents start in (round intentorder)", () => {
  test("upgrading a 0062 database: no goal has an order and no intent a turn of its own; one list per goal, each naming a goal and a round that exist", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 63,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g', 't', 'Running', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at)
          VALUES ('i-1', 'g', 't', 'Is it single use?', 2)`;
        yield* sql`INSERT INTO planner_rounds (id, goal_id, target_id, write_fence,
            started_at, started_at_sequence, status, budget)
          VALUES ('r-1', 'g', 't', 0, 3, 0, 'running', 4)`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const save = (goalId: string, roundId: string) =>
          Effect.result(
            sql`INSERT INTO intent_orders (goal_id, intent_ids, reason, round_id, saved_at)
              VALUES (${goalId}, '["i-1"]', 'It decides the rest.', ${roundId}, 4)`,
          ).pipe(Effect.map((result) => result._tag));
        const orders = yield* sql`SELECT * FROM intent_orders`;
        return {
          orders,
          intents: yield* sql`SELECT id, status, turn_at FROM intents`,
          noGoal: yield* save("nope", "r-1"),
          noRound: yield* save("g", "nope"),
          first: yield* save("g", "r-1"),
          second: yield* save("g", "r-1"),
          integrity: yield* sql<{
            integrity_check: string;
          }>`PRAGMA integrity_check`,
          keys: yield* sql.unsafe("PRAGMA foreign_key_check"),
        };
      }),
    );
    expect(after.orders).toEqual([]);
    expect(after.intents).toEqual([
      { id: "i-1", status: "open", turn_at: null },
    ]);
    expect([after.noGoal, after.noRound, after.first, after.second]).toEqual([
      "Failure",
      "Failure",
      "Success",
      "Failure",
    ]);
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    expect(after.keys).toEqual([]);
  });
});

describe("0064: execution contexts (round contexts1)", () => {
  test("upgrading a 0063 database with assets, nodes and observations adds the three tables empty and changes nothing else; a context has one vantage, a relationship one way in, a withdrawal its reason", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 64,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const held = (sql: SqlClient.SqlClient) =>
      Effect.gen(function* () {
        const tables = [
          "assets",
          "surface_nodes",
          "surface_node_assets",
          "observations",
          "observation_nodes",
        ];
        return yield* Effect.forEach(
          tables,
          (table) => sql`SELECT * FROM ${sql(table)}`,
        );
      });
    const old = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g', 't', 'Running', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at)
          VALUES ('i', 'g', 't', 'Is it single use?', 2)`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
            provider_id, model_id, status, started_at)
          VALUES ('a', 'i', 't', 'w', 'p', 'm', 'running', 3)`;
        yield* sql`INSERT INTO observations (id, sequence, record_format, target_id,
            intent_id, attempt_id, harness_session_id, worker_id, tested_claim, outcome,
            interpretation, limitations, untested_dimensions, recorded_at, setup, cases)
          VALUES ('o', 1, 'case_based', 't', 'i', 'a', 's', 'w', 'It holds.', 'positive',
            'So.', '[]', '[]', 4, 'None.', '[]')`;
        yield* sql`INSERT INTO assets (id, target_id, kind, identity, host, port, scheme,
            method, path, first_seen_at)
          VALUES ('as', 't', 'host', 'h:80', 'h', 80, NULL, NULL, NULL, 4)`;
        yield* sql`INSERT INTO surface_nodes (id, target_id, parent_id, level, key,
            protocol, created_at)
          VALUES ('n', 't', NULL, 'host', 'h:80', NULL, 4)`;
        yield* sql`INSERT INTO surface_node_assets (asset_id, node_id) VALUES ('as', 'n')`;
        yield* sql`INSERT INTO observation_nodes (observation_id, node_id, relation,
            position, asset_id) VALUES ('o', 'n', 'tested', 0, 'as')`;
        return yield* held(sql);
      }),
    );
    const applied = await runChain(path, migrationLoader);
    expect(applied._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const tag = (write: Effect.Effect<unknown, unknown>) =>
          Effect.map(Effect.result(write), (result) => result._tag);
        const context = (
          id: string,
          more: {
            node?: string;
            behind?: string;
            kind?: string;
            address?: string;
          },
        ) =>
          tag(sql`INSERT INTO execution_contexts (id, target_id, kind, vantage_node_id,
                vantage_context_id, name, address, created_by_observation_id, created_at)
              VALUES (${id}, 't', ${more.kind ?? "internal_service"}, ${more.node ?? null},
                ${more.behind ?? null}, 'x', ${more.address ?? null}, 'o', 5)`);
        const way = (id: string, node: string | null, from: string | null) =>
          tag(sql`INSERT INTO context_relationships (id, target_id, kind, from_node_id,
                from_context_id, to_context_id, created_at)
              VALUES (${id}, 't', 'reaches', ${node}, ${from}, 'c1', 5)`);
        const empty = yield* Effect.forEach(
          [
            "execution_contexts",
            "context_relationships",
            "relationship_evidence",
          ],
          (table) => sql`SELECT * FROM ${sql(table)}`,
        );
        return {
          empty,
          same: yield* held(sql),
          contexts: [
            yield* context("c1", { node: "n", address: "1.1.1.1:80" }),
            yield* context("c2", { behind: "c1", address: "1.1.1.1:80" }),
            yield* context("unknown", { node: "n" }),
            yield* context("unknown-too", { node: "n" }),
          ],
          refused: [
            yield* context("none", {}),
            yield* context("both", { node: "n", behind: "c1" }),
            yield* context("twin", { node: "n", address: "1.1.1.1:80" }),
            yield* context("behind", { behind: "c1", address: "1.1.1.1:80" }),
            yield* context("files", {
              node: "n",
              kind: "file_server",
              address: "1.1.1.1:81",
            }),
            yield* context("nowhere", { node: "nope" }),
            yield* way("w0", null, null),
          ],
          ways: [
            yield* way("w1", "n", null),
            yield* way("w2", "n", null),
            yield* way("w3", null, "c2"),
            yield* way("w4", null, "c2"),
          ],
          evidence: [
            yield* tag(sql`INSERT INTO relationship_evidence (relationship_id,
                observation_id, position, shows) VALUES ('w1', 'o', 0, 'reached')`),
            yield* tag(sql`UPDATE relationship_evidence SET withdrawn_at = 6`),
            yield* tag(sql`DELETE FROM context_relationships WHERE id = 'w1'`),
          ],
          integrity: yield* sql<{
            integrity_check: string;
          }>`PRAGMA integrity_check`,
          keys: yield* sql.unsafe("PRAGMA foreign_key_check"),
        };
      }),
    );
    expect(after.empty).toEqual([[], [], []]);
    expect(after.same).toEqual(old);
    expect(old.every((rows) => rows.length === 1)).toBe(true);
    expect(after.contexts).toEqual(Array(4).fill("Success"));
    expect(after.refused).toEqual(Array(7).fill("Failure"));
    expect(after.ways).toEqual(["Success", "Failure", "Success", "Failure"]);
    expect(after.evidence).toEqual(["Success", "Failure", "Failure"]);
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    expect(after.keys).toEqual([]);
  });
});

describe("0065: what agents may do with a reached service (round contexts4)", () => {
  test("upgrading a 0064 database with a service and an open goal session adds an empty, append-only table and a null mark; a decision is the target's or a service's, and names a session exactly when the goal agent set it", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 65,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const kept = (sql: SqlClient.SqlClient) =>
      Effect.all([
        sql`SELECT * FROM execution_contexts`,
        sql`SELECT id, goal_id, harness_session_id, facts_revision FROM goal_sessions`,
      ]);
    const old = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g', 't', 'Running', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at)
          VALUES ('i', 'g', 't', 'Is it single use?', 2)`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
            provider_id, model_id, status, started_at)
          VALUES ('a', 'i', 't', 'w', 'p', 'm', 'running', 3)`;
        yield* sql`INSERT INTO observations (id, sequence, record_format, target_id,
            intent_id, attempt_id, harness_session_id, worker_id, tested_claim, outcome,
            interpretation, limitations, untested_dimensions, recorded_at, setup, cases)
          VALUES ('o', 1, 'case_based', 't', 'i', 'a', 's', 'w', 'It holds.', 'positive',
            'So.', '[]', '[]', 4, 'None.', '[]')`;
        yield* sql`INSERT INTO surface_nodes (id, target_id, parent_id, level, key,
            protocol, created_at)
          VALUES ('n', 't', NULL, 'host', 'h:80', NULL, 4)`;
        yield* sql`INSERT INTO execution_contexts (id, target_id, kind, vantage_node_id,
            name, address, created_by_observation_id, created_at)
          VALUES ('c', 't', 'internal_service', 'n', 'x', '1.1.1.1:80', 'o', 5)`;
        yield* sql`INSERT INTO goal_sessions (id, goal_id, target_id, harness_session_id,
            opened_at, last_active_at, facts_revision)
          VALUES ('gs', 'g', 't', 'ses', 5, 5, 2)`;
        return yield* kept(sql);
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const tag = (write: Effect.Effect<unknown, unknown>) =>
          Effect.map(Effect.result(write), (result) => result._tag);
        const set = (row: {
          context?: string;
          decision?: string;
          by?: string;
          goal?: string;
          session?: string;
          words?: string;
        }) =>
          tag(sql`INSERT INTO context_permissions (target_id, context_id, decision, set_by,
                goal_id, goal_session_id, operator_words, set_at)
              VALUES ('t', ${row.context ?? null}, ${row.decision ?? null},
                ${row.by ?? "operator"}, ${row.goal ?? null}, ${row.session ?? null},
                ${row.words ?? null}, 6)`);
        const empty = yield* sql`SELECT * FROM context_permissions`;
        const agent = {
          by: "goal_agent",
          goal: "g",
          session: "gs",
          words: "Read it.",
        };
        return {
          empty,
          same: yield* kept(sql),
          told: yield* sql`SELECT permissions_told FROM goal_sessions`,
          written: [
            yield* set({ decision: "excluded" }),
            yield* set({ context: "c", decision: "read_only", ...agent }),
            yield* set({ context: "c" }),
          ],
          refused: [
            yield* set({}),
            yield* set({ context: "nope", decision: "excluded" }),
            yield* set({ decision: "excluded", by: "goal_agent" }),
            yield* set({ decision: "excluded", ...agent, by: "operator" }),
            yield* set({ decision: "excluded", ...agent, session: "nope" }),
            yield* tag(
              sql`UPDATE context_permissions SET decision = 'read_only'`,
            ),
            yield* tag(sql`DELETE FROM context_permissions`),
          ],
          rows: yield* sql`SELECT id FROM context_permissions ORDER BY id`,
          integrity: yield* sql`PRAGMA integrity_check`,
          keys: yield* sql.unsafe("PRAGMA foreign_key_check"),
        };
      }),
    );
    expect(after.empty).toEqual([]);
    expect(after.same).toEqual(old);
    expect(after.told).toEqual([{ permissions_told: null }]);
    expect(after.written).toEqual(Array(3).fill("Success"));
    expect(after.refused).toEqual(Array(7).fill("Failure"));
    expect(after.rows).toHaveLength(3);
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    expect(after.keys).toEqual([]);
  });
});

describe("0066: read_only goes (round access1)", () => {
  test("on a 0065 database each target and service it still holds for gets a report_only row by whoever set it and as of then; every other row stays, and nothing else changes", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 66,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const rows = (sql: SqlClient.SqlClient) =>
      sql`SELECT * FROM context_permissions ORDER BY id`;
    const old = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g', 't', 'Running', 1)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at)
          VALUES ('i', 'g', 't', 'Is it single use?', 2)`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id,
            provider_id, model_id, status, started_at)
          VALUES ('a', 'i', 't', 'w', 'p', 'm', 'running', 3)`;
        yield* sql`INSERT INTO observations (id, sequence, record_format, target_id,
            intent_id, attempt_id, harness_session_id, worker_id, tested_claim, outcome,
            interpretation, limitations, untested_dimensions, recorded_at, setup, cases)
          VALUES ('o', 1, 'case_based', 't', 'i', 'a', 's', 'w', 'It holds.', 'positive',
            'So.', '[]', '[]', 4, 'None.', '[]')`;
        yield* sql`INSERT INTO surface_nodes (id, target_id, parent_id, level, key,
            protocol, created_at)
          VALUES ('n', 't', NULL, 'host', 'h:80', NULL, 4)`;
        for (const id of ["holds", "follows", "moved", "never"])
          yield* sql`INSERT INTO execution_contexts (id, target_id, kind, vantage_node_id,
              name, address, created_by_observation_id, created_at)
            VALUES (${id}, 't', 'internal_service', 'n', ${id}, NULL, 'o', 5)`;
        yield* sql`INSERT INTO goal_sessions (id, goal_id, target_id, harness_session_id,
            opened_at, last_active_at, facts_revision, permissions_told)
          VALUES ('gs', 'g', 't', 'ses', 5, 5, 2, 8)`;
        const set = (
          target: string,
          context: string | null,
          decision: string | null,
          at: number,
          words: string | null = null,
        ) =>
          sql`INSERT INTO context_permissions (target_id, context_id, decision, set_by,
                goal_id, goal_session_id, operator_words, set_at)
              VALUES (${target}, ${context}, ${decision},
                ${words === null ? "operator" : "goal_agent"},
                ${words === null ? null : "g"}, ${words === null ? null : "gs"},
                ${words}, ${at})`;
        yield* set("t", null, "excluded", 10);
        yield* set("t", null, "read_only", 11);
        yield* set("t", "holds", "read_only", 12, "Read it.");
        yield* set("t", "follows", "read_only", 13);
        yield* set("t", "follows", null, 14);
        yield* set("t", "moved", "read_only", 15);
        yield* set("t", "moved", "excluded", 16);
        // Another target, whose newest is no read_only.
        yield* set("u", null, "read_only", 17);
        yield* set("u", null, "report_only", 18);
        return {
          rows: yield* rows(sql),
          sessions: yield* sql`SELECT * FROM goal_sessions`,
        };
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    // Run again, it finds nothing to do.
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        return {
          rows: yield* rows(sql),
          sessions: yield* sql`SELECT * FROM goal_sessions`,
          update: yield* Effect.map(
            Effect.result(
              sql`UPDATE context_permissions SET decision = 'excluded'`,
            ),
            (result) => result._tag,
          ),
          integrity: yield* sql`PRAGMA integrity_check`,
          keys: yield* sql.unsafe("PRAGMA foreign_key_check"),
        };
      }),
    );
    expect<unknown>(after.rows.slice(0, old.rows.length)).toEqual(old.rows);
    expect<unknown>(after.rows.slice(old.rows.length)).toEqual([
      {
        id: 10,
        target_id: "t",
        context_id: null,
        decision: "report_only",
        set_by: "operator",
        goal_id: null,
        goal_session_id: null,
        operator_words: null,
        set_at: 11,
      },
      {
        id: 11,
        target_id: "t",
        context_id: "holds",
        decision: "report_only",
        set_by: "goal_agent",
        goal_id: "g",
        goal_session_id: "gs",
        operator_words: "Read it.",
        set_at: 12,
      },
    ]);
    // Told up to 8, it owes the session the new ones, by today's rule.
    expect(after.sessions).toEqual(old.sessions);
    expect(after.update).toBe("Failure");
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    expect(after.keys).toEqual([]);
  });
});

describe("0067: the fallback main agent (round fallback1)", () => {
  test("on a 0066 database every stage and round is kept, column for column, and reads as one with no fallback and no stop; a fallback stage goes in, a kind bit does not know stays out", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 67,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const old = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g', 't', 'Running', 1)`;
        yield* sql`INSERT INTO planner_rounds (id, goal_id, target_id, status, write_fence,
            started_at_sequence, budget, disposition, disposition_rationale, started_at)
          VALUES ('r', 'g', 't', 'settled', 0, 0, 5, 'waiting', 'For the worker.', 2)`;
        const stage = (at: number, kind: string, permissions: string | null) =>
          sql`INSERT INTO round_stages (round_id, stage, kind, definition_id, brief,
              pill_harness, pill_model, pill_thinking, status, failure,
              harness_session_id, harness_instance_id, provider_id, model_id, thinking,
              message, given_drafts, given_suggestions, started_at, ended_at, permissions)
            VALUES ('r', ${at}, ${kind}, ${`${kind}-agent`}, 'b', 'h', 'm', 'high', 'done',
              'f', ${`ses-${String(at)}`}, 'i', 'p', 'mm', 'low', 'msg', ${at}, 2, 3, 4,
              ${permissions})`;
        yield* stage(0, "butler", "reads");
        yield* stage(1, "challenger", null);
        yield* stage(2, "main", "full");
        return {
          stages: yield* sql`SELECT * FROM round_stages ORDER BY stage`,
          rounds: yield* sql`SELECT * FROM planner_rounds`,
        };
      }),
    );
    expect(old.stages).toHaveLength(3);
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const read = {
          stages: yield* sql`SELECT * FROM round_stages ORDER BY stage`,
          rounds: yield* sql`SELECT * FROM planner_rounds`,
        };
        const add = (kind: string, at: number) =>
          Effect.map(
            Effect.result(sql`INSERT INTO round_stages (round_id, stage, kind,
                definition_id, brief) VALUES ('r', ${at}, ${kind}, 'main-agent', '')`),
            (result) => result._tag,
          );
        return {
          ...read,
          evaluator: yield* add("evaluator", 3),
          fallback: yield* add("fallback", 5),
          other: yield* add("spare", 4),
          integrity: yield* sql`PRAGMA integrity_check`,
          keys: yield* sql.unsafe("PRAGMA foreign_key_check"),
        };
      }),
    );
    expect<unknown>(after.stages).toEqual(
      old.stages.map((row) => ({
        ...(row as object),
        safety_stops: "[]",
        recorded_end: null,
        checked: null,
      })),
    );
    expect<unknown>(after.rounds).toEqual(
      old.rounds.map((row) => ({
        ...(row as object),
        not_checked: 0,
        stopped: null,
        // 0070's, applied after it.
        pause_agent: null,
        pause_constraint_id: null,
      })),
    );
    expect([after.evaluator, after.fallback, after.other]).toEqual([
      "Success",
      "Success",
      "Failure",
    ]);
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    expect(after.keys).toEqual([]);
  });
});

describe("0068: the main agent evaluator's role (round fallback1)", () => {
  test("upgrading a 0067 database keeps every agent record as it was, and takes a main_evaluator definition it refused before", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 68,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const records = (sql: SqlClient.SqlClient) =>
      sql<
        Record<string, unknown>
      >`SELECT * FROM agent_records ORDER BY target_id, name`;
    const insert = (sql: SqlClient.SqlClient, name: string, role: string) =>
      Effect.map(
        Effect.exit(
          sql`INSERT INTO agent_records (target_id, name, role, description, body, file,
                loaded_at, first_seen_at)
              VALUES ('t', ${name}, ${role}, 'D', 'B', ${`${name}.md`}, 1, 1)`,
        ),
        (exit) => exit._tag,
      );
    const old = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO agent_records (target_id, name, role, description, body,
              file, file_text, text_hash, loaded_at, first_seen_at, mark, state,
              claimed_by, seeded_revision)
            VALUES ('t', 'butler', 'butler', 'Tidies', 'BODY', 'butler.md', 'TEXT',
                    'hash', 5, 4, 'new', 'claimed_twice', '["b.md"]', 'rev-2')`;
        const evaluator = yield* insert(
          sql,
          "main-agent-evaluator",
          "main_evaluator",
        );
        return { rows: yield* records(sql), evaluator };
      }),
    );
    expect(old.evaluator).toBe("Failure");
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const rows = yield* records(sql);
        const evaluator = yield* insert(
          sql,
          "main-agent-evaluator",
          "main_evaluator",
        );
        const unknown = yield* insert(sql, "stranger", "stranger");
        return { rows, evaluator, unknown };
      }),
    );
    expect(after.rows).toEqual(old.rows);
    expect(after.evaluator).toBe("Success");
    expect(after.unknown).toBe("Failure");
  });
});

describe("0069: facts and constraints saved from a goal chat (round savepause1)", () => {
  test("on a 0068 database every fact and constraint is kept, column for column, with no chat of its own; one with a chat needs the words, and words need a chat", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 69,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const read = (sql: SqlClient.SqlClient) =>
      Effect.all([
        sql`SELECT * FROM facts ORDER BY id`,
        sql`SELECT * FROM constraints ORDER BY id`,
      ]);
    const old = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, created_at)
          VALUES ('g', 't', 'Running', 1)`;
        yield* sql`INSERT INTO goal_sessions (id, goal_id, target_id, harness_session_id,
            opened_at, last_active_at)
          VALUES ('gs', 'g', 't', 'ses', 5, 5)`;
        yield* sql`INSERT INTO facts (id, target_id, body, status, created_by, created_at,
            decided_at) VALUES ('f', 't', 'B.', 'approved', 'operator', 2, 2)`;
        yield* sql`INSERT INTO constraints (id, target_id, kind, rule, why, status,
            created_by, decided_by, created_at, decided_at)
          VALUES ('c', 't', 'policy', 'R.', 'W.', 'approved', 'operator', 'operator', 3, 3)`;
        return yield* read(sql);
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const rows = yield* read(sql);
        const add = (
          id: string,
          session: string | null,
          words: string | null,
        ) =>
          Effect.map(
            Effect.result(sql`INSERT INTO facts (id, target_id, body, status, created_by,
                created_at, goal_id, goal_session_id, operator_words)
              VALUES (${id}, 't', 'B.', 'approved', 'operator', 2, 'g', ${session},
                ${words})`),
            (result) => result._tag,
          );
        return {
          rows,
          both: yield* add("f1", "gs", "said"),
          wordless: yield* add("f2", "gs", null),
          chatless: yield* add("f3", null, "said"),
          integrity: yield* sql`PRAGMA integrity_check`,
          keys: yield* sql.unsafe("PRAGMA foreign_key_check"),
        };
      }),
    );
    expect<unknown>(after.rows).toEqual(
      old.map((rows) =>
        rows.map((row) => ({
          ...(row as object),
          goal_session_id: null,
          operator_words: null,
        })),
      ),
    );
    expect([after.both, after.wordless, after.chatless]).toEqual([
      "Success",
      "Failure",
      "Failure",
    ]);
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    expect(after.keys).toEqual([]);
  });
});

describe("0070: who paused a goal, and why (round savepause1)", () => {
  test("on a 0069 database every round is kept with no pause of its own, a paused goal that had started becomes the operator's pause since then, and one that never started or runs has none; one pause a goal is open", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 70,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const old = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO goals (id, target_id, title, status, created_at, started_at,
            status_changed_at)
          VALUES ('g-paused', 't', 'Paused', 'paused', 1, 2, 7),
            ('g-new', 't', 'Never started', 'paused', 1, NULL, NULL),
            ('g-running', 't', 'Running', 'running', 1, 2, 2)`;
        yield* sql`INSERT INTO planner_rounds (id, goal_id, target_id, status, write_fence,
            started_at_sequence, budget, started_at, ended_at, disposition,
            disposition_rationale)
          VALUES ('r', 'g-running', 't', 'settled', 1, 0, 5, 3, 4, 'waiting', 'Later.')`;
        return yield* sql`SELECT * FROM planner_rounds`;
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const rounds = yield* sql`SELECT * FROM planner_rounds`;
        const pauses =
          yield* sql`SELECT goal_id, number, paused_at, paused_by, round_id, agent,
              reason, resumed_at FROM goal_pauses`;
        const add = (
          number: number,
          by: string,
          agent: string | null,
          reason: string | null,
        ) =>
          Effect.map(
            Effect.result(sql`INSERT INTO goal_pauses (goal_id, number, paused_at,
                paused_by, round_id, agent, reason)
              VALUES ('g-running', ${number}, 9, ${by},
                ${by === "planner" ? "r" : null}, ${agent}, ${reason})`),
            (result) => result._tag,
          );
        return {
          rounds,
          pauses,
          wordless: yield* add(1, "planner", "main", null),
          nobody: yield* add(1, "planner", null, "R."),
          operators: yield* add(1, "operator", null, "R."),
          whole: yield* add(1, "planner", "main", "R."),
          second: yield* add(2, "operator", null, null),
          integrity: yield* sql`PRAGMA integrity_check`,
          keys: yield* sql.unsafe("PRAGMA foreign_key_check"),
        };
      }),
    );
    expect<unknown>(after.rounds).toEqual(
      old.map((row) => ({
        ...(row as object),
        pause_agent: null,
        pause_constraint_id: null,
      })),
    );
    expect<unknown>(after.pauses).toEqual([
      {
        goal_id: "g-paused",
        number: 1,
        paused_at: 7,
        paused_by: "operator",
        round_id: null,
        agent: null,
        reason: null,
        resumed_at: null,
      },
    ]);
    expect([
      after.wordless,
      after.nobody,
      after.operators,
      after.whole,
      after.second,
    ]).toEqual(["Failure", "Failure", "Failure", "Success", "Failure"]);
    expect<unknown>(after.integrity).toEqual([{ integrity_check: "ok" }]);
    expect(after.keys).toEqual([]);
  });
});

describe("0071: YOLO mode (round yolo1)", () => {
  test("on a 0070 database every check and every pause is kept as it was, no goal is in YOLO, nothing is unchecked, and an answer is the operator's; bit may pause a goal and check once more, and one YOLO a goal is on", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 71,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const read = (sql: SqlClient.SqlClient) =>
      Effect.gen(function* () {
        return {
          triage: yield* sql<
            Record<string, unknown>
          >`SELECT * FROM triage_runs ORDER BY id`,
          report: yield* sql<
            Record<string, unknown>
          >`SELECT * FROM report_runs ORDER BY id`,
          pauses: yield* sql<
            Record<string, unknown>
          >`SELECT * FROM goal_pauses ORDER BY number`,
        };
      });
    const old = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`PRAGMA foreign_keys = OFF`;
        yield* sql`INSERT INTO goals (id, target_id, title, status, created_at, started_at,
            status_changed_at) VALUES ('g', 't', 'G', 'paused', 1, 2, 7)`;
        yield* sql`INSERT INTO planner_rounds (id, goal_id, target_id, status, write_fence,
            started_at_sequence, budget, started_at, ended_at, disposition,
            disposition_rationale)
          VALUES ('r', 'g', 't', 'settled', 1, 0, 5, 3, 4, 'waiting', 'Later.')`;
        yield* sql`INSERT INTO goal_pauses (goal_id, number, paused_at, paused_by, round_id,
            agent, reason, constraint_id, constraint_rule, resumed_at)
          VALUES ('g', 1, 5, 'planner', 'r', 'main', 'Lab gone.', 'con_1', 'Pause it', 6),
            ('g', 2, 7, 'operator', NULL, NULL, NULL, NULL, NULL, NULL)`;
        yield* sql`INSERT INTO planner_questions (id, goal_id, target_id, number, round_id,
            stage, caller_scope, operation_id, question, why, state, asked_at)
          VALUES ('q', 'g', 't', 1, 'r', 1, 's', 'o', 'Which?', 'W', 'answered', 3)`;
        yield* sql`INSERT INTO planner_question_answers (id, question_id, answer,
            caller_scope, operation_id, answered_at) VALUES ('a', 'q', 'This', 's', 'o', 4)`;
        yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at)
          VALUES ('i', 'g', 't', 'Q', 1)`;
        yield* sql`INSERT INTO observation_triage (id, target_id, intent_id, attempt_id,
            operation_key, operation_id, caller_scope, harness_session_id, worker_id,
            request_hash, claim_key, tested_claim, result_line, input, requests, status,
            cause, observation_id, created_at, updated_at)
          VALUES ('tri', 't', 'i', 'att', 'k', 'o', 's', 'h', 'w', 'x', 'c', 'T', 'R', '{}',
            '[]', 'pending', 'timed_out', 'obs', 1, 1)`;
        yield* sql`INSERT INTO triage_runs (id, triage_id, target_id, number, trigger,
            definition_id, harness_session_id, harness_instance_id, provider_id, model_id,
            model, thinking, started_at, ended_at, verdict, cause, reason, driver,
            permissions)
          VALUES ('run', 'tri', 't', 1, 'operator', 'd', 'h', 'pi', 'p', 'm', 'pm', 'low', 2,
            3, 'couldnt_check', 'timed_out', 'Slow.', 'pi', 'reads')`;
        yield* sql`INSERT INTO report_submissions (id, target_id, goal_id, intent_id,
            attempt_id, session_attempt_id, operation_key, operation_id, caller_scope,
            request_hash, claim, impact, limitations, marker_results, cited_requests, body,
            proof_files, snapshot_folder, state, failure, created_at, updated_at)
          VALUES ('rep', 't', 'g', 'i', 'att', 'att', 'k', 'o', 's', 'x', 'C', '', '', '[]',
            '[]', '', '[]', '/x', 'review_failed', 'No proxy.', 1, 1)`;
        yield* sql`INSERT INTO report_runs (id, report_id, target_id, stage, number, trigger,
            definition_id, harness_session_id, harness_instance_id, driver, provider_id,
            model_id, model, thinking, started_at, ended_at, verdict, cause, reason,
            permissions)
          VALUES ('rr', 'rep', 't', 'review', 1, 'submit', 'd', 'h', 'cc', 'claude-code', 'p',
            'm', 'pm', 'high', 2, 3, NULL, 'failed', 'Gone.', 'full')`;
        return yield* read(sql);
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const kept = yield* read(sql);
        const tag = (statement: Effect.Effect<unknown, unknown>) =>
          Effect.map(Effect.result(statement), (result) => result._tag);
        const turnOn = (number: number) =>
          tag(sql`INSERT INTO goal_yolo (goal_id, number, turned_on_at, turned_on_by)
            VALUES ('g', ${number}, 9, 'switch')`);
        const pause = (number: number, agent: string | null, reason: string) =>
          tag(sql`INSERT INTO goal_pauses (goal_id, number, paused_at, paused_by, round_id,
              agent, reason, resumed_at)
            VALUES ('g', ${number}, 9, 'bit', 'r', ${agent}, ${reason}, 10)`);
        return {
          kept,
          yolo: yield* sql`SELECT * FROM goal_yolo`,
          answer:
            yield* sql`SELECT agent, round_id FROM planner_question_answers`,
          unchecked: yield* sql`SELECT unchecked_at FROM observation_triage
            UNION ALL SELECT unchecked_at FROM report_submissions`,
          on: [yield* turnOn(1), yield* turnOn(2)],
          bitPauses: [
            yield* pause(3, null, "R."),
            yield* pause(4, "main", "R."),
          ],
          retries: [
            yield* tag(sql`INSERT INTO triage_runs (id, triage_id, target_id, number, trigger,
                started_at) VALUES ('run2', 'tri', 't', 2, 'yolo', 4)`),
            yield* tag(sql`INSERT INTO report_runs (id, report_id, target_id, stage, number,
                trigger, started_at) VALUES ('rr2', 'rep', 't', 'review', 2, 'yolo', 4)`),
          ],
          integrity: yield* sql`PRAGMA integrity_check`,
        };
      }),
    );
    expect(after.kept).toEqual(old);
    expect(after.yolo).toEqual([]);
    expect<unknown>(after.answer).toEqual([{ agent: null, round_id: null }]);
    expect<unknown>(after.unchecked).toEqual([
      { unchecked_at: null },
      { unchecked_at: null },
    ]);
    expect(after.on).toEqual(["Success", "Failure"]);
    expect(after.bitPauses).toEqual(["Success", "Failure"]);
    expect(after.retries).toEqual(["Success", "Success"]);
    expect<unknown>(after.integrity).toEqual([{ integrity_check: "ok" }]);
  });
});

describe("0072: what was found of a worker's run (round workerfb1)", () => {
  test("on a 0071 database every attempt keeps its row, with no stop and no check; the agent records stay and take the new role; a check's run is numbered once", async () => {
    const path = newDatabasePath();
    const before = Object.fromEntries(
      Object.entries(MIGRATIONS).filter(
        ([key]) => Number(key.slice(0, 4)) < 72,
      ),
    );
    expect((await runChain(path, SqliteMigrator.fromRecord(before)))._tag).toBe(
      "Success",
    );
    const read = (sql: SqlClient.SqlClient) =>
      Effect.gen(function* () {
        return {
          attempts: yield* sql<
            Record<string, unknown>
          >`SELECT * FROM attempts ORDER BY id`,
          records: yield* sql<
            Record<string, unknown>
          >`SELECT * FROM agent_records ORDER BY name`,
        };
      });
    const old = await withSql(path, (sql) =>
      Effect.gen(function* () {
        yield* sql`PRAGMA foreign_keys = OFF`;
        yield* sql`INSERT INTO attempts (id, intent_id, target_id, worker_id, provider_id,
            model_id, status, started_at, ended_at, end_at, end_verdict, end_reason)
          VALUES ('att', 'i', 't', 'w', 'p', 'm', 'completed', 1, 5, 4, 'negative', 'No.')`;
        yield* sql`INSERT INTO agent_records (target_id, name, role, description, body, file,
            file_text, text_hash, loaded_at, first_seen_at)
          VALUES ('t', 'main-agent-evaluator', 'main_evaluator', 'D', 'B',
            'main-agent-evaluator.md', 'x', 'h', 3, 2)`;
        return yield* read(sql);
      }),
    );
    expect((await runChain(path, migrationLoader))._tag).toBe("Success");
    const after = await withSql(path, (sql) =>
      Effect.gen(function* () {
        const kept = yield* read(sql);
        const tag = (statement: Effect.Effect<unknown, unknown>) =>
          Effect.map(Effect.result(statement), (result) => result._tag);
        const check = (id: string, attempt: string, number: number) =>
          tag(sql`INSERT INTO attempt_checks (id, target_id, attempt_id, number,
              definition_id, harness_session_id, harness_instance_id, provider_id, model_id,
              started_at)
            VALUES (${id}, 't', ${attempt}, ${number}, 'worker-evaluator', 'h', 'pi', 'p',
              'm', 6)`);
        const role = (name: string, value: string) =>
          tag(sql`INSERT INTO agent_records (target_id, name, role, description, body, file,
              loaded_at, first_seen_at)
            VALUES ('t', ${name}, ${value}, 'D', 'B', ${`${name}.md`}, 3, 2)`);
        yield* sql`PRAGMA foreign_keys = ON`;
        return {
          kept,
          checks: [
            yield* check("c1", "att", 1),
            yield* check("c2", "att", 2),
            // The same number again, none at all, and an attempt nobody has.
            yield* check("c3", "att", 2),
            yield* check("c4", "att", 0),
            yield* check("c5", "gone", 1),
          ],
          roles: [
            yield* role("worker-evaluator", "worker_evaluator"),
            yield* role("other", "scanner"),
          ],
          integrity: yield* sql`PRAGMA integrity_check`,
        };
      }),
    );
    expect(after.kept.attempts).toEqual(
      old.attempts.map((row) => ({
        ...row,
        safety_stops: "[]",
        checked: null,
      })),
    );
    expect(after.kept.records).toEqual(old.records);
    expect(after.checks).toEqual([
      "Success",
      "Success",
      "Failure",
      "Failure",
      "Failure",
    ]);
    expect(after.roles).toEqual(["Success", "Failure"]);
    expect<unknown>(after.integrity).toEqual([{ integrity_check: "ok" }]);
  });
});
