/**
 * Schema migrations, run by `effect/sql`'s migrator (DECISIONS.md §3 "migrations").
 *
 * # This file was collapsed to a baseline once, and must never be again
 *
 * `MIGRATIONS` held 31 entries and 37 `ALTER TABLE`s, almost all of it the shape of a
 * chain that had grown append-only against development databases. **This application has
 * never been deployed and holds no production data**, so on the operator's decision the
 * chain was replaced by a single entry that creates today's schema directly. The schema
 * is byte-for-byte what the 31 entries produced; `migrations.test.ts` holds the committed
 * dump that proves it.
 *
 * **That reset was a one-off, justified only by there being nothing deployed.** It is not
 * a precedent. `AGENTS.md`'s rule governs everything from here: *append, never edit an
 * applied one*. Entry two of this chain is the first real migration, and the moment any
 * database outside this repository has run this baseline, editing it becomes the same
 * mistake collapsing it was permitted to fix.
 *
 * The cost of breaking that rule is not hypothetical — it is why `0031` existed. `0014`
 * was inserted into the *middle* of the old list after databases had already recorded
 * id 14 as something else; the migrator skips every entry at or below the highest applied
 * id, so on those databases `0014` never ran and `attempts` never got
 * `harness_instance_id`. Nothing noticed until a route selected the column months later
 * and answered `500` while startup reconciliation logged `query failed` on every target.
 * The remedy was a forward repair migration, because there is no `down` and no `redo`.
 * **Append with an id above every key here, and never renumber.**
 *
 * # What the migrator gives us, verified against the installed 4.0.5 and the driver
 *
 * Each migration is an Effect keyed `<id>_<name>` in {@link MIGRATIONS}. They are
 * **static imports in a literal record**, not a filesystem scan: `Migrator.fromRecord`
 * (`effect/src/sql/Migrator.ts:410-423`) sorts them by id and the bundler sees every one
 * of them, so `bun build` cannot drop a migration the way a glob loader would.
 *
 * - A journal table, `effect_sql_migrations (migration_id, name, created_at)`, created
 *   on demand.
 * - **Pending-only application.** It reads the highest applied `migration_id` and skips
 *   everything at or below it, so a repeated startup re-runs nothing. An `ALTER TABLE`
 *   that would fail on a second run therefore does not get a second run.
 * - **Transactional failure.** The whole run — journal inserts and migration bodies
 *   alike — happens inside one `sql.withTransaction` (`Migrator.ts:321`), and SQLite
 *   makes DDL transactional, so a migration that throws leaves neither its schema change
 *   nor its journal row behind.
 *
 * What it does **not** give us, stated plainly: there is no `down`, no `redo` and no
 * `undo`. `MigratorOptions` has a loader and nothing else, and `ResolvedMigration` is
 * `[id, name, load]` with a single effect — there is no reverse direction anywhere in
 * the module. Nor is one being built here. The way to retract a migration is a new
 * forward migration that corrects it; the way to check a chain still builds from nothing
 * is to replay it into a throwaway file, which `migrations.test.ts` does.
 *
 * A second honest note: a failing migration arrives as a **defect**, not a typed error.
 * `Migrator.runMigration` wraps the body in `Effect.die(new MigrationError(...))`
 * (`Migrator.ts:221-233`), so a caller that only handles the error channel will see the
 * fiber die. {@link migrate} converts that back into a typed {@link DatabaseError}.
 *
 * **Migration ids are not contract versions.** This chain numbers schema changes. The
 * observation contract is at version 1 and has never been published
 * (`packages/contracts/src/observation.ts` `OBSERVATION_CONTRACT_VERSION`); the length of
 * this chain implies nothing about a release history, which is also why an observation's
 * two shapes are named `case_based` and `summary` — record *formats* of one contract —
 * rather than numbered.
 */
import { SqliteMigrator } from "@effect/sql-sqlite-bun";
import { Cause, Effect } from "effect";
import { SqlClient, type SqlError } from "effect/sql";

import { DatabaseError, asDatabaseError } from "./sql";

/**
 * Runs statements in order, leaving the driver's `SqlError` in the error channel.
 *
 * It is deliberately not `orDie`'d. `Migrator.runMigration` catches a *typed* failure
 * and replaces it with `MigrationError{ kind: "Failed", message: 'Migration "2_x"
 * failed' }` (`effect/src/sql/Migrator.ts:221-233`); a migration that dies instead
 * bypasses that and reports only SQLite's own message, with no indication of which
 * migration produced it.
 */
const statements = (
  ...sql: ReadonlyArray<string>
): Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const client = yield* SqlClient.SqlClient;
    for (const statement of sql) {
      yield* client.unsafe(statement);
    }
  });

/**
 * ## The graph: goals, intents, attempts, observations
 *
 * ### `goals` — an objective with a lifecycle
 *
 * - **`name`** is the short label a list row shows. The objective is not a second column:
 *   it is `description`, which holds the text a goal was created with, and a separate
 *   field for the same thing would be a schema that disagrees with itself the first time
 *   the two differ. `NOT NULL DEFAULT ''` — an empty name means none was given, which is
 *   a statement about the operator and not a missing value.
 * - **`status`** is `active`, `met` or `abandoned`.
 * - **`ended_at`, `ended_by`, `end_reason`** are the record of an ending: when, by whom
 *   (`planner` or `operator`) and why. All three are nullable and are null exactly while
 *   the goal is `active`. They are not defaulted to a placeholder because a placeholder
 *   ("unknown", `0`) would read as a recorded ending of an open goal; null is the honest
 *   absence. `end_reason` may be the empty string for a goal ended with no reason, which
 *   is a different fact from null.
 *
 * **No `CHECK` on any of the status vocabularies in this file**, and that is a decision
 * rather than an omission: the contract owns the set (`contracts/goal.ts`,
 * `contracts/intent.ts`, and the store for a planner round), every read decodes through
 * it, and a stored value outside it surfaces as a `StoredRowError` naming the row rather
 * than as an `INSERT` failing for a reason the writer cannot see. The `CHECK`s that *are*
 * here are the ones no decoder could enforce — pairings between columns, and vocabularies
 * a confused handler could otherwise write past.
 *
 * ### `intents` — a direction, with provenance, a lifecycle and a claim
 *
 * - **`addresses_dimension`** is which earlier untested dimension this intent takes on,
 *   and it buys three things (DECISIONS.md §17, "one derivation, not a stored flag"). The
 *   briefing state `scheduled` becomes *derivable* — a later round can tell "nobody has
 *   looked at this" from "work is out for this" — rather than being a flag somebody has
 *   to remember to clear. Duplicate-intent detection becomes a join rather than the prose
 *   matching §4 warns against. And it is the recorded lineage that lets the write
 *   boundary relax its same-intent rule to *same goal, when the caller's own intent
 *   declares that dimension*, so a planner can answer a dimension with a new intent.
 *   `NULL` is the ordinary case and means only that the intent did not say; it is never
 *   "this intent addresses nothing".
 *
 *   It is a **forward reference**: `observation_dimensions` is created further down this
 *   same baseline, below `observations`, which references `intents`. SQLite resolves a
 *   foreign key at DML time rather than at `CREATE TABLE`, so the cycle is legal and the
 *   constraint is live — `migrations.test.ts` proves it by having an unknown dimension id
 *   refused.
 * - **`status`** is `proposed`, `open`, `claimed`, `answered` or `abandoned`, defaulting
 *   to `open`. `proposed` is in the vocabulary and nothing writes it yet; it is reserved
 *   for a planner.
 * - **`claimed_by_attempt_id`** names the attempt holding the claim while `status` is
 *   `claimed`, and is null otherwise. It is deliberately **not** a foreign key: the claim
 *   is taken before the attempt row is written (so a refused run leaves no attempt to
 *   point at), and a reference that had to exist first would force the order the other way
 *   round. It exists so a second claim can be refused *by name*.
 * - **`suggested_instance_id`, `suggested_model`, `suggested_model_options`** are
 *   **advisory**: a suggestion for how to run this intent, nothing more. Nothing is ever
 *   pinned to them. `attempts` remains the only provenance record — it stores the
 *   instance, model and options a run actually carried, and a suggestion that was ignored,
 *   overridden or unresolvable leaves no trace there, which is correct. A reader asking
 *   "what ran this?" must read the attempt and never these columns. Null means *no
 *   suggestion*, which differs from a suggestion of an empty option list.
 *
 * `target_id` is carried on `intents` and `attempts` rather than reached through the goal
 * because every authority check compares the caller's target with the row's, and a check
 * that had to join to do that would be a check that reads two tables to answer "is this
 * yours".
 *
 * ### `attempts` — one run, its provenance, and its write authority
 *
 * - **`write_fence`** is the attempt's write authority epoch. A credential is issued
 *   against the value the attempt had at the time, and a write presenting a superseded
 *   fence is refused. Recovery bumps it, which is what makes "the old authority is
 *   revoked" a durable fact rather than an in-memory one that a restart forgets.
 * - **`recovery_disposition` and `recovered_at`** say *how* an attempt reached its status
 *   when reconciliation decided it, as opposed to the worker's own settlement. Null means
 *   reconciliation never touched it.
 * - **`replaces_attempt_id`** points at the attempt a replacement was opened for. Work is
 *   never resumed under an abandoned attempt's identity, so the link has to live
 *   somewhere; this is it.
 * - **`harness_instance_id`** is which configured harness ran it. `provider_id` and
 *   `model_id` describe the *model* — `openai` and `gpt-5.6-luna`, as Pi names them — and
 *   never said which harness drove it, which a row holding `anthropic` / `claude-sonnet-5`
 *   cannot distinguish because more than one harness can route Anthropic models. The instance is the identity everything
 *   routes by (`harness/identity.ts`). An attempt is pinned to it the moment it starts;
 *   changing harness is a new attempt, not a retarget, which is why nothing updates it.
 *
 *   **The driver is deliberately not a column.** It is derivable from the instance in the
 *   process's current configuration, and a stored copy would be a second version of the
 *   same fact, free to disagree with the first after an operator reconfigures. The cost is
 *   stated rather than hidden: an attempt whose instance this process does not configure
 *   has no derivable driver, and `recovery/harnessStatus.ts` answers "we cannot tell"
 *   there instead of asking the wrong harness.
 *
 *   Nullable, because a row may predate instances; `NULL` reads as unknown, not as a
 *   default. The index is partial so an installation that never records an instance pays
 *   nothing for it, and serves the one query that wants it — "what did this instance run",
 *   which is how a quota or rate-limit sweep finds its attempts.
 * - **`model_options`** is what was chosen *of* that model: the canonical JSON of the
 *   selections the run actually carried — `[{"id":"effort","value":"high"}]` — sorted by
 *   id so two identical choices are byte-identical and comparable. Reasoning depth changes
 *   what a run does, so "the same prompt at a different effort" is a plausible explanation
 *   for two attempts disagreeing, and this is what lets anyone check it.
 *
 *   Not a side table: the ids are the *harness's* (`effort` on Claude Code,
 *   `thinkingLevel` on Pi, and whatever a third brings), so a schema that named them would have to
 *   change with every harness release, and nothing here queries by one. **What was
 *   dispatched, never what the picker displayed** — a descriptor's default is shown to an
 *   operator and deliberately not sent (`@bit/contracts`'s `modelOption.ts`, rule 3), so a
 *   row reading `effort: medium` because that is the catalogue default would be a
 *   fabricated answer to a question nobody asked. `NULL` is the honest value for "the
 *   operator set nothing, and the harness applied its own default", which is also the
 *   common case. No index: the column is read off a row somebody already found.
 *
 * ### `observations` — a record in one of two formats, with the pairing enforced
 *
 * An observation is `case_based` (a setup plus several cases, each with its own actors and
 * actions) or `summary` (one prose record of conditions and behaviour). Both are formats
 * of contract version 1; neither supersedes the other, and `record_format` holds the
 * format name rather than a version number.
 *
 * **The `CHECK` is the point of the shape.** The summary columns have to be nullable (a
 * case-based row has no singular `conditions`), the case columns have to be nullable too
 * (a summary row has no `cases`), and nothing but a `CHECK` stops a row claiming to be
 * both or neither. SQLite can only add or replace one by rebuilding a table, so getting it
 * right here is worth more than it looks.
 *
 * `untested_dimensions` stays `NOT NULL` and holds the JSON array as the worker submitted
 * it, even though the dimensions are also rows in `observation_dimensions`. It is the
 * submission, not the derived state; the rows are what anything reads by.
 *
 * ### `command_receipts` and `sequence_cursor`
 *
 * A receipt deduplicates one command: `caller_scope` is *whose authority wrote this*, and
 * the key is what a retry presents. `sequence_cursor` is this file's own set of counters,
 * allocated inside the writing transaction — `observations` and `events` each have one,
 * and both are per target because the file is per target.
 */
const graph = [
  `CREATE TABLE goals (
    id TEXT PRIMARY KEY,
    target_id TEXT NOT NULL,
    description TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    ended_at INTEGER,
    ended_by TEXT,
    end_reason TEXT
  )`,
  // The one question a goal list asks: "this target's goals, by state". A goal table is
  // small and the index is cheap; it is here so that "active goals of a target", which a
  // dispatcher asks on every wake-up, never becomes a scan of every goal ever created.
  `CREATE INDEX goals_target_status_idx ON goals(target_id, status)`,
  `CREATE TABLE intents (
    id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES goals(id),
    target_id TEXT NOT NULL,
    question TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    addresses_dimension TEXT REFERENCES observation_dimensions(id),
    status TEXT NOT NULL DEFAULT 'open',
    claimed_by_attempt_id TEXT,
    suggested_instance_id TEXT,
    suggested_model TEXT,
    suggested_model_options TEXT
  )`,
  `CREATE INDEX intents_goal_idx ON intents(goal_id)`,
  `CREATE INDEX intents_addresses_dimension_idx ON intents(addresses_dimension)`,
  // "This goal's intents, by state", and, for a dispatcher, "what is open under it".
  `CREATE INDEX intents_goal_status_idx ON intents(goal_id, status)`,
  `CREATE TABLE attempts (
    id TEXT PRIMARY KEY,
    intent_id TEXT NOT NULL REFERENCES intents(id),
    target_id TEXT NOT NULL,
    worker_id TEXT NOT NULL,
    harness_session_id TEXT,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    write_fence INTEGER NOT NULL DEFAULT 0,
    recovery_disposition TEXT,
    recovered_at INTEGER,
    replaces_attempt_id TEXT REFERENCES attempts(id),
    harness_instance_id TEXT,
    model_options TEXT
  )`,
  `CREATE INDEX attempts_intent_idx ON attempts(intent_id)`,
  `CREATE INDEX attempts_status_idx ON attempts(status)`,
  `CREATE INDEX attempts_harness_instance_idx
     ON attempts(harness_instance_id)
     WHERE harness_instance_id IS NOT NULL`,
  `CREATE TABLE observations (
    id TEXT PRIMARY KEY,
    sequence INTEGER NOT NULL,
    record_format TEXT NOT NULL,
    target_id TEXT NOT NULL,
    intent_id TEXT NOT NULL REFERENCES intents(id),
    attempt_id TEXT NOT NULL REFERENCES attempts(id),
    harness_session_id TEXT NOT NULL,
    worker_id TEXT NOT NULL,
    tested_claim TEXT NOT NULL,
    outcome TEXT NOT NULL,
    interpretation TEXT NOT NULL,
    limitations TEXT NOT NULL,
    untested_dimensions TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    setup TEXT,
    cases TEXT,
    summary_conditions TEXT,
    summary_observed_behavior TEXT,
    summary_evidence_refs TEXT,
    CHECK (
      (record_format = 'case_based'
        AND setup IS NOT NULL
        AND cases IS NOT NULL
        AND summary_conditions IS NULL
        AND summary_observed_behavior IS NULL
        AND summary_evidence_refs IS NULL)
      OR
      (record_format = 'summary'
        AND setup IS NULL
        AND cases IS NULL
        AND summary_conditions IS NOT NULL
        AND summary_observed_behavior IS NOT NULL
        AND summary_evidence_refs IS NOT NULL)
    )
  )`,
  `CREATE UNIQUE INDEX observations_sequence_idx ON observations(sequence)`,
  `CREATE INDEX observations_intent_idx ON observations(intent_id)`,
  `CREATE INDEX observations_record_format_idx ON observations(record_format)`,
  `CREATE TABLE command_receipts (
    key TEXT PRIMARY KEY,
    caller_scope TEXT NOT NULL,
    operation TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    result TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX command_receipts_scope_idx ON command_receipts(caller_scope)`,
  `CREATE TABLE sequence_cursor (
    name TEXT PRIMARY KEY,
    value INTEGER NOT NULL DEFAULT 0
  )`,
];

/**
 * ## Recovery: what reconciliation decided about an attempt
 *
 * `attempt_recoveries` is the append-only-in-spirit record of what the harness said and
 * what we did about it.
 *
 * **The key is the whole reconciliation state**: `(attempt_id, observed_status,
 * prior_status, resulting_status, disposition, fence_before, fence_after)`. A narrower key
 * conflates dispositions, and the chain this baseline replaces learned that the hard way.
 * Reconcile a running attempt whose harness says `succeeded` and the pass is `settled`,
 * `running -> succeeded`, fence `0 -> 1`; ask again and the pass is `already_final`,
 * `succeeded -> succeeded`, fence `1 -> 1`. Same attempt, same observed status, same
 * resulting status — so under a three-column key the second upsert landed on the first
 * row, left `disposition = 'settled'` standing over a `detail` text that said
 * `already_final`, and handed the caller back the first pass's fence movement as though it
 * were its own.
 *
 * Repeating that exact state still increments `times` — which is the property a narrow key
 * was reaching for — while a pass that decided anything different gets its own row.
 * Because the fences are in the key, no column outside it can disagree with the pass that
 * wrote it, so what `recordRecovery` returns and what the table holds are the same values.
 * `times` and `last_reconciled_at` keep a repeat visible rather than hiding it:
 * reconciling twice with the same answer must not manufacture history.
 *
 * It keeps its implicit `rowid` deliberately — not `WITHOUT ROWID` — because insertion
 * order is the only stable way to read "in the order first seen", which is what
 * `recoveriesForAttempt` reads: two reconciliations in the same millisecond are ordinary,
 * and a timestamp cannot order them.
 *
 * `observations_at_recovery` is recorded as a fact about our own store at that instant and
 * is **never** an input to the disposition. A session that wrote no observation may still
 * have changed the target; inferring "nothing happened" from "we hold nothing" is
 * precisely the mistake this column must not be used to make.
 *
 * **`attempt_recoveries_attempt_idx` is redundant and kept deliberately.** The primary key
 * already leads with `attempt_id`, so SQLite can serve "this attempt's recoveries" from it
 * without this index. It is here because the schema this baseline reproduces has it, and
 * dropping an index is a schema change that belongs in its own appended migration with its
 * own reasoning, not in a collapse that is supposed to change nothing.
 */
const recovery = [
  `CREATE TABLE attempt_recoveries (
    attempt_id TEXT NOT NULL REFERENCES attempts(id),
    observed_status TEXT NOT NULL,
    prior_status TEXT NOT NULL,
    resulting_status TEXT NOT NULL,
    disposition TEXT NOT NULL,
    detail TEXT NOT NULL,
    harness_session_id TEXT,
    fence_before INTEGER NOT NULL,
    fence_after INTEGER NOT NULL,
    observations_at_recovery INTEGER NOT NULL,
    first_reconciled_at INTEGER NOT NULL,
    last_reconciled_at INTEGER NOT NULL,
    times INTEGER NOT NULL,
    PRIMARY KEY (attempt_id, observed_status, prior_status, resulting_status,
                 disposition, fence_before, fence_after)
  )`,
  `CREATE INDEX attempt_recoveries_attempt_idx
     ON attempt_recoveries(attempt_id)`,
];

/**
 * ## Untested dimensions, and the links that take them on
 *
 * §22 recorded the limit this shape removes: a dimension address is positional, which "is
 * only sound while observations are immutable", and anything that ever edits, merges or
 * rewords a recorded dimension "needs its own identity scheme rather than this one
 * stretched to fit". So a dimension is a row with an id that **does not encode where it
 * sits**. An id spelled `obs_x#u1` would make position the identity again and the table
 * would be decoration. `<observationId>#u<index>` survives as the **wire alias** — it is
 * what a briefing prints and what a worker copies — and is resolved to a `dimension_id` at
 * the write boundary. Nothing worker-facing depends on the storage shape.
 *
 * `UNIQUE (observation_id, position)` means the same position cannot exist twice, and
 * `CHECK (position >= 0)` keeps an address parseable.
 *
 * `observation_dimension_links` is one row per (addressing observation, dimension) pair,
 * which is the primary key: the same observation naming the same dimension twice is one
 * link, not two, and a retry that replays a receipt writes no link at all because it writes
 * nothing. Both sides are real foreign keys, so a link cannot name a row that does not
 * exist. `address` keeps the **exact text the worker submitted**, because that is a fact
 * about the request rather than derived state, and it makes the stored link read the way
 * the briefing printed it.
 *
 * There is deliberately **no** intent column and no `source_observation_id`. Which intent a
 * link belongs to is its addressing observation's intent, and which observation raised the
 * dimension is the dimension row's own column; duplicating either here would be a second
 * answer to a question that already has one. The same-intent rule is enforced at the write
 * boundary and read back through a join.
 */
const dimensions = [
  `CREATE TABLE observation_dimensions (
    id TEXT PRIMARY KEY,
    observation_id TEXT NOT NULL REFERENCES observations(id),
    position INTEGER NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (observation_id, position),
    CHECK (position >= 0)
  )`,
  `CREATE TABLE observation_dimension_links (
    observation_id TEXT NOT NULL REFERENCES observations(id),
    dimension_id TEXT NOT NULL REFERENCES observation_dimensions(id),
    address TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (observation_id, dimension_id)
  )`,
  `CREATE INDEX observation_dimension_links_dimension_idx
     ON observation_dimension_links(dimension_id)`,
];

/**
 * ## `intent_anchors` — an intent anchors to the observations it came out of
 *
 * §4 calls intent anchoring "the single most valuable idea here" and says to implement it
 * before anything else that writes to the graph: an intent may anchor only to existing
 * recorded evidence, never to another intent, a goal or a hint. That is what keeps a
 * multi-week hunt from drifting into speculation, and T3Code has no equivalent.
 *
 * An anchor is an edge, so it is a table with real foreign keys both ways rather than a
 * column holding a list. `position` keeps the order the caller gave, because a first parent
 * is usually the one the direction came from and the rest qualify it.
 *
 * **What this schema can and cannot enforce.** The foreign key is to `observations(id)`, so
 * an anchor *cannot* name an intent or a goal — those ids are in other tables and the
 * constraint refuses them outright. What it cannot check is the same-goal rule, which needs
 * a two-table join; that is enforced in the write transaction, with the instructive refusal
 * §4 asks for.
 *
 * ScopeWeaver's rule reserves anchoring for `confirmed` fact and finding nodes. We have no
 * dismissal state and no finding subsystem, so every stored observation is recorded
 * evidence and anchorable — including an `inconclusive` one, which is a real result about a
 * real test and a legitimate thing to build a direction on. **If a dismissal state is ever
 * added, this check must gain it**, or a dismissed observation would keep anchoring new
 * work.
 */
const anchors = [
  `CREATE TABLE intent_anchors (
    intent_id TEXT NOT NULL REFERENCES intents(id),
    observation_id TEXT NOT NULL REFERENCES observations(id),
    position INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (intent_id, observation_id),
    CHECK (position >= 0)
  )`,
  `CREATE INDEX intent_anchors_observation_idx
     ON intent_anchors(observation_id)`,
];

/**
 * ## The append-only event log and the transactional outbox
 *
 * ### `events`
 *
 * §3 says immutable rows, stable ids and a store-assigned monotonic sequence, "decided at
 * schema time, not later", because retrofitting append-only onto a mutable store is painful
 * and it costs nothing now. §8 says what the sequence is *for*: a consumer reads committed
 * events in ascending sequence order after its cursor, and a PubSub wake-up is advisory
 * rather than the delivery guarantee.
 *
 * **The sequence is per target because the file is per target.** It is allocated from this
 * file's own `sequence_cursor`, under the name `events`, inside the writing transaction.
 * §8 is explicit that "cursors belong to a particular target event log, not a global
 * sequence across independent target files", and that also removes the coupling §22
 * flagged, where one global counter meant a write anywhere moved every briefing's
 * `preparedAtSequence`. The observation sequence is a **different counter** and is not
 * renumbered: an observation's id is `obs_<sequence>_<attemptId>` and dimension aliases are
 * built from it, so renumbering would rewrite primary keys and every address a briefing has
 * already printed.
 *
 * **The three identities are three sets of columns, not one `actor` string** (§6):
 *
 * - *Caller authority* — `caller_scope`, plus `attempt_id` and `intent_id` when the write
 *   came from an authenticated worker. All three are `NULL` for a host-originated mutation,
 *   which is an honest answer rather than a fabricated attempt.
 * - *Operation identity* — `operation` and `operation_id`, the same pair the receipt is
 *   keyed on, so an event can be matched to the command that produced it.
 * - *Domain identity* — `subject_id`, the row the event is about. Not a foreign key: it
 *   names rows in several tables, and a column that pointed at one of them would be wrong
 *   for the others.
 *
 * `payload` is JSON and readers are expected to tolerate fields they do not know
 * (§6, `unknownField`).
 *
 * **Immutability is enforced by the database.** Two triggers raise on `UPDATE` and on
 * `DELETE`, so "the rows are immutable" is a constraint a confused handler cannot get round
 * rather than a property of the statements we happen to have written. Note the one thing
 * they do not stop: a future migration that rebuilt this table would have to drop and
 * recreate them, and should say so loudly.
 *
 * ### `outbox`
 *
 * §6 is precise about what this is and is not. It is a queue of *side-effect requests* with
 * execution metadata, committed in the same transaction as the domain change that implies
 * them, so a committed finding cannot lose its notification obligation merely because the
 * process died before dispatch. It is **not** the store of all commands and their results —
 * receipts deduplicate commands and the domain tables hold state — and it does **not**
 * provide exactly-once remote execution: if a remote action succeeds and we crash before
 * recording that, the outcome is ambiguous and no local row fixes it.
 *
 * That is why `recovery_policy` is a column and not a default. §6 requires an explicit
 * policy per effect type, and the four it names are the four values the `CHECK` allows: a
 * dispatcher that cannot tell them apart would either lose work or repeat an unrepeatable
 * action.
 *
 * The execution columns — `status`, `attempts`, the lease pair, `next_attempt_at`,
 * `last_error` — are declared here because §3's append-only-at-schema-time argument applies
 * to them too, and because a dispatcher that had to add a lease column later would have to
 * rebuild the table.
 *
 * `caused_by_event_id` is a real foreign key to `events(id)`. Every request exists because
 * something was recorded, and a request with no event behind it would be an obligation
 * nobody can explain. `sequence` gives the queue a deterministic order from the same
 * per-target counter the events use, so "oldest pending first" is well defined without
 * relying on a timestamp two commits can share.
 */
const eventsAndOutbox = [
  `CREATE TABLE events (
    id TEXT PRIMARY KEY,
    sequence INTEGER NOT NULL,
    target_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    caller_scope TEXT,
    intent_id TEXT REFERENCES intents(id),
    attempt_id TEXT REFERENCES attempts(id),
    operation TEXT NOT NULL,
    operation_id TEXT,
    subject_id TEXT NOT NULL,
    recorded_at INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX events_sequence_idx ON events(sequence)`,
  `CREATE INDEX events_kind_idx ON events(kind)`,
  `CREATE TRIGGER events_are_immutable BEFORE UPDATE ON events
   BEGIN
     SELECT RAISE(ABORT, 'events are immutable: record a new event instead');
   END`,
  `CREATE TRIGGER events_are_append_only BEFORE DELETE ON events
   BEGIN
     SELECT RAISE(ABORT, 'events are append-only: a recorded event is never deleted');
   END`,
  `CREATE TABLE outbox (
    id TEXT PRIMARY KEY,
    sequence INTEGER NOT NULL,
    target_id TEXT NOT NULL,
    request_type TEXT NOT NULL,
    payload TEXT NOT NULL,
    recovery_policy TEXT NOT NULL,
    caused_by_event_id TEXT NOT NULL REFERENCES events(id),
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL,
    lease_owner TEXT,
    lease_expires_at INTEGER,
    next_attempt_at INTEGER,
    last_error TEXT,
    enqueued_at INTEGER NOT NULL,
    completed_at INTEGER,
    CHECK (status IN ('pending', 'in_flight', 'succeeded', 'failed', 'cancelled')),
    CHECK (recovery_policy IN ('safe_to_retry', 'idempotency_key',
                               'reconcile_first', 'do_not_repeat')),
    CHECK (attempts >= 0)
  )`,
  `CREATE UNIQUE INDEX outbox_sequence_idx ON outbox(sequence)`,
  `CREATE INDEX outbox_pending_idx ON outbox(status, sequence)
     WHERE status = 'pending'`,
  `CREATE INDEX outbox_event_idx ON outbox(caused_by_event_id)`,
];

/**
 * ## The planner: rounds, and the session lineage they share
 *
 * ### `planner_rounds` — a round with an identity and an authority epoch
 *
 * This is the table the round-scoped credential points at — the spec's decisions 1 to 5
 * (`docs/design/goal-and-planner-flow.md`) — and the reason `CallerContext` is a tagged
 * union: a round is something a write can be attributed to.
 *
 * - **`goal_id`** is a real foreign key, and the round's parent. One planner works one
 *   goal; a round is a bounded unit of work on it.
 * - **`status`** is `running`, `settled`, `uncertain` or `interrupted` — the attempt
 *   vocabulary minus `succeeded`/`failed`, because a round does not pass or fail. It
 *   produces a disposition or it does not.
 * - **`write_fence`** is the same mechanism `attempts` has, for the same reason: a round
 *   outlives the individual tool calls made under it, and recovery may supersede one while
 *   its credential is still out. The in-memory grant map forgets on restart; the column
 *   does not.
 * - **`started_at_sequence`** is **provenance, not a snapshot**. The planner reads the
 *   graph live and will see its own writes within the round (decision 9), so this records
 *   where the graph stood when the round opened and nothing more. It is not "the state this
 *   round saw" and must never be read as a consistency boundary.
 * - **`budget`** is how many intents this round may add. Enforced inside `add_intent`
 *   (decision 10), stored here so the limit a round was opened under is a fact about the
 *   round rather than a parameter of whoever happened to call the tool.
 * - **`disposition`** holds `actionable`, `waiting`, `no_useful_next_action` or
 *   `objective_met` once the round records one. Null means it has not, which is a different
 *   fact from any of the four — including from `no_useful_next_action`, which is a planner's
 *   considered answer and not an absence.
 * - **`disposition_rationale`** is the reasoning that goes with it. Four words is the whole
 *   of what a round concluded and it is not enough to read: `waiting` does not say what it
 *   is waiting for, and `no_useful_next_action` — the one disposition that is a judgement
 *   rather than an observation — does not say what was considered and ruled out. The two
 *   columns move together: `record_round_disposition` writes both in one statement and
 *   nothing else writes either, so a row with one and not the other is not a state this
 *   store can produce. No `CHECK` enforcing that pairing, for the reason the status
 *   vocabularies have none.
 * - **`harness_session_id`, `harness_instance_id`, `provider_id`, `model_id`** are all
 *   nullable, unlike `attempts`', because a round row exists *before* a session does: the
 *   row is what a credential is minted against, and the credential is minted before the
 *   session is prompted. A round that never reached a harness therefore holds nulls, which
 *   is the honest record of what happened.
 *
 * The index serves the one question the lifecycle asks: "this goal's rounds, by state",
 * which is both the one-round-per-goal claim (decision 7) and the startup sweep's "what was
 * left running".
 *
 * ### `planner_lineages` — one lineage per goal
 *
 * This table holds no knowledge. It records which harness session later planner rounds on a
 * goal should be opened under, and it exists because a harness can derive a provider cache
 * key per session lineage (the first harness bit drove did): rounds that name the same
 * parent reuse the prefix they have already sent, and separately created top-level sessions never
 * do, however identical their briefings. Without a row to come back to, that only works
 * within one process, and a hunt is not one process.
 *
 * **Keyed by goal**, because a planner works a goal (decision 7, one round per goal at a
 * time). `goal_id` is a real foreign key where a target id would have been a bare column,
 * because a goal is ours and a target folder is not. The *session* id is deliberately not a
 * foreign key to anything, because it names a row in the harness's storage rather than ours,
 * and that storage can be cleared without our knowing. A caller is therefore expected to
 * treat a recorded lineage as a hint it must confirm, and to record a new one when it
 * cannot.
 *
 * If this table were dropped, every briefing and every observation would be unchanged and
 * the next planner round would simply pay for its own prefix.
 */
const planner = [
  `CREATE TABLE planner_rounds (
    id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES goals(id),
    target_id TEXT NOT NULL,
    status TEXT NOT NULL,
    write_fence INTEGER NOT NULL DEFAULT 0,
    harness_session_id TEXT,
    harness_instance_id TEXT,
    provider_id TEXT,
    model_id TEXT,
    started_at_sequence INTEGER NOT NULL,
    budget INTEGER NOT NULL,
    disposition TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    disposition_rationale TEXT
  )`,
  `CREATE INDEX planner_rounds_goal_idx ON planner_rounds(goal_id, status)`,
  `CREATE TABLE planner_lineages (
    goal_id TEXT PRIMARY KEY REFERENCES goals(id),
    harness_session_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
];

/**
 * ## Assets: type-specific identity, and every discovery kept
 *
 * This is §6's **domain identity**, which is the third of the three questions at the
 * mutation boundary and the one the other two cannot answer: two distinct operations may
 * discover the same canonical asset, and the right outcome is one asset with two discovery
 * records — not two assets, and not one discovery silently overwriting the other.
 *
 * So `assets` is the merged identity and `asset_discoveries` is append-only provenance.
 * `UNIQUE (target_id, kind, identity)` is where the merge happens, in the schema rather
 * than in a handler that might forget: a second discovery of the same canonical identity
 * cannot create a second row even if a caller tries.
 *
 * **Identity is type-specific and deliberately small** (DECISIONS.md §17, "concrete asset
 * identity rules"), covering only the two kinds the fixture presents:
 *
 * - `host` — `host:port`, lowercased, with the scheme's default port made explicit so
 *   `http://x` and `http://x:80` are one host rather than two.
 * - `endpoint` — `METHOD scheme://host:port/path`. Query and fragment are **excluded**:
 *   including them mints a new asset per parameter value and turns a surface inventory into
 *   a request log. The full submission is kept verbatim on every discovery row, so nothing
 *   is lost — it is just not identity.
 *
 * **Role is not part of endpoint identity, and that is a decision with a reason.** The same
 * URL and method tested as an administrator and as an anonymous caller is one endpoint;
 * splitting it by role would make the coverage denominator §17 warns about lie — two assets
 * where one exists — and would mean "we probed /admin unauthenticated" never counted as
 * having touched `/admin` at all. Role is a property of the test, not of the thing tested,
 * and it is already recorded where it belongs: on an observation's actors. The cost is
 * stated as a limitation: an endpoint that is genuinely two different endpoints depending on
 * who calls it is one row here, and only its observations distinguish them.
 *
 * The columns are nullable per kind and paired by a `CHECK`, the way `observations` pairs
 * its two formats, so a row cannot claim to be a host and carry a method. `identity` is
 * stored rather than computed on read because it is what the unique index is on, and a
 * normalisation rule that changed would otherwise silently re-partition existing rows.
 *
 * ### Two provenance tables, because the importer has no attempt
 *
 * `asset_discoveries` is keyed `(asset_id, operation_id)`: one discovery per operation, so a
 * replayed command adds nothing and two genuinely different operations that found the same
 * asset both survive. It records the intent and attempt that found it, which is the
 * provenance §6 requires retaining through a merge, and both are `NOT NULL` with real
 * foreign keys.
 *
 * `asset_imports` exists because the scope importer (D13) cannot satisfy that: it has an
 * operator behind it and no intent, no attempt and no goal — those rows do not exist yet and
 * will not until the operator creates one. D14 decides the shape, and the decision is **this
 * table, not a nullable `intent_id` on the other one.** Relaxing `asset_discoveries` would
 * weaken the invariant for every row in it, including every row a worker writes, so that one
 * caller with genuinely different provenance could share a shape it does not fit. Every
 * reader would then have to handle a null attempt, and "which attempt found this?" would stop
 * having an answer for reasons that have nothing to do with the asset.
 *
 * **The `assets` row is the same row either way.** A host the importer reads and the same
 * host a worker later discovers are *one* asset under §17's identity rules, in either order,
 * with one provenance row in each table — which is the whole point of having identity rules.
 * `UNIQUE (target_id, kind, identity)` is what makes that true in the schema rather than in a
 * handler, and both write paths reduce their submission with the same `assetIdentityOf`. The
 * cost is honest and small: "how did this asset come to be known" is a read over two tables
 * rather than one, and a view over the union is the obvious shape if more than one caller
 * ever wants it.
 *
 * `caller_scope` on both is *whose authority wrote this*, recorded rather than implied,
 * because a provenance row whose author is a convention is a row that cannot be audited.
 * `discovered_as` and `imported_as` are siblings: `identity` is normalised, so the submission
 * as it was actually made is kept verbatim there or it is lost. `source_url` cannot stand in
 * for `imported_as` — that is the page, not the asset read off it.
 *
 * Nothing here references a target: the file *is* the target (§3).
 *
 * The indexes are each table's non-key axis. A discovery is read by the intent that produced
 * it; an import by the page it came off, which is what D15 wants — one link with parseable
 * scope is enough and a link that yields nothing does not fail the import, so "what did
 * *this* page give us" is a per-link fact the intake screen reports. **Nothing reads
 * `asset_imports_source_idx` today**, which is stated rather than hidden. The per-asset read
 * on either table needs no index: both primary keys lead with `asset_id`.
 */
const assets = [
  `CREATE TABLE assets (
    id TEXT PRIMARY KEY,
    target_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    identity TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    scheme TEXT,
    method TEXT,
    path TEXT,
    first_seen_at INTEGER NOT NULL,
    UNIQUE (target_id, kind, identity),
    CHECK (
      (kind = 'host'
        AND scheme IS NULL AND method IS NULL AND path IS NULL)
      OR
      (kind = 'endpoint'
        AND scheme IS NOT NULL AND method IS NOT NULL AND path IS NOT NULL)
    )
  )`,
  `CREATE TABLE asset_discoveries (
    asset_id TEXT NOT NULL REFERENCES assets(id),
    operation_id TEXT NOT NULL,
    caller_scope TEXT NOT NULL,
    intent_id TEXT NOT NULL REFERENCES intents(id),
    attempt_id TEXT NOT NULL REFERENCES attempts(id),
    discovered_as TEXT NOT NULL,
    note TEXT NOT NULL,
    discovered_at INTEGER NOT NULL,
    PRIMARY KEY (asset_id, operation_id)
  )`,
  `CREATE INDEX asset_discoveries_intent_idx
     ON asset_discoveries(intent_id)`,
  `CREATE TABLE asset_imports (
    asset_id TEXT NOT NULL REFERENCES assets(id),
    operation_id TEXT NOT NULL,
    caller_scope TEXT NOT NULL,
    source_url TEXT NOT NULL,
    imported_as TEXT NOT NULL,
    note TEXT NOT NULL,
    imported_at INTEGER NOT NULL,
    PRIMARY KEY (asset_id, operation_id),
    CHECK (length(source_url) > 0)
  )`,
  `CREATE INDEX asset_imports_source_idx
     ON asset_imports(source_url)`,
];

/**
 * ## Scope: the structured estate, and the operator's labels over it
 *
 * A target used to carry one free-text `scope_note` that **nothing read**. These three
 * tables are the machine-readable answer to "what is this client's estate", and they do two
 * jobs: they are what the agent is told it may test, and they are the frame the discovered
 * estate is displayed in. `scope_note` stays in the control-tier registry, unchanged, as
 * the target card's human description; it is simply not something a machine reads.
 *
 * **Here and not in `controlMigrations.ts`.** Entries describe one target's client estate
 * and are read on the same paths as that target's assets, so keeping them in
 * `targets/<id>/hunt.sqlite` means one store, one connection and one read to answer "what is
 * the scope here". It also keeps §3's deletion property intact: removing a target is still
 * `rm -rf targets/<id>/`, with no scope rows orphaned in the registry.
 *
 * ### `scope_entries` — two axes, and `UNIQUE` on all three identifying columns
 *
 * `effect` crossed with `kind` is six combinations, and the three-way kind split is the
 * point: an entry reading `acme.com` that silently means "and every subdomain" is the misread
 * the whole model exists to prevent, so the reach is a column rather than a convention.
 * `value` is stored **normalised** — `normaliseScopeEntry` runs on write — so the stored form
 * is the matched form and no read has to normalise anything.
 *
 * The unique index makes authoring idempotent: adding an entry that already exists is a
 * no-op rather than a duplicate row the matcher would evaluate twice. It is **per effect**,
 * which is deliberate and is why the store also refuses a direct contradiction at the write
 * boundary: this constraint would otherwise permit `in`/`host`/`blog.acme.com` beside
 * `out`/`host`/`blog.acme.com`. The matcher handles that pair fine — out wins — but the
 * screen cannot show it coherently and an operator who authored both did not mean to. That
 * check needs a read of the opposite effect, so it is a transaction rule rather than a
 * constraint.
 *
 * `source` is what makes the operator's review a real step rather than a wish. An imported
 * entry and a typed one are identical to the matcher and must be distinguishable on screen,
 * because "read this list before you start" only means something if the rows that need
 * reading are the ones a machine wrote. There is no `agent` source and there will not be
 * one: no agent that tests may write an entry.
 *
 * ### Two label tables, because an exclusion has to reach differently in each case
 *
 * `host_scope_labels` is keyed `(target_id, host)` and therefore covers **every asset on
 * that host, present and future.** That closes a real hole: with labels keyed only by asset,
 * excluding `legacy.acme.com` today would mark that one row, and `legacy.acme.com/login`
 * found tomorrow would be a different row with no label, would derive from the entries, and
 * would come back in scope. The operator's exclusion would silently fail to cover the thing
 * they meant by it. Keying on the host is what makes an exclusion mean what it says.
 *
 * `asset_scope_labels` is keyed by asset and beats its host's label for that one row, so a
 * single endpoint can be excluded without excluding its host, or kept while its host is
 * excluded. Specificity inside the label layer is fine: every row in both tables is an
 * explicit act by the same person, and the more specific act is the later, narrower decision.
 *
 * **Both hold current state, not history.** Every set and clear writes to the event log,
 * which is append-only and is where the history lives. That follows this codebase's existing
 * split rather than inventing two more append-only tables, and it is what lets a clear be a
 * plain `DELETE`.
 *
 * ### What the `CHECK`s are for, and what they cannot do
 *
 * The three enumerations are checked in the database, so "effect is in or out" is a
 * constraint a confused handler cannot get round rather than a property of the statements we
 * happen to have written — the same argument the event triggers make. What a `CHECK` cannot
 * express is the contradiction rule, which needs a second row, and the normalisation rule,
 * which needs the normaliser.
 *
 * **No foreign key from `host_scope_labels.host` to anything**, and that is required rather
 * than an oversight: the operator must be able to exclude a host *before* anything on it has
 * been discovered, and a host is not a row in this schema in the first place. An
 * `asset_scope_labels` row does reference `assets(id)`, because an asset label is about a row
 * that necessarily exists.
 *
 * Indexes: `scope_entries` is read whole, per target, on every derivation, so it is indexed
 * by `target_id`. The label tables are read by their primary keys and by target, and
 * `host_scope_labels`' primary key already leads with `target_id`.
 */
const scope = [
  `CREATE TABLE scope_entries (
    id TEXT PRIMARY KEY,
    target_id TEXT NOT NULL,
    effect TEXT NOT NULL,
    kind TEXT NOT NULL,
    value TEXT NOT NULL,
    source TEXT NOT NULL,
    note TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (target_id, effect, kind, value),
    CHECK (effect IN ('in', 'out')),
    CHECK (kind IN ('subtree', 'host', 'cidr')),
    CHECK (source IN ('operator', 'imported')),
    CHECK (length(value) > 0)
  )`,
  `CREATE INDEX scope_entries_target_idx ON scope_entries(target_id)`,
  `CREATE TABLE host_scope_labels (
    target_id TEXT NOT NULL,
    host TEXT NOT NULL,
    state TEXT NOT NULL,
    reason TEXT,
    set_by TEXT NOT NULL,
    set_at INTEGER NOT NULL,
    PRIMARY KEY (target_id, host),
    CHECK (state IN ('in', 'out')),
    CHECK (length(host) > 0)
  )`,
  `CREATE TABLE asset_scope_labels (
    asset_id TEXT PRIMARY KEY REFERENCES assets(id),
    state TEXT NOT NULL,
    reason TEXT,
    set_by TEXT NOT NULL,
    set_at INTEGER NOT NULL,
    CHECK (state IN ('in', 'out'))
  )`,
];

/**
 * ## Harness session indexes: which of the harness's sessions were ours
 *
 * **Pointers, not records of a conversation.** `DECISIONS.md` §8 is explicit that this build
 * persists no prose and reads it from the harness. What a harness cannot tell us is *which of
 * its sessions were ours*: it holds every session of every project, and a page that wants
 * "the importer sessions on this target" has nothing to ask it with. These two tables are
 * that index.
 *
 * ### `goal_sessions` — one row per goal, holding what cannot be re-derived
 *
 * The goal agent's session is created on the operator's first message and lives in this
 * process's memory along with its credential; nothing about the conversation is stored (the
 * goal and planner flow's decision 15). What is stored is the **session id**, for two things
 * a process cannot do without it:
 *
 * 1. **Replay after a reload.** The conversation's prose only exists in the harness, and
 *    asking for it needs the session id. Without a row, a reloaded tab could show a live
 *    conversation only while the process that opened it was still running.
 * 2. **Telling a restart from a fresh start.** The grant dies with the process and the row
 *    does not, so a goal with a row and no live session is one whose conversation this
 *    process cannot reach — which is exactly the state the next message must report as
 *    `priorUnavailable` rather than silently opening a second conversation. With no row there
 *    is nothing to say: nobody has talked to this goal.
 *
 * Shaped on `planner_lineages` deliberately, down to the upsert: there is exactly one current
 * answer per goal and a session the harness has forgotten is replaced by the next message, so
 * `goal_id` is the primary key rather than a row per session. The history of which sessions a
 * goal has had is not kept, because nothing reads it and keeping it would be the beginning of
 * storing the conversation. No index: one row per goal, read by its primary key.
 *
 * ### `import_sessions` — one row per import run, many runs per session
 *
 * `goal_sessions`' sibling, with one difference: a goal has one current session and a target
 * has a history of them. `import_id` is the key and `harness_session_id` is **deliberately
 * not unique.** Today an import is one run on one session and the two are 1:1. A session that
 * is continued later writes under a credential, and a credential is bound to an import id, so
 * a continuation is either the same id again or a new one — and this table is the same shape
 * either way. If it is a new one, the continuation inserts a second row naming the same
 * session, and the reader groups by session. Making the session the key instead would have
 * forced a rebuild at exactly that point.
 *
 * **There are no tallies on the row, and that is the decision.** The picker prints what a
 * session wrote (`7 in · 3 out · 14 assets`). Storing those three numbers here would mean
 * keeping them current: bumped by every importer write, by something other than the
 * transaction that made the write, and bumped again by every write a continued session makes.
 * A crash between the write and the bump leaves a count that is wrong for good, and nothing
 * detects it. They are **derived** instead, from rows that already say who wrote them and are
 * written in the same transaction as the thing they describe: `scope.entry.added` events and
 * `asset_imports` rows, both carrying `caller_scope`. `caller_scope` here is that exact
 * string — the importer's scope, `<targetId>/import/<importId>`, as `callerScopeOf({ _tag:
 * "importer" })` spells it — recorded rather than rebuilt in SQL, so the join is on the value
 * the writes were made under. What the derivation counts is what the session **wrote**, not
 * what is still there: an entry the operator later removes was still written by the session,
 * and the event log it is counted from is append-only.
 *
 * - **`session_created_at`** is whether the harness confirmed it created the session this row
 *   names, and the instant it answered `createSession`. The row is written **before** the
 *   session exists, for the attempt rows' reason: an id recorded first cannot be lost to a
 *   crash between creating the session and writing the row. The price is a row for a session
 *   that was never created (a gate that would not install, a harness that refused), and such
 *   a session wrote nothing, so its target is in exactly the empty-scope state the Assets
 *   screen offers "Continue that session" in. **A column rather than a heuristic**: preferring
 *   sessions with a non-zero tally is wrong in the direction that matters, because a session
 *   that was really created and has so far written nothing (the operator is mid-conversation,
 *   or the agent asked a question and stopped) has the same tally as one that never opened.
 *   `NULL` means "not confirmed", and the reader lists only confirmed rows.
 * - **`ended_at` and `ended_reason`** describe one *authority period*: the span in which one
 *   process held one credential and one registration for this import's session. Both are
 *   written together, by the first close, and never cleared. A harness session may have
 *   several authority periods; **the import id is what changes between them** — a later
 *   opening gets a new import id and a new row rather than reviving this one, and the index
 *   still reads as one session because it groups by `harness_session_id` and tallies across
 *   every `caller_scope` of the session.
 *
 *   The reasons, which are the whole list of things that close a session, are held to four by
 *   a `CHECK` that `NULL` passes:
 *
 *   - `operator` — the operator ended it. **The only reason the importer toolkit refuses a
 *     write on**, because it is the only one where the authority is genuinely over.
 *   - `shutdown` — this process's layer finalizer, on its way down.
 *   - `refused` — the harness refused a prompt, so the session was given up on.
 *   - `open_failed` — the open never got as far as a working session.
 *
 *   The last three are this process letting go. The credential behind them is already gone
 *   with the in-memory grant, so there is nothing left to gate, and gating would be the thing
 *   that stops a later period from continuing the session. `ended_at` alone would conflate
 *   them: every close stamps it, the finalizer included, so a graceful shutdown would end
 *   every open import while a crash ended none, and a gracefully restarted import could then
 *   never be continued (S7).
 * - **`model_options`** is `attempts.model_options` for an import's session, in the same
 *   encoding and for a sharper reason: a message to an import whose session this process no
 *   longer holds opens a fresh session on the **same** harness and model read back from this
 *   row, and without this column it would do so silently at the harness's default effort
 *   rather than the one the operator chose. A quiet downgrade of a setting someone chose is
 *   the same class of lie as a quiet harness substitution, which `RunDraft.instanceId`
 *   already refuses.
 * - **`pages`** is the list of pages this import's entries may name as their `source_url`,
 *   which the importer toolkit checks every write against. It was in process memory, which
 *   was right while an import was one turn; it is a conversation now, and a message to an
 *   import whose session a restart took away opens a fresh one under a new import id — whose
 *   list then held only what that one message named, so "continue" could not cite a page the
 *   operator had already given. JSON, an array of URLs in the operator's spelling and the
 *   order given, bounded by the same cap the in-memory list is
 *   (`SCOPE_IMPORT_MAX_LINKS`). **Only ever the operator's text**: nothing a model said or a
 *   page contained reaches it, which is what makes carrying it forward to a successor safe.
 *
 * `harness_instance_id` is nullable on both tables for `attempts`' reason: a session recorded
 * against an instance this server does not configure must not be *asked about* — the harness
 * we do have would answer a confident "no such session" for a session that may be alive
 * elsewhere — and that check needs the instance on the row. `model` is `provider/model` as the
 * live registry reports it; it is `NOT NULL` on an import, which always knows it at open time,
 * and nullable on a goal session, where a row may predate the column.
 *
 * No foreign key from `target_id` (the file *is* the target, §3). `import_sessions_target_idx`
 * serves the one read that scans: a target's sessions, newest first. The dedup `NOT EXISTS`
 * and the tally subqueries in `importSessions` probe `(target_id, harness_session_id)`, which
 * this index does not serve; they run per session over a handful of rows, so it is a scan of a
 * small table and not a cost worth a second index — but it is not covered either.
 */
const harnessSessions = [
  `CREATE TABLE goal_sessions (
    goal_id TEXT PRIMARY KEY REFERENCES goals(id),
    target_id TEXT NOT NULL,
    harness_session_id TEXT NOT NULL,
    harness_instance_id TEXT,
    opened_at INTEGER NOT NULL,
    model TEXT
  )`,
  `CREATE TABLE import_sessions (
    import_id TEXT PRIMARY KEY,
    target_id TEXT NOT NULL,
    harness_session_id TEXT NOT NULL,
    harness_instance_id TEXT,
    model TEXT NOT NULL,
    caller_scope TEXT NOT NULL,
    opened_at INTEGER NOT NULL,
    session_created_at INTEGER,
    ended_at INTEGER,
    ended_reason TEXT
      CHECK (ended_reason IN ('operator', 'shutdown', 'refused', 'open_failed')),
    model_options TEXT,
    pages TEXT,
    CHECK (length(harness_session_id) > 0)
  )`,
  `CREATE INDEX import_sessions_target_idx
     ON import_sessions(target_id, opened_at)`,
];

/**
 * `0001` — the whole hunt-tier schema, created in one entry.
 *
 * Grouped by domain above, in creation order. The only ordering constraint SQLite imposes
 * here is that a table referenced by a `REFERENCES` clause should exist before anything
 * inserts into the referring table; `intents.addresses_dimension` is a deliberate forward
 * reference, because `observations` and `observation_dimensions` reference `intents` in
 * turn and something has to be declared first.
 */
const baseline = statements(
  ...graph,
  ...recovery,
  ...dimensions,
  ...anchors,
  ...eventsAndOutbox,
  ...planner,
  ...assets,
  ...scope,
  ...harnessSessions,
);

/**
 * `0002` — which agent an import session runs as (`agent/registry.ts`).
 *
 * The agent decides the prompt a conversation is opened with and the MCP grant its
 * credential carries, and it is **pinned when the first message is sent**: every later run of
 * the same harness session — a follow-up, a resume after a restart, a fresh session opened
 * in its place — runs as the agent this row names, read back from here rather than chosen
 * again. So the column is written once, by the insert, and nothing updates it.
 *
 * - **`NOT NULL DEFAULT 'importer'`**, which is also what every row written before this
 *   column reads as. Until it existed the importer was the only thing an import session
 *   could be, so the default is a fact about those rows rather than a guess.
 * - **No `CHECK` naming the ids.** The registry is the list, and it is meant to grow by
 *   adding a definition: a constraint here would make every new agent a migration too. A row
 *   naming an agent this build does not define is refused where it is read, by the reopen,
 *   with the id in the sentence.
 */
const importSessionAgent = statements(
  `ALTER TABLE import_sessions
     ADD COLUMN agent_id TEXT NOT NULL DEFAULT 'importer'
       CHECK (length(agent_id) > 0)`,
);

/**
 * `0003` — what a goal conversation's model is set to, beside the model (A6 F4).
 *
 * `import_sessions.model_options` for a goal's session, in the same encoding and for the
 * same reason, which a model switch made sharper: the operator may now change a running
 * conversation's model and reasoning, and a goal conversation the next message reopens —
 * resumed or fresh, on the same harness instance — opens on what this row holds. Without
 * the column a reasoning level the operator chose would be dropped by every reopen.
 *
 * Nullable with no default: `NULL` is "nothing chosen", which is also what every row
 * written before this column means — a goal conversation was always opened on its
 * harness's default model with no options, so that is a fact about those rows, not a
 * guess. Written by every open (`recordGoalSession`) and by a model switch
 * (`recordGoalSessionModel`), both alongside `model`.
 */
const goalSessionModelOptions = statements(
  `ALTER TABLE goal_sessions ADD COLUMN model_options TEXT`,
);

/**
 * `0004` — a fifth reason an import's period ends: `process_gone` (slice 3 fix 2, L2).
 *
 * A message or a Stop into a session whose harness process had ended on its own (a Pi
 * process that exited, a Claude Code CLI killed mid-turn) found the harness holding no
 * session, and the period was closed as `refused` — so the note on the period the message
 * then opened said the harness had refused a message, after a crash. `process_gone` is that
 * close, said for what it is. Like `refused`, it is this process letting go: nothing about
 * the authority being over, and the importer toolkit does not refuse on it.
 *
 * SQLite cannot change a column's `CHECK`, so the table is rebuilt: the old one renamed
 * aside, the new one created under its name with every column `0001` and `0002` gave it,
 * filled from the old, the old dropped, and the index made again. Nothing references
 * `import_sessions` (no foreign key, trigger or view names it), so the rename and the drop
 * move nothing else, and the whole rebuild runs in the migrator's transaction.
 */
const importSessionProcessGone = statements(
  `ALTER TABLE import_sessions RENAME TO import_sessions_0003`,
  `CREATE TABLE import_sessions (
    import_id TEXT PRIMARY KEY,
    target_id TEXT NOT NULL,
    harness_session_id TEXT NOT NULL,
    harness_instance_id TEXT,
    model TEXT NOT NULL,
    caller_scope TEXT NOT NULL,
    opened_at INTEGER NOT NULL,
    session_created_at INTEGER,
    ended_at INTEGER,
    ended_reason TEXT
      CHECK (ended_reason IN
        ('operator', 'shutdown', 'refused', 'process_gone', 'open_failed')),
    model_options TEXT,
    pages TEXT,
    agent_id TEXT NOT NULL DEFAULT 'importer'
      CHECK (length(agent_id) > 0),
    CHECK (length(harness_session_id) > 0)
  )`,
  `INSERT INTO import_sessions (
     import_id, target_id, harness_session_id, harness_instance_id, model,
     caller_scope, opened_at, session_created_at, ended_at, ended_reason,
     model_options, pages, agent_id
   )
   SELECT import_id, target_id, harness_session_id, harness_instance_id, model,
          caller_scope, opened_at, session_created_at, ended_at, ended_reason,
          model_options, pages, agent_id
     FROM import_sessions_0003`,
  // Takes the old table's index with it, so the name is free for the new one.
  `DROP TABLE import_sessions_0003`,
  `CREATE INDEX import_sessions_target_idx
     ON import_sessions(target_id, opened_at)`,
);

/**
 * The built-in goal settings as they stood when `0005` was written, as literal JSON.
 *
 * **A snapshot, not a reference.** `builtInGoalSettings()` in `@bit/contracts` may change in
 * a later build; this migration must write the same bytes on every database it ever runs
 * on, so it carries its own copy rather than importing the function. `migrations.test.ts`
 * checks the two agree today, which is the only day they have to.
 */
export const BUILT_IN_GOAL_SETTINGS_0005 =
  '{"goalAgent":{"harness":null,"model":null,"thinking":null},"plannerChain":[{"definitionId":"main-agent","brief":"","pill":{"harness":null,"model":null,"thinking":null}}],"intentsPerRound":5,"requireApproval":false,"endAsNotMetAfter":2,"defaultWorker":{"definitionId":"worker","pill":{"harness":null,"model":null,"thinking":null}},"briefing":{"observations":true,"closedIntents":true,"attemptSummaries":false},"planAutomatically":false,"maxConcurrent":1}';

/**
 * `0005` — the goal loop's goal record: statuses, a title, settings, and the target's goal
 * defaults (goal-loop slice 2).
 *
 * **Goal-loop's `0004`, renumbered and otherwise byte for byte** (goal port, 2026-11-20).
 * This chain's `0004` is `import_session_process_gone`, so the goal loop's migrations land
 * here in port order, above every id this chain already has; the journal guard in
 * {@link runMigrations} refuses a goal-loop data folder, whose journal names this entry
 * `0004`, rather than reading it as current.
 *
 * **Statuses.** `goals.status` held `active | met | abandoned`, with `DEFAULT 'active'` and
 * no check. It now holds A8's five: `running`, `paused`, `completed_met`,
 * `completed_not_met` and `ended`, with a `CHECK` and `DEFAULT 'running'`. SQLite cannot
 * change a column's default or add a check to it in place, and rebuilding `goals` is not on
 * offer either: four tables reference it and `foreign_keys` is on inside the migrator's
 * transaction, where it cannot be turned off, so a `DROP TABLE goals` would fail on its
 * implicit delete. So the column is replaced instead: a new `state` column with the check
 * and default, the old values mapped into it, `status` dropped (its index first) and `state`
 * renamed to `status`. Mapping: `active` → `running`, `met` → `completed_met`, `abandoned`
 * → `ended` ("Ended by operator"). An unknown old value maps to `NULL`, which the `NOT NULL`
 * refuses: the migration fails and rolls back rather than inventing a status. `ended_by` and
 * `end_reason` are kept as they are — who recorded an ending and why is history, and rows
 * whose `ended_by` is the retired `goal_agent` keep saying so.
 *
 * **A title, and no name or description.** A goal is two or three sentences that are the
 * goal (A8). The description was the objective, so its words are kept: the title is the
 * description, with the old short name in front only where the description does not already
 * contain it (`"<name> — <description>"`), so no words an operator typed are lost. Then
 * `name` is dropped and `description` renamed to `title`.
 *
 * **Settings and pinning.**
 * - **`goal_defaults`**, one row per target and never a goal row, so nothing that reads
 *   goals — counts, the switcher, Agent sessions, the event log — can mistake the defaults
 *   for a goal. `version` starts at 1 on the first save and every save adds one; a save over
 *   a version that is no longer current is refused. No row means the target has saved none
 *   and new goals copy the built-in record.
 * - **`goals.settings`**, the goal's own copy, `NOT NULL` with the built-in snapshot as its
 *   default: what every goal that existed before this migration reads as.
 * - **`goals.settings_origin`**, JSON: `"built_in"`, or `{defaultsVersion, copiedAt}` for a
 *   goal that copied a target's defaults. Existing goals are `"built_in"`.
 * - **`goals.settings_baseline`**, the record as it was copied, so the Settings tab can say
 *   which sections changed since without keeping every defaults version forever.
 * - **`goals.settings_version`**, the goal's own edit guard.
 * - **`goals.pinned`**, the list's pin, per goal.
 * - **`goals.status_changed_at`**, when the goal was last paused or resumed: a change to the
 *   goal the list's "Updated" column and its most-recently-updated order must see. Null until
 *   the first pause.
 */
const goalLoopGoals = statements(
  `DROP INDEX goals_target_status_idx`,
  `ALTER TABLE goals ADD COLUMN state TEXT NOT NULL DEFAULT 'running'
     CHECK (state IN ('running', 'paused', 'completed_met', 'completed_not_met', 'ended'))`,
  `UPDATE goals SET state = CASE status
       WHEN 'active' THEN 'running'
       WHEN 'met' THEN 'completed_met'
       WHEN 'abandoned' THEN 'ended'
       ELSE NULL
     END`,
  `ALTER TABLE goals DROP COLUMN status`,
  `ALTER TABLE goals RENAME COLUMN state TO status`,
  `CREATE INDEX goals_target_status_idx ON goals(target_id, status)`,
  `UPDATE goals SET description = name || ' — ' || description
     WHERE trim(name) <> '' AND instr(lower(description), lower(trim(name))) = 0`,
  `ALTER TABLE goals DROP COLUMN name`,
  `ALTER TABLE goals RENAME COLUMN description TO title`,
  `CREATE TABLE goal_defaults (
     target_id TEXT PRIMARY KEY,
     settings TEXT NOT NULL,
     version INTEGER NOT NULL CHECK (version >= 1),
     updated_at INTEGER NOT NULL,
     updated_by TEXT NOT NULL CHECK (length(updated_by) > 0)
   )`,
  `ALTER TABLE goals
     ADD COLUMN settings TEXT NOT NULL DEFAULT '${BUILT_IN_GOAL_SETTINGS_0005}'`,
  `ALTER TABLE goals
     ADD COLUMN settings_origin TEXT NOT NULL DEFAULT '"built_in"'`,
  `ALTER TABLE goals
     ADD COLUMN settings_baseline TEXT NOT NULL DEFAULT '${BUILT_IN_GOAL_SETTINGS_0005}'`,
  `ALTER TABLE goals
     ADD COLUMN settings_version INTEGER NOT NULL DEFAULT 1
       CHECK (settings_version >= 1)`,
  `ALTER TABLE goals
     ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1))`,
  `ALTER TABLE goals ADD COLUMN status_changed_at INTEGER`,
);

/**
 * `0006` — a target's edits of bit's agent definitions and handoff briefs (goal-loop slice 3).
 *
 * **Goal-loop's `0005`, renumbered and otherwise byte for byte** (goal port P2), for the
 * reason `0005` above gives.
 *
 * **Rows store edits only.** A built-in nobody has edited on a target has no row, and every
 * message is built from bit's own text (`@bit/prompts`).
 *
 * **A definition's parts are stored one by one** (fix 1): its description and each moment's
 * text (`opening`, `follow_up`, `resume`) each have a column, `NULL` while that part follows
 * bit's text — so editing only the opening leaves the follow-up and the resume following bit,
 * bit's later changes included. Each part carries the revision of bit's text it started from
 * (`<part>_revision`), so "bit's text changed since your edit" is tracked for the parts the
 * operator actually edited. A row also holds the definition's `role` and an `archived` flag,
 * both there for the custom challengers and workers of a later slice.
 *
 * A brief has one part: `text` and `based_on_revision`.
 *
 * Both tables hold `version`, the concurrency token every save and reset is checked against,
 * and who saved last and when. **Reset keeps the row** with every part `NULL`, so `version`
 * keeps counting rather than starting again at 1, which would let an editor holding an old
 * token save over a newer edit.
 */
const promptEdits = statements(
  `CREATE TABLE agent_definition_edits (
     target_id TEXT NOT NULL,
     definition_id TEXT NOT NULL CHECK (length(definition_id) > 0),
     role TEXT NOT NULL
       CHECK (role IN ('importer', 'goal', 'main', 'worker', 'challenger')),
     description TEXT,
     description_revision TEXT,
     opening TEXT,
     opening_revision TEXT,
     follow_up TEXT,
     follow_up_revision TEXT,
     resume TEXT,
     resume_revision TEXT,
     archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
     version INTEGER NOT NULL CHECK (version >= 1),
     edited_at INTEGER NOT NULL,
     edited_by TEXT NOT NULL CHECK (length(edited_by) > 0),
     PRIMARY KEY (target_id, definition_id)
   )`,
  `CREATE TABLE brief_edits (
     target_id TEXT NOT NULL,
     brief_id TEXT NOT NULL CHECK (length(brief_id) > 0),
     text TEXT,
     based_on_revision TEXT,
     version INTEGER NOT NULL CHECK (version >= 1),
     edited_at INTEGER NOT NULL,
     edited_by TEXT NOT NULL CHECK (length(edited_by) > 0),
     PRIMARY KEY (target_id, brief_id)
   )`,
);

/**
 * `0007` — the planner chain (goal-loop slice 4a).
 *
 * - **`round_stages`**: one row per stage of a round's chain, written when the round opens,
 *   so the chain a round runs is fixed then (a settings change applies from the next round).
 *   Each row keeps its chain row as the round began — definition, one-line brief, pill — and,
 *   once it runs, what actually ran (instance, provider, model, thinking), its harness
 *   session, its status and why it was skipped, and **the exact message it was sent**
 *   (`message`), which the Briefing button on the Planner tab shows read-only.
 * - **`round_drafts`** and **`draft_suggestions`**: what challengers saved, per stage. Text
 *   output is never parsed: a draft exists only because `save_draft` wrote it. A draft's
 *   `intent_id` is the intent the main agent promoted it to or closed it as.
 * - **`planner_rounds`** gains the settings the round runs under (`chain`, JSON: the chain,
 *   intents per round, approval, End as not met after, the default worker) and its "nothing
 *   new" verdict, the streak it is part of and the graph sequence at its settlement.
 *   Rounds from before this migration have `chain` NULL and show one stage-less row.
 * - **`intents`** gains `promotion`, `workers` and `closure` (JSON, see `contracts/intent.ts`).
 *   The new status `closed_by_planner` needs no column change: `status` carries no CHECK.
 * - **`goals`** gains `ended_round_id`: the round whose planner finished it.
 */
const plannerChain = statements(
  `CREATE TABLE round_stages (
     round_id TEXT NOT NULL REFERENCES planner_rounds(id),
     stage INTEGER NOT NULL CHECK (stage >= 1),
     kind TEXT NOT NULL CHECK (kind IN ('challenger', 'main')),
     definition_id TEXT NOT NULL CHECK (length(definition_id) > 0),
     brief TEXT NOT NULL,
     pill_harness TEXT,
     pill_model TEXT,
     pill_thinking TEXT,
     status TEXT NOT NULL DEFAULT 'waiting'
       CHECK (status IN ('waiting', 'running', 'done', 'skipped', 'interrupted', 'not_run')),
     failure TEXT,
     harness_session_id TEXT,
     harness_instance_id TEXT,
     provider_id TEXT,
     model_id TEXT,
     thinking TEXT,
     message TEXT,
     given_drafts INTEGER NOT NULL DEFAULT 0,
     given_suggestions INTEGER NOT NULL DEFAULT 0,
     started_at INTEGER,
     ended_at INTEGER,
     PRIMARY KEY (round_id, stage)
   )`,
  `CREATE TABLE round_drafts (
     id TEXT PRIMARY KEY,
     round_id TEXT NOT NULL REFERENCES planner_rounds(id),
     goal_id TEXT NOT NULL REFERENCES goals(id),
     target_id TEXT NOT NULL,
     stage INTEGER NOT NULL CHECK (stage >= 1),
     thesis TEXT NOT NULL,
     conditions TEXT NOT NULL,
     requests TEXT NOT NULL,
     why_new TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     intent_id TEXT REFERENCES intents(id)
   )`,
  `CREATE INDEX round_drafts_round_idx ON round_drafts(round_id, stage, created_at)`,
  `CREATE TABLE draft_suggestions (
     id TEXT PRIMARY KEY,
     draft_id TEXT NOT NULL REFERENCES round_drafts(id),
     round_id TEXT NOT NULL REFERENCES planner_rounds(id),
     stage INTEGER NOT NULL CHECK (stage >= 1),
     text TEXT NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  `CREATE INDEX draft_suggestions_draft_idx ON draft_suggestions(draft_id, created_at)`,
  `ALTER TABLE planner_rounds ADD COLUMN chain TEXT`,
  `ALTER TABLE planner_rounds
     ADD COLUMN nothing_new INTEGER CHECK (nothing_new IN (0, 1))`,
  `ALTER TABLE planner_rounds
     ADD COLUMN nothing_new_streak INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE planner_rounds ADD COLUMN ended_at_sequence INTEGER`,
  `ALTER TABLE intents ADD COLUMN promotion TEXT`,
  `ALTER TABLE intents ADD COLUMN workers TEXT`,
  `ALTER TABLE intents ADD COLUMN closure TEXT`,
  `ALTER TABLE goals ADD COLUMN ended_round_id TEXT`,
);

/**
 * `0008` — steers queued for a round's main agent, held durably (goal-loop slice 4a, fix 2).
 *
 * A steer sent while a round's challengers run waits for that round's main agent. Until
 * fix 2 that wait lived only in the server's memory, so a Stop round, a skipped main stage
 * or a restart dropped it while the record already said "steered". Now each one is a row:
 *
 * - written when it is queued, with the receipt and a `plan.round.steer.queued` event, in
 *   one transaction — nothing claims it was steered yet;
 * - `delivered` once the main agent's opening carrying it is accepted, or it is sent as a
 *   late steer, and only then is `plan.round.steered` written;
 * - `not_delivered` with a `reason` when the round ends with it still queued (the round
 *   stopped, its main stage skipped, the round failed, the harness refused it) or the
 *   startup sweep finds it left by a stopped server, with `plan.round.steer.not_delivered`.
 *
 * The directive text is kept, because an operator told "not delivered" needs to know what
 * was lost. A not-delivered steer never moves to a later round on its own.
 */
const roundSteers = statements(
  `CREATE TABLE round_steers (
     message_id TEXT PRIMARY KEY,
     round_id TEXT NOT NULL REFERENCES planner_rounds(id),
     goal_id TEXT NOT NULL REFERENCES goals(id),
     target_id TEXT NOT NULL,
     caller_scope TEXT NOT NULL CHECK (length(caller_scope) > 0),
     operation_id TEXT NOT NULL CHECK (length(operation_id) > 0),
     directive TEXT NOT NULL CHECK (length(directive) > 0),
     urgency TEXT NOT NULL CHECK (urgency IN ('queued', 'preemptive')),
     state TEXT NOT NULL DEFAULT 'queued'
       CHECK (state IN ('queued', 'delivered', 'not_delivered')),
     reason TEXT,
     queued_at INTEGER NOT NULL,
     settled_at INTEGER,
     CHECK ((state = 'not_delivered') = (reason IS NOT NULL))
   )`,
  `CREATE INDEX round_steers_round_idx ON round_steers(round_id, state, queued_at)`,
  `CREATE INDEX round_steers_goal_idx ON round_steers(goal_id, queued_at)`,
);

/**
 * `0009` — the planner channels (goal-loop slice 4b, its `0008`): questions a round's main agent asks the
 * operator, and notes the operator sends the planner from the goal chat.
 *
 * - `planner_questions` — one row per `ask_operator`, numbered per goal. It stores the round
 *   and stage that asked, the text, the suggested answers and the intents it concerns (JSON
 *   arrays), `why`, and its state. A question never holds anything back.
 * - `planner_question_answers` — every answer a question received, kept: the current one has
 *   `reopened_at` null, and a Reopen stamps it rather than deleting it, so the earlier answer
 *   stays on the record.
 * - `planner_notes` — one row per `send_planner_note`, numbered per goal ("Note #3"). It is
 *   `waiting` until a main agent's `resolve_planner_note` succeeds; then it holds the outcome,
 *   the reason, the intents it became and the round that resolved it. The CHECKs make
 *   "resolved" and "has a resolving round" one fact, and a decline without a reason
 *   unwritable.
 * - `round_notes` — the notes a round took when it opened, written in `openRound`'s
 *   transaction: the round's set, fixed like its chain. A note a round did not resolve stays
 *   `waiting` and is taken again by the next round, so a note may have several rows here.
 */
const plannerChannels = statements(
  `CREATE TABLE planner_questions (
     id TEXT PRIMARY KEY,
     goal_id TEXT NOT NULL REFERENCES goals(id),
     target_id TEXT NOT NULL,
     number INTEGER NOT NULL CHECK (number >= 1),
     round_id TEXT NOT NULL REFERENCES planner_rounds(id),
     stage INTEGER NOT NULL CHECK (stage >= 1),
     caller_scope TEXT NOT NULL CHECK (length(caller_scope) > 0),
     operation_id TEXT NOT NULL CHECK (length(operation_id) > 0),
     question TEXT NOT NULL CHECK (length(question) > 0),
     suggested_answers TEXT NOT NULL DEFAULT '[]',
     why TEXT NOT NULL,
     intent_ids TEXT NOT NULL DEFAULT '[]',
     state TEXT NOT NULL DEFAULT 'open'
       CHECK (state IN ('open', 'answered', 'withdrawn')),
     asked_at INTEGER NOT NULL,
     UNIQUE (goal_id, number)
   )`,
  `CREATE INDEX planner_questions_goal_idx ON planner_questions(goal_id, state)`,
  `CREATE INDEX planner_questions_round_idx ON planner_questions(round_id)`,
  `CREATE TABLE planner_question_answers (
     id TEXT PRIMARY KEY,
     question_id TEXT NOT NULL REFERENCES planner_questions(id),
     answer TEXT NOT NULL CHECK (length(answer) > 0),
     caller_scope TEXT NOT NULL CHECK (length(caller_scope) > 0),
     operation_id TEXT NOT NULL CHECK (length(operation_id) > 0),
     harness_session_id TEXT,
     answered_at INTEGER NOT NULL,
     reopened_at INTEGER
   )`,
  `CREATE INDEX planner_question_answers_question_idx
     ON planner_question_answers(question_id, answered_at)`,
  `CREATE TABLE planner_notes (
     id TEXT PRIMARY KEY,
     goal_id TEXT NOT NULL REFERENCES goals(id),
     target_id TEXT NOT NULL,
     number INTEGER NOT NULL CHECK (number >= 1),
     caller_scope TEXT NOT NULL CHECK (length(caller_scope) > 0),
     operation_id TEXT NOT NULL CHECK (length(operation_id) > 0),
     text TEXT NOT NULL CHECK (length(text) > 0),
     intent_ids TEXT NOT NULL DEFAULT '[]',
     harness_session_id TEXT,
     sent_at INTEGER NOT NULL,
     state TEXT NOT NULL DEFAULT 'waiting'
       CHECK (state IN ('waiting', 'adopted', 'declined')),
     outcome_reason TEXT,
     resolved_intent_ids TEXT,
     resolved_round_id TEXT REFERENCES planner_rounds(id),
     resolved_at INTEGER,
     CHECK ((state = 'waiting') = (resolved_round_id IS NULL)),
     CHECK ((state = 'waiting') = (resolved_at IS NULL)),
     CHECK (state <> 'declined' OR length(trim(coalesce(outcome_reason, ''))) > 0),
     UNIQUE (goal_id, number)
   )`,
  `CREATE INDEX planner_notes_goal_idx ON planner_notes(goal_id, state)`,
  `CREATE TABLE round_notes (
     round_id TEXT NOT NULL REFERENCES planner_rounds(id),
     note_id TEXT NOT NULL REFERENCES planner_notes(id),
     PRIMARY KEY (round_id, note_id)
   )`,
  `CREATE INDEX round_notes_note_idx ON round_notes(note_id)`,
);

/**
 * `0010` — the conversation turns in flight (goal port P4 fix 1, M2): one row per harness
 * session of a goal chat or an importer chat while a turn bit sent into it has not gone
 * idle. Written before the message goes to the harness, deleted when the harness says the
 * session went idle, and **left alone by a server stop**, so it is what a restart reads to
 * tell a chat cut off mid-turn (owed the restart note) from one that was idle (owed nothing).
 * A conversation records no outcome of its own, and the harness answers the same
 * `abandoned` for both.
 */
const conversationTurns = statements(
  `CREATE TABLE conversation_turns (
     harness_session_id TEXT PRIMARY KEY CHECK (length(harness_session_id) > 0),
     target_id TEXT NOT NULL,
     opened_at INTEGER NOT NULL
   )`,
);

/**
 * `0011` — intent outcomes and the worker chain (goal-loop slice 5a's `0009`, the same SQL;
 * renumbered for main, where `0010` is `conversation_turns`). The `migration_0009`
 * operation on the events it writes is goal-loop's spelling, kept so the SQL stays identical.
 *
 * **Statuses.** `answered` and `abandoned` are retired:
 * - an `answered` intent gets the outcome its observations derive (`contracts/intent.ts`,
 *   `deriveIntentOutcome`): at least one positive → `completed_positive`, otherwise at least
 *   one inconclusive → `completed_inconclusive`, otherwise `completed_negative`. Its
 *   `completed_at` is its last attempt's end, or its creation when none is recorded. bit only
 *   ever wrote `answered` with an observation under it, but a row seeded by hand without one
 *   (seen in a review database) has no evidence to derive from: it becomes `open`, because
 *   an absence of evidence is not an outcome, with an `intent.reopened_without_outcome`
 *   event so its history says why.
 * - an `abandoned` intent becomes `rejected`, with the reason "Abandoned before outcomes
 *   existed" and the time of its `intent.abandoned` event (its creation when none is found).
 * - every other status keeps its meaning and its spelling.
 *
 * **Intents** gain `rejection` (JSON `{reason, at}`), `suggested_workers` (JSON, the workers
 * the operator added to the end of the chain), `chain_run` (how many times its chain was
 * started), `chain_next` (the next worker of the running chain, 0-based, or `NULL` when no
 * chain is running) and `completed_at`.
 *
 * **Attempts** gain their place in a chain (`chain_run`, `chain_index`, and `worker`: the
 * chain worker it ran as, JSON), their handoff summary (`handoff_state`, `handoff_summary`,
 * `handoff_reason`), the operator's stop (`stopped_at`, `stop_reason`), a technical
 * `failure`, `resumed_from` (the attempt Resume in another worker… continued) and
 * `start_refusal` (why a start whose row was written never ran).
 *
 * **`attempt_steers`**: a steer the main agent delivered into a running attempt, written
 * only once the harness accepted it (deliver, then record). One per attempt per round.
 *
 * **`events_subject_idx`**: an intent's history is read as the events whose subject it is.
 */
const workerChain = statements(
  `ALTER TABLE intents ADD COLUMN rejection TEXT`,
  `ALTER TABLE intents ADD COLUMN suggested_workers TEXT`,
  `ALTER TABLE intents ADD COLUMN chain_run INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE intents ADD COLUMN chain_next INTEGER`,
  `ALTER TABLE intents ADD COLUMN completed_at INTEGER`,
  // An `answered` intent with no observation is sent to Open below; its history says why
  // (fix 1 nit). One `intent.reopened_without_outcome` event each, numbered on from the
  // event cursor (or the highest sequence written, if a row was seeded past it).
  `CREATE TEMP TABLE reopened_without_outcome AS
     SELECT id, target_id,
       ROW_NUMBER() OVER (ORDER BY created_at, id) AS n
     FROM intents
     WHERE status = 'answered'
       AND NOT EXISTS (SELECT 1 FROM observations
                        WHERE observations.intent_id = intents.id)`,
  `INSERT INTO events (id, sequence, target_id, kind, payload, caller_scope,
       intent_id, attempt_id, operation, operation_id, subject_id, recorded_at)
     SELECT printf('evt_%06d', base.value + reopened.n), base.value + reopened.n,
       reopened.target_id, 'intent.reopened_without_outcome', '{}', NULL,
       reopened.id, NULL, 'migration_0009', NULL, reopened.id,
       CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
     FROM reopened_without_outcome AS reopened,
       (SELECT MAX(
          COALESCE((SELECT value FROM sequence_cursor WHERE name = 'events'), 0),
          COALESCE((SELECT MAX(sequence) FROM events), 0)) AS value) AS base`,
  `INSERT INTO sequence_cursor (name, value)
     SELECT 'events', MAX(sequence) FROM events
     WHERE EXISTS (SELECT 1 FROM reopened_without_outcome)
     HAVING MAX(sequence) IS NOT NULL
     ON CONFLICT(name) DO UPDATE SET value = MAX(value, excluded.value)`,
  `DROP TABLE reopened_without_outcome`,
  `UPDATE intents SET
       status = CASE
         WHEN EXISTS (SELECT 1 FROM observations
                       WHERE observations.intent_id = intents.id
                         AND observations.outcome = 'positive')
           THEN 'completed_positive'
         WHEN EXISTS (SELECT 1 FROM observations
                       WHERE observations.intent_id = intents.id
                         AND observations.outcome = 'inconclusive')
           THEN 'completed_inconclusive'
         WHEN EXISTS (SELECT 1 FROM observations
                       WHERE observations.intent_id = intents.id)
           THEN 'completed_negative'
         ELSE 'open'
       END,
       completed_at = CASE
         WHEN EXISTS (SELECT 1 FROM observations
                       WHERE observations.intent_id = intents.id)
           THEN COALESCE(
             (SELECT MAX(attempts.ended_at) FROM attempts
               WHERE attempts.intent_id = intents.id),
             intents.created_at)
         ELSE NULL
       END
     WHERE status = 'answered'`,
  `UPDATE intents SET
       status = 'rejected',
       rejection = json_object(
         'reason', 'Abandoned before outcomes existed',
         'at', COALESCE(
           (SELECT MAX(events.recorded_at) FROM events
             WHERE events.kind = 'intent.abandoned'
               AND events.subject_id = intents.id),
           intents.created_at))
     WHERE status = 'abandoned'`,
  `ALTER TABLE attempts ADD COLUMN chain_run INTEGER`,
  `ALTER TABLE attempts ADD COLUMN chain_index INTEGER`,
  `ALTER TABLE attempts ADD COLUMN worker TEXT`,
  `ALTER TABLE attempts ADD COLUMN handoff_state TEXT
     CHECK (handoff_state IS NULL
            OR handoff_state IN ('pending', 'stored', 'missing', 'not_asked'))`,
  `ALTER TABLE attempts ADD COLUMN handoff_summary TEXT`,
  `ALTER TABLE attempts ADD COLUMN handoff_reason TEXT`,
  `ALTER TABLE attempts ADD COLUMN stopped_at INTEGER`,
  `ALTER TABLE attempts ADD COLUMN stop_reason TEXT`,
  `ALTER TABLE attempts ADD COLUMN failure TEXT`,
  `ALTER TABLE attempts ADD COLUMN resumed_from TEXT REFERENCES attempts(id)`,
  // Why a start that wrote its row never ran (fix 2, M-1): the attempt is `failed`, and its
  // history says it could not start rather than that it started.
  `ALTER TABLE attempts ADD COLUMN start_refusal TEXT`,
  `CREATE TABLE attempt_steers (
     message_id TEXT PRIMARY KEY,
     attempt_id TEXT NOT NULL REFERENCES attempts(id),
     round_id TEXT NOT NULL REFERENCES planner_rounds(id),
     goal_id TEXT NOT NULL REFERENCES goals(id),
     target_id TEXT NOT NULL,
     caller_scope TEXT NOT NULL CHECK (length(caller_scope) > 0),
     operation_id TEXT NOT NULL CHECK (length(operation_id) > 0),
     message TEXT NOT NULL CHECK (length(message) > 0),
     delivered_at INTEGER NOT NULL,
     UNIQUE (attempt_id, round_id)
   )`,
  `CREATE INDEX attempt_steers_goal_idx ON attempt_steers(goal_id, delivered_at)`,
  // An intent's history is the events whose subject it is (the Intents tab's History).
  `CREATE INDEX events_subject_idx ON events(subject_id, sequence)`,
);

/**
 * `0012` — the worker definition each attempt ran as (goal-loop slice 5b's `0010`, fix 1, M1;
 * the same SQL, renumbered for main, where `0010` is `conversation_turns`).
 *
 * Recorded on every start, like its harness and model: Resume in another worker… may run a
 * chain worker as another definition, and the Intents tab must credit the attempt to the one
 * that ran. An attempt from before has its stored chain worker's definition (`worker`, which
 * already carried a Resume's override), or bit's built-in `worker` when it has none.
 */
const attemptDefinition = statements(
  `ALTER TABLE attempts ADD COLUMN definition_id TEXT`,
  `UPDATE attempts SET definition_id = COALESCE(
       CASE WHEN worker IS NOT NULL AND json_valid(worker)
            THEN json_extract(worker, '$.definitionId') END,
       'worker')`,
);

/**
 * `0013` — several goal-agent sessions per goal (goal-loop slice 6a's `0011`, the same SQL;
 * goal port P7).
 *
 * - **`goal_sessions` is rebuilt keyed by its own `id`**, a goal-agent session id, where it
 *   was keyed by `goal_id` (one session per goal). A goal now has several, each its own
 *   harness session, credential and directory. The one row a goal had keeps the goal's id as
 *   its session id, so its directory (`goal/<goalId>/`) and its harness session go on
 *   resuming; new sessions mint `gas_…`. `last_active_at` orders the picker; `ended_at` and
 *   `ended_reason` record a session ended from the picker (or with its goal). Nothing
 *   references the old table, so it is dropped and the new one renamed in its place.
 * - **`goal_critical_actions`**: what a goal-agent session asked the operator to approve —
 *   a critical message to a worker or a worker stop — and what came of it. A `pending` row
 *   puts "Needs your attention" on the goal until it is answered.
 * - **`attempt_goal_messages`**: a message a goal-agent session delivered into a running
 *   attempt (`message_worker`), written only once the harness took it, with the session and,
 *   for a critical one, the approval it was sent under.
 */
const goalAgentSessions = statements(
  `CREATE TABLE goal_sessions_rebuilt (
     id TEXT PRIMARY KEY,
     goal_id TEXT NOT NULL REFERENCES goals(id),
     target_id TEXT NOT NULL,
     harness_session_id TEXT NOT NULL,
     harness_instance_id TEXT,
     model TEXT,
     model_options TEXT,
     opened_at INTEGER NOT NULL,
     last_active_at INTEGER NOT NULL,
     ended_at INTEGER,
     ended_reason TEXT CHECK (ended_reason IN ('operator', 'goal_ended')),
     CHECK ((ended_at IS NULL) = (ended_reason IS NULL))
   )`,
  `INSERT INTO goal_sessions_rebuilt (id, goal_id, target_id, harness_session_id,
       harness_instance_id, model, model_options, opened_at, last_active_at)
     SELECT goal_id, goal_id, target_id, harness_session_id, harness_instance_id, model,
       model_options, opened_at, opened_at
     FROM goal_sessions`,
  `DROP TABLE goal_sessions`,
  `ALTER TABLE goal_sessions_rebuilt RENAME TO goal_sessions`,
  `CREATE INDEX goal_sessions_goal_idx ON goal_sessions(goal_id, last_active_at)`,
  `CREATE INDEX goal_sessions_target_idx ON goal_sessions(target_id, last_active_at)`,
  `CREATE TABLE goal_critical_actions (
     id TEXT PRIMARY KEY,
     goal_id TEXT NOT NULL REFERENCES goals(id),
     target_id TEXT NOT NULL,
     goal_session_id TEXT NOT NULL REFERENCES goal_sessions(id),
     kind TEXT NOT NULL CHECK (kind IN ('message', 'stop')),
     attempt_id TEXT NOT NULL REFERENCES attempts(id),
     intent_id TEXT NOT NULL REFERENCES intents(id),
     caller_scope TEXT NOT NULL CHECK (length(caller_scope) > 0),
     operation_id TEXT NOT NULL CHECK (length(operation_id) > 0),
     message TEXT,
     why TEXT NOT NULL,
     state TEXT NOT NULL DEFAULT 'pending'
       CHECK (state IN ('pending', 'approved', 'read_only', 'denied', 'dismissed',
                        'withdrawn')),
     outcome TEXT,
     requested_at INTEGER NOT NULL,
     settled_at INTEGER,
     CHECK ((kind = 'message') = (message IS NOT NULL)),
     CHECK ((state = 'pending') = (settled_at IS NULL)),
     UNIQUE (caller_scope, operation_id)
   )`,
  `CREATE INDEX goal_critical_actions_goal_idx
     ON goal_critical_actions(goal_id, state)`,
  `CREATE INDEX goal_critical_actions_attempt_idx
     ON goal_critical_actions(attempt_id, requested_at)`,
  `CREATE TABLE attempt_goal_messages (
     message_id TEXT PRIMARY KEY,
     attempt_id TEXT NOT NULL REFERENCES attempts(id),
     goal_id TEXT NOT NULL REFERENCES goals(id),
     target_id TEXT NOT NULL,
     goal_session_id TEXT NOT NULL REFERENCES goal_sessions(id),
     caller_scope TEXT NOT NULL CHECK (length(caller_scope) > 0),
     operation_id TEXT NOT NULL CHECK (length(operation_id) > 0),
     message TEXT NOT NULL CHECK (length(message) > 0),
     why TEXT NOT NULL,
     critical INTEGER NOT NULL CHECK (critical IN (0, 1)),
     action_id TEXT REFERENCES goal_critical_actions(id),
     delivered_at INTEGER NOT NULL,
     CHECK ((critical = 1) = (action_id IS NOT NULL))
   )`,
  `CREATE INDEX attempt_goal_messages_attempt_idx
     ON attempt_goal_messages(attempt_id, delivered_at)`,
);

/**
 * `0014`: **one claim per critical action** (goal-loop slice 6a's `0012`, fix 2; the same SQL). An Approve once or a Stop
 * worker does harness work — it delivers a message or stops a worker — before the row can
 * say what came of it, so it first *claims* the pending row: `claim` names what it is doing
 * (`approving`, `stopping`) and `claimed_at` when. Every other settling — a denial, a
 * dismissal, End session, the goal ending, the attempt settling, the startup sweep — moves
 * only a `pending` row **with no claim**, and the claimer's own settling moves only the row
 * it claimed. So a message approved once is delivered at most once, and a row never says
 * "withdrawn, nothing was sent" about a message that was. A claim still on a pending row at
 * startup was cut by the server stopping mid-act: the sweep records that outcome as
 * uncertain rather than as withdrawn.
 *
 * Columns, not a new `state` value: `state`'s CHECK is on the table, and rebuilding a table
 * `attempt_goal_messages` references needs the foreign keys off, which a migration's
 * transaction cannot switch.
 */
const criticalActionClaims = statements(
  `ALTER TABLE goal_critical_actions ADD COLUMN claim TEXT
     CHECK (claim IS NULL OR claim IN ('approving', 'stopping'))`,
  `ALTER TABLE goal_critical_actions ADD COLUMN claimed_at INTEGER`,
);

/**
 * `0015`: **whether the goal agent was told** what came of each critical action (goal-loop
 * slice 6a's `0013`, fix 4; the same SQL). bit tells a session only while this process holds it; an answer settled while it
 * is dormant, or one a stopping server could not deliver, was otherwise lost. `agent_told_at`
 * is set when bit's answer reached the session, and the session's resume note names every
 * settled action without it.
 */
const criticalActionTold = statements(
  `ALTER TABLE goal_critical_actions ADD COLUMN agent_told_at INTEGER`,
);

/**
 * `0016`: **agent definitions move to files** (goal port slice F, the operator's decision of
 * 2026-11-20).
 *
 * - **`agent_sets`**, one row per target: the folder it reads its agent definition files
 *   from, and the set it last loaded from there — the agents (JSON: name, role, description,
 *   persona, file), the files refused with why, and the error of a last load that read
 *   nothing. Refresh is the only read, so this row is what every session starts from, across
 *   restarts too.
 * - **`retired_prompt_edits`**: every row of the two tables the in-app editor wrote, copied
 *   as they were, with `written_at` unset. The server's startup writes each target's out as
 *   files into its agent definitions folder — a filesystem write, which must not happen inside
 *   this migration's transaction — and stamps `written_at`, so nothing the operator made is
 *   lost and it is written once.
 * - `agent_definition_edits` and `brief_edits` are dropped: definitions are files now, and
 *   briefs and openings are bit's code.
 * - `goal_sessions.system_prompt` and `import_sessions.system_prompt`: the system prompt a
 *   session was opened with, so a resume passes the same text (null: opened before files).
 */
const agentFiles = statements(
  `CREATE TABLE agent_sets (
     target_id TEXT PRIMARY KEY,
     folder TEXT NOT NULL CHECK (length(folder) > 0),
     loaded_at INTEGER,
     agents TEXT NOT NULL DEFAULT '[]',
     problems TEXT NOT NULL DEFAULT '[]',
     error TEXT
   )`,
  `CREATE TABLE retired_prompt_edits (
     target_id TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('definition', 'brief')),
     record_id TEXT NOT NULL,
     role TEXT,
     description TEXT,
     opening TEXT,
     follow_up TEXT,
     resume TEXT,
     text TEXT,
     archived INTEGER NOT NULL DEFAULT 0,
     written_at INTEGER,
     PRIMARY KEY (target_id, kind, record_id)
   )`,
  `INSERT INTO retired_prompt_edits
     (target_id, kind, record_id, role, description, opening, follow_up, resume, archived)
   SELECT target_id, 'definition', definition_id, role, description, opening, follow_up,
          resume, archived
     FROM agent_definition_edits`,
  `INSERT INTO retired_prompt_edits (target_id, kind, record_id, text)
   SELECT target_id, 'brief', brief_id, text FROM brief_edits WHERE text IS NOT NULL`,
  `DROP TABLE agent_definition_edits`,
  `DROP TABLE brief_edits`,
  `ALTER TABLE goal_sessions ADD COLUMN system_prompt TEXT`,
  `ALTER TABLE import_sessions ADD COLUMN system_prompt TEXT`,
);

/**
 * `0017`: **the loop runs by itself** (goal-loop slice 6c's `0014_auto_loop`, same SQL; goal
 * port B1).
 *
 * - A round records **what started it**: `started_by` (`plan_next`, `goal_agent`,
 *   `heartbeat`, `intent_completed`) and, for the last, `started_for` — the intents whose
 *   outcome started it, as a JSON array. Both null on a round from before: nothing recorded
 *   why it began, and a guess would be invented provenance.
 * - A settled round that found nothing new **while work was in flight** neither counts
 *   toward "End as not met after" nor resets the streak: `nothing_new_in_flight` says so.
 *   0 on every round before, which counted as they did.
 * - An attempt the loop **started by itself** is `started_automatically` (automatic
 *   dispatch). 0 on every attempt before: each was started by the operator or a chain.
 * - An attempt **a planner round stopped** (`stop_attempt`): `stopped_by` says who stopped
 *   it, `stop_message` holds the message the main agent sent the worker, `stop_round_id`
 *   the round, and `stop_message_id` the message's derived id, which makes a retried call
 *   answer the stop it made rather than stopping twice. Every stop before was the
 *   operator's, so `stopped_by` is backfilled `operator` where `stopped_at` is set.
 */
const autoLoop = statements(
  `ALTER TABLE planner_rounds ADD COLUMN started_by TEXT
     CHECK (started_by IS NULL OR started_by IN
       ('plan_next', 'goal_agent', 'heartbeat', 'intent_completed'))`,
  `ALTER TABLE planner_rounds ADD COLUMN started_for TEXT`,
  `ALTER TABLE planner_rounds ADD COLUMN nothing_new_in_flight INTEGER NOT NULL
     DEFAULT 0 CHECK (nothing_new_in_flight IN (0, 1))`,
  `ALTER TABLE attempts ADD COLUMN started_automatically INTEGER NOT NULL
     DEFAULT 0 CHECK (started_automatically IN (0, 1))`,
  `ALTER TABLE attempts ADD COLUMN stopped_by TEXT
     CHECK (stopped_by IS NULL OR stopped_by IN ('operator', 'planner'))`,
  `ALTER TABLE attempts ADD COLUMN stop_message TEXT`,
  `ALTER TABLE attempts ADD COLUMN stop_round_id TEXT`,
  `ALTER TABLE attempts ADD COLUMN stop_message_id TEXT`,
  `UPDATE attempts SET stopped_by = 'operator' WHERE stopped_at IS NOT NULL`,
);

/**
 * `0018`: **per-attempt folders and a per-target cap** (goal port W1, operator decision
 * 2026-11-21: the one-worker-per-folder rule is gone).
 *
 * - `attempts.folder`: the attempt's own working folder, `<workspace>/attempts/<id>/`, which
 *   its session ran in. Null on every attempt before (they ran in the target's folder
 *   itself) and on a target without a folder of its own. Recorded rather than derived: a
 *   target's folder can be moved, and the folder an attempt ran in is a fact about it.
 * - `target_settings`: one row per target, `max_concurrent` = "Run at most (whole target)",
 *   how many attempts of all the target's goals may run at once. No row means the default,
 *   1 — what the folder rule allowed before, so no target starts running more by itself.
 */
const attemptFolders = statements(
  `ALTER TABLE attempts ADD COLUMN folder TEXT`,
  `CREATE TABLE target_settings (
     target_id TEXT PRIMARY KEY,
     max_concurrent INTEGER NOT NULL CHECK (max_concurrent >= 1),
     updated_at INTEGER NOT NULL
   )`,
);

/**
 * `0019`: **which assets an observation tested, and which it needed** (goal port G1,
 * operator decision 2026-11-21).
 *
 * Before this an observation pointed to its intent and attempt only: the endpoint it tested
 * lived as free text in `setup` and `cases`, and `asset_discoveries` says who *found* an
 * asset, not who *tested* it. `observation_assets` is the edge between the two graphs:
 *
 * - `relation` — `tested`: the request the observation's tested claim is about; `used`: a
 *   supporting call the test needed (a login, a token, a setup step). Not `role`, which
 *   `assets`' commentary uses for who called an endpoint and deliberately keeps out of
 *   identity: the same endpoint tested as two actors is one asset with one `tested` link.
 * - The key is `(observation_id, asset_id, relation)`: one observation may test an endpoint
 *   and use it too (two rows), and a duplicate in one call collapses onto one. Links are per
 *   observation, not per case — a case's actions already name their endpoints as text.
 * - Both sides are real foreign keys. The **same-target** rule (an observation links only
 *   its own target's assets) needs a two-table join, so, like `intent_anchors`' same-goal
 *   rule, it is checked in the write transaction with an instructive refusal.
 * - Written only with the observation, in its transaction (`record_observation`'s `assets`),
 *   so a link is as immutable as the observation it belongs to. There is **no backfill**:
 *   an observation recorded before this has no links, and its text is not mined for any.
 * - `observation_assets_asset_idx` is the asset side's axis: "which observations tested this
 *   endpoint" (`list_assets`, the Assets view, the planner's untested-endpoints block). The
 *   observation side is served by the primary key.
 */
const observationAssets = statements(
  `CREATE TABLE observation_assets (
     observation_id TEXT NOT NULL REFERENCES observations(id),
     asset_id TEXT NOT NULL REFERENCES assets(id),
     relation TEXT NOT NULL CHECK (relation IN ('tested', 'used')),
     created_at INTEGER NOT NULL,
     PRIMARY KEY (observation_id, asset_id, relation)
   )`,
  `CREATE INDEX observation_assets_asset_idx ON observation_assets(asset_id)`,
);

/**
 * `0020`: **the order an observation's links were sent in** (goal port G2, G1 review L1).
 *
 * `0019` keyed a link set by `(observation, asset, relation)` and every row of one
 * observation shares its `created_at`, so the order the worker gave — login, then token,
 * then coupon — was kept only in the call's result. The planner briefing's coverage index
 * names a multi-asset observation's flow (`[flow: POST /login → POST /cart → GET /orders/{id}]`),
 * and a flow is that order. `position` is the link's place among the call's links after
 * duplicates collapse, from 0. **Nullable, with no backfill**: a link written before this
 * has no recorded order and reads in `0019`'s order (relation, then identity), after any
 * positioned one — which for one observation never mixes, since all its links are written
 * in one call.
 */
const observationAssetPosition = statements(
  `ALTER TABLE observation_assets ADD COLUMN position INTEGER`,
);

/**
 * `0021`: **the point a round's briefing was prepared** (goal port G2 fix 2, G2 review 2 M1).
 *
 * "What changed since the previous round" — the opening's block and the briefing's
 * `since_last_round` — is measured from the moment the previous round's planner was briefed,
 * not from the moment that round ended: an observation recorded while a round runs was in
 * no briefing that round's planner read, so the next round must list it and print it in
 * full. `briefed_at_sequence` is the observation sequence read before the round's opening and
 * briefing were read, and `briefed_at` the clock at that moment — both lower bounds, so
 * anything they might have missed counts as changed. **Nullable, with no backfill**: a round
 * from before this has none, and is measured from its start (`started_at_sequence`,
 * `started_at`), which is read after its briefing and is the nearest recorded point.
 */
const roundBriefedAt = statements(
  `ALTER TABLE planner_rounds ADD COLUMN briefed_at_sequence INTEGER`,
  `ALTER TABLE planner_rounds ADD COLUMN briefed_at INTEGER`,
);

/**
 * `0022`: **an observation's one-line result** (thin briefing 1, decision D4).
 *
 * The planner's and goal agent's briefing names every observation on one line and prints no
 * bodies; `result_line` is that line's content — what was observed, in the tested claim's
 * terms, in the worker's words. The `CHECK` holds the contract's `ResultLine` rule in the
 * database too: not blank, under 200 characters (SQLite's `length()` counts code points on
 * text, as the contract does), and no line feed or carriage return, so a stored line can
 * never start a heading or a second line in a briefing. **Nullable, with no backfill**: an
 * observation recorded before this has none, and its line falls back to its tested claim,
 * labelled as the claim.
 *
 * The contract's `ResultLine` is stricter than this `CHECK` (thin briefing fix 1, L1): it
 * also refuses C1 controls, U+2028/U+2029 and a line of only invisible characters. The
 * `CHECK` is not widened to match — the schema gates every new write, and an applied
 * migration is never edited.
 */
const observationResultLine = statements(
  `ALTER TABLE observations ADD COLUMN result_line TEXT CHECK (
     result_line IS NULL OR (
       length(trim(result_line)) > 0
       AND length(result_line) < 200
       AND instr(result_line, char(10)) = 0
       AND instr(result_line, char(13)) = 0
     )
   )`,
);

/**
 * `0023`: **when a goal first started** (bug-forge 5, 2026-11-28).
 *
 * Every new goal is created Paused, and the operator starts it; until then its Resume reads
 * **Start**. Whether a goal has ever run is recorded here rather than inferred from its
 * rounds or attempts, which a goal started a moment ago may not have yet (and a goal that
 * plans only by hand never has rounds at all). Null until the first start.
 *
 * **Backfilled with `created_at`**: before this every goal was created running, so every
 * existing goal — running, paused, or ended — has run since it was made.
 */
const goalStartedAt = statements(
  `ALTER TABLE goals ADD COLUMN started_at INTEGER`,
  `UPDATE goals SET started_at = created_at`,
);

/**
 * `0024`: **the wind-down** (slice 6d, bug-forge B, 2026-11-29).
 *
 * Pause, End goal, Mark as complete and the planner's Met / Not met ask every running worker
 * attempt and a planner round's running stage to wind down, give each the window
 * (`GOAL_WIND_DOWN_MS`, five minutes), then force-stop what is left and end every worker and
 * planner session. What has to survive a restart is recorded here, so a server that stops
 * mid-wind-down still settles it at its next start:
 *
 * - `goals.wind_down_*` — one wind-down per goal at a time: when it started (its clock; End
 *   during a pause's wind-down escalates `why` and keeps `started_at`), why, the round that
 *   is not asked (the main agent that recorded Met is finishing its own turn) and when it
 *   finished. In progress exactly while `started_at` is set and `finished_at` is not.
 * - `attempts.wind_down_*` — when an attempt was asked, why and the full message it got (the
 *   intent page shows it); `force_stopped_at` when the window ran out on it; `uncertain_call`
 *   the tool call that was in flight at the force-stop, an uncertain outcome said as one.
 * - `planner_rounds.wind_down_*` / `force_stopped_at` — the same for a round's running stage.
 *
 * Nullable, no backfill: nothing wound down before this.
 */
const goalWindDown = statements(
  `ALTER TABLE goals ADD COLUMN wind_down_started_at INTEGER`,
  `ALTER TABLE goals ADD COLUMN wind_down_why TEXT
     CHECK (wind_down_why IS NULL OR wind_down_why IN ('paused', 'ended', 'completed'))`,
  `ALTER TABLE goals ADD COLUMN wind_down_round_id TEXT`,
  `ALTER TABLE goals ADD COLUMN wind_down_finished_at INTEGER`,
  `ALTER TABLE attempts ADD COLUMN wind_down_at INTEGER`,
  `ALTER TABLE attempts ADD COLUMN wind_down_why TEXT
     CHECK (wind_down_why IS NULL OR wind_down_why IN ('paused', 'ended', 'completed'))`,
  `ALTER TABLE attempts ADD COLUMN wind_down_message TEXT`,
  `ALTER TABLE attempts ADD COLUMN force_stopped_at INTEGER`,
  `ALTER TABLE attempts ADD COLUMN uncertain_call TEXT`,
  `ALTER TABLE planner_rounds ADD COLUMN wind_down_at INTEGER`,
  `ALTER TABLE planner_rounds ADD COLUMN wind_down_why TEXT
     CHECK (wind_down_why IS NULL OR wind_down_why IN ('paused', 'ended', 'completed'))`,
  `ALTER TABLE planner_rounds ADD COLUMN wind_down_message TEXT`,
  `ALTER TABLE planner_rounds ADD COLUMN force_stopped_at INTEGER`,
);

/**
 * `0025`: **how an attempt's wind-down ended** (bug-forge B fix 1, review 1 M1/L1).
 *
 * `0024` recorded that an attempt was asked and when it was force-stopped, but not whether
 * its run ended its own way. So a server that stopped mid-wind-down — SIGTERM, whose
 * shutdown settles the run, or SIGKILL, whose run the next start's sweep settles — read as a
 * clean wind-down: "it answered the wind-down request with nothing", "It wrapped up in time".
 *
 * - `wind_down_end` — how the run ended once asked: `answered` (its turn ended), `force_stopped`
 *   (its window ran out), `stopped` (stopped while it started, or by the operator),
 *   `server_stopped` (the server stopped while it wound down; the sweep writes it for a run a
 *   killed process left `running`), `lost` (its session ended or our wait broke). Null while
 *   it runs, and for an attempt no wind-down asked.
 * - `wind_down_open_calls` — its tool calls without a result, kept current while it winds
 *   down, so a run the server's stop cut off still names what was in flight: the sweep moves
 *   them to `uncertain_call`, an uncertain outcome said as one. One call per line, as
 *   `uncertain_call` now holds every call open at a force-stop, not only the last (L2).
 * - `wind_down_refused` — the harness would not take the request (L1): its answer. The
 *   attempt is still recorded as asked, so its intent is held in place for Resume.
 *
 * Nullable, no backfill: written only by the wind-down, which nothing published has run.
 */
const attemptWindDownEnd = statements(
  `ALTER TABLE attempts ADD COLUMN wind_down_end TEXT
     CHECK (wind_down_end IS NULL OR wind_down_end IN
       ('answered', 'force_stopped', 'stopped', 'server_stopped', 'lost'))`,
  `ALTER TABLE attempts ADD COLUMN wind_down_open_calls TEXT`,
  `ALTER TABLE attempts ADD COLUMN wind_down_refused TEXT`,
);

/**
 * `0026`: **agent definitions as records** (A10 T1–T8, bug-forge D, 2026-11-29).
 *
 * `0016` kept a target's loaded agents as one JSON list on its `agent_sets` row, replaced
 * whole by every Refresh. The A10 design gives each definition a record of its own, linked to
 * its file: a scan copies each file into its record and sessions run from the stored copy, so
 * a file that disappears leaves its record — marked file missing — still running, until the
 * operator deletes it.
 *
 * - **`agent_records`**, one row per agent a target holds: its front matter, its `body` (the
 *   stored text sessions run from), the raw file text it was read from, the file name
 *   (relative to `agents/`), the display hash of that text (`text_hash`: new/changed marks and
 *   default/edited, never what runs), the scan's `mark`, its `state` (`loaded`,
 *   `file_missing`, `claimed_twice` with the files in `claimed_by`), and `seeded_revision`, the
 *   revision of bit's default text bit seeded into its file (null: bit did not seed it, or
 *   cannot tell).
 * - `agent_sets` gains when the last scan seeded the folder and how many files it wrote
 *   (`seeded_at`, `seeded_count`).
 *
 * **Backfilled** from each `agent_sets.agents` list, as `loaded` with an empty `text_hash`
 * (unknown: the next scan stores the hash without calling the file changed), and the list is
 * then emptied: the records are the one copy.
 */
const agentRecords = statements(
  `CREATE TABLE agent_records (
     target_id TEXT NOT NULL,
     name TEXT NOT NULL CHECK (length(name) > 0),
     role TEXT NOT NULL CHECK (role IN ('importer', 'goal', 'main', 'challenger', 'worker')),
     description TEXT NOT NULL,
     body TEXT NOT NULL,
     file TEXT NOT NULL,
     file_text TEXT,
     text_hash TEXT NOT NULL DEFAULT '',
     loaded_at INTEGER NOT NULL,
     first_seen_at INTEGER NOT NULL,
     mark TEXT CHECK (mark IS NULL OR mark IN ('new', 'changed')),
     state TEXT NOT NULL DEFAULT 'loaded'
       CHECK (state IN ('loaded', 'file_missing', 'claimed_twice')),
     claimed_by TEXT NOT NULL DEFAULT '[]',
     seeded_revision TEXT,
     PRIMARY KEY (target_id, name)
   )`,
  `ALTER TABLE agent_sets ADD COLUMN seeded_at INTEGER`,
  `ALTER TABLE agent_sets ADD COLUMN seeded_count INTEGER`,
  `INSERT OR IGNORE INTO agent_records
     (target_id, name, role, description, body, file, text_hash, loaded_at, first_seen_at)
   SELECT s.target_id, json_extract(a.value, '$.name'), json_extract(a.value, '$.role'),
          json_extract(a.value, '$.description'), json_extract(a.value, '$.persona'),
          json_extract(a.value, '$.file'), '', COALESCE(s.loaded_at, 0),
          COALESCE(s.loaded_at, 0)
     FROM agent_sets s, json_each(s.agents) a
    WHERE json_valid(s.agents)
      AND json_extract(a.value, '$.role') IN ('importer', 'goal', 'main', 'challenger', 'worker')
      AND length(json_extract(a.value, '$.name')) > 0`,
  `UPDATE agent_sets SET agents = '[]'`,
);

/**
 * `0027`: **a file still in the folder is never "missing"** (bug-forge D fix 1, M1), and the
 * old layout's top-level files are remembered so Agents can say they are ignored.
 *
 * - `agent_records.state` gains `file_not_offered`: the record's file is still in `agents/`
 *   but broken or unreadable, so it is listed under not offered with its reason. The record
 *   keeps running on its stored text, as `claimed_twice` does, and — unlike `file_missing` —
 *   cannot be deleted: only a file that is gone is missing.
 * - `agent_sets.ignored_files`: the `.md` files the last scan found directly in the folder,
 *   outside `agents/` (the old layout's), as a JSON list. bit does not read them.
 *
 * SQLite cannot change a column's `CHECK`, so `agent_records` is rebuilt as `0004` rebuilt
 * `import_sessions`: renamed aside, created again under its name with every column `0026`
 * gave it, filled from the old, the old dropped. Nothing references `agent_records` (no
 * foreign key, trigger, view or index of its own beyond its key), so the rebuild moves
 * nothing else and runs in the migrator's transaction.
 */
const agentFileNotOffered = statements(
  `ALTER TABLE agent_records RENAME TO agent_records_0026`,
  `CREATE TABLE agent_records (
     target_id TEXT NOT NULL,
     name TEXT NOT NULL CHECK (length(name) > 0),
     role TEXT NOT NULL CHECK (role IN ('importer', 'goal', 'main', 'challenger', 'worker')),
     description TEXT NOT NULL,
     body TEXT NOT NULL,
     file TEXT NOT NULL,
     file_text TEXT,
     text_hash TEXT NOT NULL DEFAULT '',
     loaded_at INTEGER NOT NULL,
     first_seen_at INTEGER NOT NULL,
     mark TEXT CHECK (mark IS NULL OR mark IN ('new', 'changed')),
     state TEXT NOT NULL DEFAULT 'loaded'
       CHECK (state IN ('loaded', 'file_missing', 'claimed_twice', 'file_not_offered')),
     claimed_by TEXT NOT NULL DEFAULT '[]',
     seeded_revision TEXT,
     PRIMARY KEY (target_id, name)
   )`,
  `INSERT INTO agent_records (
     target_id, name, role, description, body, file, file_text, text_hash, loaded_at,
     first_seen_at, mark, state, claimed_by, seeded_revision
   )
   SELECT target_id, name, role, description, body, file, file_text, text_hash, loaded_at,
          first_seen_at, mark, state, claimed_by, seeded_revision
     FROM agent_records_0026`,
  `DROP TABLE agent_records_0026`,
  `ALTER TABLE agent_sets ADD COLUMN ignored_files TEXT NOT NULL DEFAULT '[]'`,
);

/**
 * `0028`: **a worker ends its own attempt** (bug-forge C3, A12 W4, `end_attempt`).
 *
 * - `end_at` — when its `end_attempt` was recorded; null for an attempt that did not call it.
 * - `end_verdict` — `positive`, `negative` or `inconclusive`; null for an `end_attempt` made
 *   during a Pause or End wind-down without one (the attempt then ends Paused).
 * - `end_reason` — its one-paragraph reason; `end_summary` — its handoff summary for the next
 *   worker (required unless the verdict is positive, so null only then).
 * - `end_operation_id` — the call's operation id: a retry under it gets the same answer, any
 *   other call is refused.
 *
 * Plain columns on `attempts`, written once in the tool's transaction with its receipt and
 * its event. Nothing is backfilled: no attempt before this called it.
 */
const attemptEnd = statements(
  `ALTER TABLE attempts ADD COLUMN end_at INTEGER`,
  `ALTER TABLE attempts ADD COLUMN end_verdict TEXT
     CHECK (end_verdict IS NULL OR end_verdict IN ('positive', 'negative', 'inconclusive'))`,
  `ALTER TABLE attempts ADD COLUMN end_reason TEXT`,
  `ALTER TABLE attempts ADD COLUMN end_summary TEXT`,
  `ALTER TABLE attempts ADD COLUMN end_operation_id TEXT`,
);

/**
 * `0029`: **Resume reopens the paused attempt's harness session** (bug-forge C4).
 *
 * - `continues_attempt_id` — the attempt whose harness session this one reopened: the same
 *   `harness_session_id` and folder, a new attempt id, credential and endpoint. Null for an
 *   attempt that opened a session of its own.
 * - `reopen_refused` — why a reopen this attempt tried fell back to a fresh session (a
 *   session file gone, a store cleared, a directory that is not the attempt's own): what its
 *   card says. Null when it reopened, or never tried.
 *
 * A partial unique index keeps "one session, one live attempt" in the schema rather than in the
 * supervisor's memory: no two `running` attempts share a harness session id, so two Resumes
 * racing, or a resume beside a run nobody settled, cannot both hold one conversation. (Not
 * "continued at most once": a reopen whose start was refused never held the session, and the
 * next Resume must be able to try again.) Before this migration every attempt minted its own
 * session id, so no existing row can collide.
 */
const attemptSessionReopen = statements(
  `ALTER TABLE attempts ADD COLUMN continues_attempt_id TEXT REFERENCES attempts(id)`,
  `ALTER TABLE attempts ADD COLUMN reopen_refused TEXT`,
  `CREATE INDEX attempts_continues_idx ON attempts(continues_attempt_id)`,
  `CREATE UNIQUE INDEX attempts_running_session ON attempts(harness_session_id)
     WHERE status = 'running' AND harness_session_id IS NOT NULL`,
);

/**
 * `0030`: **briefs as records** (A10 B1–B8, bug-forge E).
 *
 * bit's briefs — the messages it sends into a session that already exists, at one fixed
 * moment each — become files in `briefs/` beside `agents/`, read by the same scan. Like an
 * agent file, each brief's text is copied into a record, and sessions are sent the stored
 * copy; a file that disappears leaves its record, file missing, until the operator deletes it.
 *
 * - **`brief_records`**, one row per moment a target holds a stored text for: the moment (one
 *   of bit's; no `CHECK`, so a moment a later build retires simply stops being read), its
 *   `body` (the stored text bit sends from), the raw file text and file name it was read from,
 *   its display hash, the scan's `mark`, its `state` (`loaded`, `file_missing`,
 *   `claimed_twice` with the files in `claimed_by`, `file_not_offered`), `seeded_revision`, and
 *   `unknown_variables` (the quiet note: placeholders the moment does not have, sent as
 *   written). A moment with no row is sent bit's own text.
 * - `agent_sets` gains the briefs half of a scan: when it last read `briefs/`
 *   (`briefs_loaded_at`), the files it did not offer (`brief_problems`, a JSON list), why it
 *   could not read the folder (`briefs_error`), and when it last seeded it and how many files
 *   (`briefs_seeded_at`, `briefs_seeded_count`).
 *
 * Nothing is backfilled: until this build every brief was bit's text.
 */
const briefRecords = statements(
  `CREATE TABLE brief_records (
     target_id TEXT NOT NULL,
     moment TEXT NOT NULL CHECK (length(moment) > 0),
     body TEXT NOT NULL,
     file TEXT NOT NULL,
     file_text TEXT NOT NULL,
     text_hash TEXT NOT NULL,
     loaded_at INTEGER NOT NULL,
     first_seen_at INTEGER NOT NULL,
     mark TEXT CHECK (mark IS NULL OR mark IN ('new', 'changed')),
     state TEXT NOT NULL DEFAULT 'loaded'
       CHECK (state IN ('loaded', 'file_missing', 'claimed_twice', 'file_not_offered')),
     claimed_by TEXT NOT NULL DEFAULT '[]',
     seeded_revision TEXT,
     unknown_variables TEXT NOT NULL DEFAULT '[]',
     PRIMARY KEY (target_id, moment)
   )`,
  `ALTER TABLE agent_sets ADD COLUMN briefs_loaded_at INTEGER`,
  `ALTER TABLE agent_sets ADD COLUMN brief_problems TEXT NOT NULL DEFAULT '[]'`,
  `ALTER TABLE agent_sets ADD COLUMN briefs_error TEXT`,
  `ALTER TABLE agent_sets ADD COLUMN briefs_seeded_at INTEGER`,
  `ALTER TABLE agent_sets ADD COLUMN briefs_seeded_count INTEGER`,
);

/**
 * `0031`: **why an inconclusive result is inconclusive** (findings loop F1).
 *
 * - `observations.inconclusive_reason` — the reason an observation whose `outcome` is
 *   `inconclusive` names (`record_observation`).
 * - `attempts.end_inconclusive_reason` — the reason a worker names when it ends its attempt
 *   with the verdict `inconclusive` (`end_attempt`), beside `0028`'s end columns.
 *
 * Each `CHECK` holds the half of the pairing every row can keep: **a reason only on an
 * inconclusive result**. It does not require one, because the inconclusive observations and
 * ends recorded before this migration have none and none is invented for them — "required"
 * is held where a new result is written (the store's two writes, which answer the tool with
 * a sentence). `IS`, not `=`, so a null verdict cannot pass the check as unknown.
 *
 * The check does not list the reasons. The list is the contract's (`InconclusiveReason`),
 * which gates every write and every read of the column; a later slice adds a reason, and a
 * list in the `CHECK` would make that a rebuild of two tables other tables reference.
 *
 * Nothing is backfilled.
 */
const inconclusiveReason = statements(
  `ALTER TABLE observations ADD COLUMN inconclusive_reason TEXT CHECK (
     inconclusive_reason IS NULL
     OR (outcome IS 'inconclusive' AND length(inconclusive_reason) > 0)
   )`,
  `ALTER TABLE attempts ADD COLUMN end_inconclusive_reason TEXT CHECK (
     end_inconclusive_reason IS NULL
     OR (end_verdict IS 'inconclusive' AND length(end_inconclusive_reason) > 0)
   )`,
);

/**
 * `0032`: **the operator's skills, and the skills an intent's workers get** (findings loop
 * F3).
 *
 * - **`skill_records`**, one row per skill folder the last scan found under the target's
 *   `skills/<role>/`: its role and folder (what identifies it on disk), the name and
 *   description its file gives, the body bit hands a harness, the file's whole text, and
 *   `problem` — null when the skill is offered, else why it is not. A scan replaces a
 *   target's rows with what it read, so a skill whose folder is gone has no row: there is no
 *   "file missing" state, and nothing runs on a stored copy of a skill that is gone.
 * - **`skill_scans`**, one row per target: the folder the last scan read, when, how many
 *   skills left the records in it (`gone`), and why the folder could not be read.
 * - **`intent_skills`**, the worker skills chosen for an intent when it was created, by name
 *   and in order. Names, not copies: a session is handed the skill's current text, and a
 *   name whose skill is gone or not offered is skipped.
 *
 * Nothing is backfilled: no target has skills, and no intent chose any.
 */
const skillRecords = statements(
  `CREATE TABLE skill_records (
     target_id TEXT NOT NULL,
     role TEXT NOT NULL CHECK (role IN ('planner', 'worker')),
     folder TEXT NOT NULL CHECK (length(folder) > 0),
     name TEXT,
     description TEXT,
     body TEXT NOT NULL DEFAULT '',
     file_text TEXT NOT NULL DEFAULT '',
     problem TEXT CHECK (problem IS NULL OR length(problem) > 0),
     mark TEXT CHECK (mark IS NULL OR mark IN ('new', 'changed')),
     loaded_at INTEGER NOT NULL,
     PRIMARY KEY (target_id, role, folder)
   )`,
  `CREATE TABLE skill_scans (
     target_id TEXT PRIMARY KEY,
     folder TEXT NOT NULL,
     loaded_at INTEGER,
     gone INTEGER NOT NULL DEFAULT 0,
     error TEXT
   )`,
  `CREATE TABLE intent_skills (
     intent_id TEXT NOT NULL REFERENCES intents(id),
     position INTEGER NOT NULL,
     skill_name TEXT NOT NULL CHECK (length(skill_name) > 0),
     PRIMARY KEY (intent_id, position),
     UNIQUE (intent_id, skill_name)
   )`,
);

/**
 * `0033`: **a target's facts** (findings loop F2).
 *
 * - **`facts`**, one row per fact ever saved: its text, its status (`pending → approved →
 *   retired`, `pending → declined`), who saved it — the operator, or an agent with its role,
 *   caller scope, goal, intent, attempt, harness session and instance — the agent's reason (`why`) and
 *   the observation it named as its source. `saved_body` keeps an agent's own wording, so an
 *   approval with the operator's edits can still show what the agent wrote.
 * - **`fact_revisions`**, one row per target: its facts revision. Every approve, edit and
 *   retire moves it by one, in the transaction that changes the fact. No row reads as 0.
 * - **`fact_history`**, what a fact said at each revision that changed it: its approved text,
 *   or null from the revision that retired it. The approved set of any revision is every
 *   fact's newest row at or below it that still has a text — which is how a worker resumed
 *   later is told exactly what it started under.
 * - **`attempts.facts_revision`**, stamped when an attempt starts (a resumed one takes the
 *   revision of the attempt it resumes), and **`observations.facts_revision`**, copied from
 *   the attempt when an observation is written. Null on rows written before this migration:
 *   nothing is backfilled, because no facts existed.
 *
 * A decline writes no row here beyond the fact's own status and reason: its record is the
 * Event log's entry.
 */
const facts = statements(
  `CREATE TABLE facts (
     id TEXT PRIMARY KEY,
     target_id TEXT NOT NULL,
     body TEXT NOT NULL CHECK (length(body) > 0),
     status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'retired', 'declined')),
     created_by TEXT NOT NULL CHECK (created_by IN ('operator', 'agent')),
     agent_role TEXT CHECK (agent_role IS NULL OR agent_role IN ('goal', 'main', 'worker', 'challenger')),
     caller_scope TEXT,
     operation_id TEXT,
     goal_id TEXT,
     intent_id TEXT,
     attempt_id TEXT,
     harness_session_id TEXT,
     harness_instance_id TEXT,
     why TEXT,
     source_observation_id TEXT,
     saved_body TEXT,
     decline_reason TEXT,
     created_at INTEGER NOT NULL,
     decided_at INTEGER,
     edited_at INTEGER,
     retired_at INTEGER,
     CHECK ((created_by = 'agent') = (agent_role IS NOT NULL)),
     CHECK ((status = 'declined') = (decline_reason IS NOT NULL))
   )`,
  `CREATE INDEX facts_by_target ON facts (target_id, status)`,
  `CREATE TABLE fact_revisions (
     target_id TEXT PRIMARY KEY,
     revision INTEGER NOT NULL CHECK (revision > 0)
   )`,
  `CREATE TABLE fact_history (
     fact_id TEXT NOT NULL REFERENCES facts(id),
     revision INTEGER NOT NULL CHECK (revision > 0),
     body TEXT CHECK (body IS NULL OR length(body) > 0),
     at INTEGER NOT NULL,
     PRIMARY KEY (fact_id, revision)
   )`,
  `ALTER TABLE attempts ADD COLUMN facts_revision INTEGER`,
  `ALTER TABLE observations ADD COLUMN facts_revision INTEGER`,
);

/**
 * `0034`: **the facts a goal-agent session was last told** (findings loop F2, fix 1).
 *
 * `goal_sessions.facts_revision`: the target's facts revision the session's agent was last
 * given — in its system prompt when its harness session was first opened, or since then
 * ahead of a message. Null on a session opened before this migration: it was told none, so
 * its next message carries the current set.
 *
 * It is not what the session's *system prompt* holds: that is `system_prompt`, recorded as
 * sent at the first open and sent again unchanged on every resume, because a harness keeps
 * the system prompt a session was first opened with (measured on Claude Code).
 */
const goalSessionFacts = statements(
  `ALTER TABLE goal_sessions ADD COLUMN facts_revision INTEGER`,
);

/**
 * `0035`: **citations and triage** (findings loop F4).
 *
 * - **`observation_requests`** — the stored proxy requests an observation cites, in the
 *   order the worker gave them: the proxy's id for the request, `sent` or `referenced`, and
 *   why a referenced one was not replayed. Plain data: bit never talks to the proxy.
 * - **`observation_triage`** — one row per **positive claim** a worker recorded, written in
 *   a short transaction under the call's operation id before any triager runs. It holds the
 *   claim as sent (`input`: the claim, its conditions, its citations), where its triage
 *   stands and why:
 *     - `running` — a triager is checking it. **No `observations` row exists yet**: an
 *       observation is written, with its sequence, only once it counts, so nothing that
 *       reads observations ever sees a positive that may still be dismissed.
 *     - `valid`, `pending` — the observation was written and `observation_id` names it.
 *       `pending` always has a typed `cause`.
 *     - `dismissed` — no observation counts. A claim dismissed in its call never had one,
 *       and this row is its **triage record** (claim, conditions, cited requests, reason,
 *       time, and the triager's model on its run). One dismissed later — a re-triage, or the
 *       operator's Dismiss, of a positive that had been recorded pending — keeps its
 *       observation row, which the `counted_observations` view
 *       leaves out of every read.
 *   `operation_key` is the call's receipt key, unique, so a retry under the same operation
 *   id finds this row — while its triage runs, and after — and never starts a second one.
 *   `caller_scope`, `harness_session_id` and `worker_id` are the worker's provenance as its
 *   credential gave it, kept so the observation can be written once the verdict is in —
 *   by then the attempt may have settled and its credential gone.
 *   `dismissal` is which dismissal of the claim in its attempt it was (1–3).
 *   `auto_retriaged` marks the one automatic re-triage a server start may make.
 * - **`triage_runs`** — one row per run of the triager on a claim: a harness session of its
 *   own, listed among agent sessions, with what it answered. Its instance and model are
 *   the "triager's model" of a triage record.
 * - **`triage_dismissals`** — how many times a claim was dismissed in one attempt, by
 *   `claim_key` (the tested claim, folded). `attempt_id` is the attempt that opened the
 *   harness session — an attempt that reopened it (`continues_attempt_id`) counts onto the
 *   same row, so the count survives a Resume.
 * - **`counted_observations`** — every observation but one whose triage was dismissed after
 *   it was recorded. Every read of observations goes through it; only a write, and the read
 *   of one row by id for its triage record, names the table. The view is `SELECT *`, which
 *   SQLite expands when the schema is read, so a column added to `observations` later is in
 *   it.
 *
 * `inconclusive_reason` takes the new value `triage_dismissed` without a change here: `0031`
 * gave the column no value list. `agent_records.role` does list its values, so that table is
 * rebuilt to admit the `triager` role; its rows are copied as they are.
 */
const citationsAndTriage = statements(
  `CREATE TABLE observation_requests (
     observation_id TEXT NOT NULL REFERENCES observations(id),
     position INTEGER NOT NULL,
     caido_id TEXT NOT NULL CHECK (length(caido_id) > 0),
     kind TEXT NOT NULL CHECK (kind IN ('sent', 'referenced')),
     why_not_replayed TEXT,
     PRIMARY KEY (observation_id, position)
   )`,
  `CREATE TABLE observation_triage (
     id TEXT PRIMARY KEY,
     target_id TEXT NOT NULL,
     intent_id TEXT NOT NULL REFERENCES intents(id),
     attempt_id TEXT NOT NULL REFERENCES attempts(id),
     operation_key TEXT NOT NULL UNIQUE,
     operation_id TEXT NOT NULL,
     caller_scope TEXT NOT NULL,
     harness_session_id TEXT NOT NULL,
     worker_id TEXT NOT NULL,
     request_hash TEXT NOT NULL,
     claim_key TEXT NOT NULL,
     tested_claim TEXT NOT NULL,
     result_line TEXT NOT NULL,
     input TEXT NOT NULL,
     requests TEXT NOT NULL,
     observation_id TEXT REFERENCES observations(id),
     status TEXT NOT NULL CHECK (status IN ('running', 'valid', 'dismissed', 'pending')),
     cause TEXT CHECK (cause IS NULL OR cause IN
       ('proxy_unreachable', 'request_not_found', 'timed_out', 'triager_failed')),
     verdict_reason TEXT,
     decided_by TEXT CHECK (decided_by IS NULL OR decided_by IN ('triager', 'operator')),
     dismissal INTEGER CHECK (dismissal IS NULL OR dismissal > 0),
     triage_session_id TEXT,
     runs INTEGER NOT NULL DEFAULT 0 CHECK (runs >= 0),
     auto_retriaged INTEGER NOT NULL DEFAULT 0 CHECK (auto_retriaged IN (0, 1)),
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     CHECK ((status = 'pending') = (cause IS NOT NULL)),
     CHECK (status NOT IN ('valid', 'pending') OR observation_id IS NOT NULL),
     CHECK (status <> 'running' OR observation_id IS NULL)
   )`,
  `CREATE INDEX observation_triage_by_attempt ON observation_triage (attempt_id, created_at)`,
  `CREATE INDEX observation_triage_by_intent ON observation_triage (intent_id, status)`,
  `CREATE UNIQUE INDEX observation_triage_by_observation
     ON observation_triage (observation_id) WHERE observation_id IS NOT NULL`,
  `CREATE TABLE triage_runs (
     id TEXT PRIMARY KEY,
     triage_id TEXT NOT NULL REFERENCES observation_triage(id),
     target_id TEXT NOT NULL,
     number INTEGER NOT NULL CHECK (number > 0),
     trigger TEXT NOT NULL CHECK (trigger IN ('call', 'restart', 'operator')),
     definition_id TEXT,
     harness_session_id TEXT,
     harness_instance_id TEXT,
     provider_id TEXT,
     model_id TEXT,
     model TEXT,
     thinking TEXT,
     started_at INTEGER NOT NULL,
     ended_at INTEGER,
     verdict TEXT CHECK (verdict IS NULL OR verdict IN ('valid', 'dismissed', 'couldnt_check')),
     cause TEXT CHECK (cause IS NULL OR cause IN
       ('proxy_unreachable', 'request_not_found', 'timed_out', 'triager_failed')),
     reason TEXT,
     UNIQUE (triage_id, number)
   )`,
  `CREATE INDEX triage_runs_by_target ON triage_runs (target_id, started_at)`,
  `CREATE TABLE triage_dismissals (
     attempt_id TEXT NOT NULL REFERENCES attempts(id),
     claim_key TEXT NOT NULL,
     count INTEGER NOT NULL CHECK (count > 0),
     PRIMARY KEY (attempt_id, claim_key)
   )`,
  `CREATE VIEW counted_observations AS
     SELECT observations.* FROM observations
      WHERE NOT EXISTS (
        SELECT 1 FROM observation_triage
         WHERE observation_triage.observation_id = observations.id
           AND observation_triage.status = 'dismissed')`,
  // The triager is an agent role now: `agent_records.role` has to admit it. Rebuilt as
  // `0027` rebuilt it, for the same reason — SQLite cannot change a column's CHECK — with
  // every column it has and nothing else moved: nothing references the table.
  `ALTER TABLE agent_records RENAME TO agent_records_0034`,
  `CREATE TABLE agent_records (
     target_id TEXT NOT NULL,
     name TEXT NOT NULL CHECK (length(name) > 0),
     role TEXT NOT NULL CHECK (role IN
       ('importer', 'goal', 'main', 'challenger', 'worker', 'triager')),
     description TEXT NOT NULL,
     body TEXT NOT NULL,
     file TEXT NOT NULL,
     file_text TEXT,
     text_hash TEXT NOT NULL DEFAULT '',
     loaded_at INTEGER NOT NULL,
     first_seen_at INTEGER NOT NULL,
     mark TEXT CHECK (mark IS NULL OR mark IN ('new', 'changed')),
     state TEXT NOT NULL DEFAULT 'loaded'
       CHECK (state IN ('loaded', 'file_missing', 'claimed_twice', 'file_not_offered')),
     claimed_by TEXT NOT NULL DEFAULT '[]',
     seeded_revision TEXT,
     PRIMARY KEY (target_id, name)
   )`,
  `INSERT INTO agent_records (
     target_id, name, role, description, body, file, file_text, text_hash, loaded_at,
     first_seen_at, mark, state, claimed_by, seeded_revision
   )
   SELECT target_id, name, role, description, body, file, file_text, text_hash, loaded_at,
          first_seen_at, mark, state, claimed_by, seeded_revision
     FROM agent_records_0034`,
  `DROP TABLE agent_records_0034`,
);

/**
 * Intent kinds, results and the read gate (findings loop F5).
 *
 * - `triage_runs.driver` — the driver of the harness a check ran on, recorded with the run
 *   (F4 review 2, N2): a Pi check keeps its "not confined" mark after its instance leaves
 *   the instances file. Null for a run from before this column.
 * - `intents.kind` — what an intent is for: `exploration` (every intent before this
 *   migration, and the default), `finding`, `fact_check` or `verification`. Fixed at
 *   creation. `intents.statement` is what a fact-check intent checks, in the planner's
 *   words; null for every other kind.
 * - `finding_intent_markers` — what a finding intent declares before any worker runs:
 *   `present`, `absent` and `negative_control` markers, in the planner's order. Never
 *   edited: no path writes a row after the intent's own insert.
 * - `finding_intent_links` — the exploration intents a finding intent builds on, in order.
 *   Both ends are intents of one goal until goals read each other (F8).
 * - `attempt_reads` — which intents an attempt's worker has read with `read_intent`: the
 *   read gate of a finding intent (each linked intent before its first write). Stored
 *   under the attempt that opened the harness session, so it survives a Resume that
 *   reopens the session and a server restart; a new session reads again.
 * - `attempts.end_result` / `end_marker_results` — the result a worker gave beside its
 *   verdict, and what it saw of each marker (JSON). The result is the attempt's, never an
 *   observation's. No value list in a CHECK, as `0031` chose: F6 adds a finding's
 *   confirmation without a table rebuild.
 * - `observation_triage.subject` — what a triaged claim is: an `observation` (every row
 *   before this migration) or a `result`, the positive result of a fact-check or
 *   verification attempt checked inside `end_attempt`. A result row's `observation_id` is
 *   the attempt's positive observation it rests on — the table's CHECKs need one for a
 *   settled row — so the one-row-per-observation index and the view that hides a dismissed
 *   observation are rebuilt to read observation rows only: a dismissed *result* hides no
 *   observation.
 */
const intentKinds = statements(
  `ALTER TABLE triage_runs ADD COLUMN driver TEXT`,
  `ALTER TABLE intents ADD COLUMN kind TEXT NOT NULL DEFAULT 'exploration'
     CHECK (kind IN ('exploration', 'finding', 'fact_check', 'verification'))`,
  `ALTER TABLE intents ADD COLUMN statement TEXT`,
  `CREATE TABLE finding_intent_markers (
     intent_id TEXT NOT NULL REFERENCES intents(id),
     position INTEGER NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('present', 'absent', 'negative_control')),
     text TEXT NOT NULL CHECK (length(text) > 0),
     PRIMARY KEY (intent_id, position)
   )`,
  `CREATE TABLE finding_intent_links (
     finding_intent_id TEXT NOT NULL REFERENCES intents(id),
     exploration_intent_id TEXT NOT NULL REFERENCES intents(id),
     position INTEGER NOT NULL,
     PRIMARY KEY (finding_intent_id, position),
     UNIQUE (finding_intent_id, exploration_intent_id)
   )`,
  `CREATE INDEX finding_intent_links_by_exploration
     ON finding_intent_links (exploration_intent_id)`,
  `CREATE TABLE attempt_reads (
     attempt_id TEXT NOT NULL REFERENCES attempts(id),
     intent_id TEXT NOT NULL REFERENCES intents(id),
     read_at INTEGER NOT NULL,
     PRIMARY KEY (attempt_id, intent_id)
   )`,
  `ALTER TABLE attempts ADD COLUMN end_result TEXT`,
  `ALTER TABLE attempts ADD COLUMN end_marker_results TEXT`,
  `ALTER TABLE observation_triage ADD COLUMN subject TEXT NOT NULL DEFAULT 'observation'
     CHECK (subject IN ('observation', 'result'))`,
  `DROP INDEX observation_triage_by_observation`,
  `CREATE UNIQUE INDEX observation_triage_by_observation
     ON observation_triage (observation_id)
     WHERE observation_id IS NOT NULL AND subject = 'observation'`,
  `DROP VIEW counted_observations`,
  `CREATE VIEW counted_observations AS
     SELECT observations.* FROM observations
      WHERE NOT EXISTS (
        SELECT 1 FROM observation_triage
         WHERE observation_triage.observation_id = observations.id
           AND observation_triage.subject = 'observation'
           AND observation_triage.status = 'dismissed')`,
);

/**
 * ## `0037` — a session's compactions (findings loop PC)
 *
 * - `session_compactions` — one row per compaction of a harness session, as the harness's
 *   stream identified it. **Unique on `(session_id, compaction_id)`**: everything bit does
 *   about a compaction it does only when its insert is the new row, so a restart, a replay
 *   or a resumed stream never acts twice. `"trigger"` is the harness's own word (`auto`,
 *   `manual`, `threshold`, `overflow`). `attempt_id` is the worker attempt the session ran
 *   as then — null for a goal agent's or a planner stage's session — which is what the
 *   count per attempt is over. `owed` marks a compaction whose message is still to go: a
 *   goal agent's session compacted with no turn running is not sent a message of its own
 *   (that would start a turn with nothing to do), so what it must not lose goes ahead of
 *   the next message into it, and the mark is cleared once the agent has that.
 * - `attempts.compaction_resend` / `compaction_handoff_after` — the goal's two compaction
 *   settings as they stood when the attempt started: stamped once, so flipping the setting
 *   mid-attempt changes nothing for a session already running. Null for an attempt started
 *   before them.
 * - `attempts.wind_down_why` gains `compactions`: an attempt still running at the compaction
 *   after the one that asked it to hand off is wound down for that, not for its goal. A
 *   column's CHECK cannot be altered, so the column is swapped: renamed, added again with
 *   the wider CHECK, copied, and the old one dropped. No index, view or trigger names it,
 *   and the goal's and a round's `wind_down_why` keep their three values — only an attempt
 *   is wound down for its compactions.
 */
const sessionCompactions = statements(
  `CREATE TABLE session_compactions (
     session_id TEXT NOT NULL,
     compaction_id TEXT NOT NULL,
     at INTEGER NOT NULL,
     "trigger" TEXT NOT NULL,
     attempt_id TEXT REFERENCES attempts(id),
     owed INTEGER NOT NULL DEFAULT 0 CHECK (owed IN (0, 1)),
     PRIMARY KEY (session_id, compaction_id)
   )`,
  `CREATE INDEX session_compactions_by_attempt
     ON session_compactions (attempt_id) WHERE attempt_id IS NOT NULL`,
  `ALTER TABLE attempts ADD COLUMN compaction_resend INTEGER
     CHECK (compaction_resend IS NULL OR compaction_resend IN (0, 1))`,
  `ALTER TABLE attempts ADD COLUMN compaction_handoff_after INTEGER
     CHECK (compaction_handoff_after IS NULL OR compaction_handoff_after >= 1)`,
  `ALTER TABLE attempts RENAME COLUMN wind_down_why TO wind_down_why_0024`,
  `ALTER TABLE attempts ADD COLUMN wind_down_why TEXT
     CHECK (wind_down_why IS NULL OR wind_down_why IN
       ('paused', 'ended', 'completed', 'compactions'))`,
  `UPDATE attempts SET wind_down_why = wind_down_why_0024`,
  `ALTER TABLE attempts DROP COLUMN wind_down_why_0024`,
);

/**
 * ## `0038` — the surface tree: nodes and operations (surface tree ST1)
 *
 * The target's API as a tree, built from the assets and operations agents record. The
 * grammar of a node's path and what each protocol's nodes are is in
 * `contracts/surface.ts`; `surfaceStore.ts` is every read and write.
 *
 * - `surface_nodes` — one node: a host, a transport, a namespace or an operation. `key` is
 *   the node's own part of its path (`127.0.0.1:8080`, `/orders`, `/{id}`, `GET`,
 *   `graphql:Mutation`, `refundOrder`), unique under its parent. `protocol` is null for a
 *   host, `rest` for a node made from a URL, and the declared protocol otherwise.
 *   `inferred_template` marks the template node inference made for id-like segments, which
 *   is where the next id-like segment under the same parent goes. No CHECK on `level` or
 *   `protocol`, for the baseline's reason: the contract owns both sets and every read
 *   decodes through it.
 *   **SQLite treats two NULLs as distinct in a UNIQUE constraint**, so
 *   `UNIQUE (target_id, parent_id, key)` does not hold for hosts, whose parent is null: the
 *   partial index `surface_nodes_hosts` is what makes a target's host unique.
 * - `surface_node_assets` — the node each asset hangs on, one row per asset: the host node
 *   for a host asset; for an endpoint its method node (an operation, or a transport once an
 *   operation was declared on it), or its gRPC method. Raw assets stay the leaves: `assets`
 *   is untouched and an asset's identity is what it was.
 * - `observation_nodes` — the nodes one observation is recorded on. Its own table and not a
 *   column of `observation_assets`, because one `POST /graphql` asset can carry two
 *   operations in one observation. `asset_id` is the link the row came from, which is what
 *   lets a split move exactly the rows of the assets it moves. A link with no declared
 *   operation is recorded on the asset's own node.
 * - `surface_segment_rules` — the operator's corrections: under this parent, this raw path
 *   segment belongs to this node. A merge writes one per literal segment it folds into a
 *   template, and a split one per segment it takes out, so what is recorded later lands
 *   where the operator put it and not where inference would.
 *
 * **Existing assets get their nodes here**, so a database from before this migration has a
 * whole tree: each asset's REST chain (no operation was declared before now), and one
 * `observation_nodes` row per `observation_assets` link. The inference below is a frozen
 * copy of the contract's as it stood when this was written — a migration does not change
 * when the contract later does.
 */
const surfaceTree = Effect.gen(function* () {
  yield* statements(
    `CREATE TABLE surface_nodes (
       id TEXT PRIMARY KEY,
       target_id TEXT NOT NULL,
       parent_id TEXT REFERENCES surface_nodes(id),
       level TEXT NOT NULL,
       key TEXT NOT NULL,
       protocol TEXT,
       inferred_template INTEGER NOT NULL DEFAULT 0
         CHECK (inferred_template IN (0, 1)),
       created_at INTEGER NOT NULL,
       UNIQUE (target_id, parent_id, key),
       CHECK ((level = 'host') = (parent_id IS NULL)),
       CHECK ((level = 'host') = (protocol IS NULL))
     )`,
    `CREATE UNIQUE INDEX surface_nodes_hosts
       ON surface_nodes (target_id, key) WHERE parent_id IS NULL`,
    `CREATE INDEX surface_nodes_by_parent ON surface_nodes (parent_id)`,
    `CREATE TABLE surface_node_assets (
       asset_id TEXT PRIMARY KEY REFERENCES assets(id),
       node_id TEXT NOT NULL REFERENCES surface_nodes(id)
     )`,
    `CREATE INDEX surface_node_assets_by_node ON surface_node_assets (node_id)`,
    `CREATE TABLE observation_nodes (
       observation_id TEXT NOT NULL REFERENCES observations(id),
       node_id TEXT NOT NULL REFERENCES surface_nodes(id),
       relation TEXT NOT NULL CHECK (relation IN ('tested', 'used')),
       position INTEGER NOT NULL,
       asset_id TEXT NOT NULL REFERENCES assets(id),
       PRIMARY KEY (observation_id, node_id, asset_id, relation)
     )`,
    `CREATE INDEX observation_nodes_by_node ON observation_nodes (node_id)`,
    `CREATE INDEX observation_nodes_by_asset ON observation_nodes (asset_id)`,
    `CREATE TABLE surface_segment_rules (
       parent_id TEXT NOT NULL REFERENCES surface_nodes(id),
       segment TEXT NOT NULL,
       node_id TEXT NOT NULL REFERENCES surface_nodes(id),
       created_at INTEGER NOT NULL,
       PRIMARY KEY (parent_id, segment)
     )`,
    `CREATE INDEX surface_segment_rules_by_node
       ON surface_segment_rules (node_id)`,
  );

  const sql = yield* SqlClient.SqlClient;
  const assets = yield* sql<{
    readonly id: string;
    readonly target_id: string;
    readonly kind: string;
    readonly host: string;
    readonly port: number;
    readonly method: string | null;
    readonly path: string | null;
    readonly first_seen_at: number;
  }>`SELECT id, target_id, kind, host, port, method, path, first_seen_at
       FROM assets ORDER BY first_seen_at, id`;
  // Frozen copies of `isIdSegment` and of the host key (see the note above).
  const idSegment = (segment: string): boolean =>
    /^\d+$/u.test(segment) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
      segment,
    ) ||
    /^[0-9a-f]{16,}$/iu.test(segment);
  const made = new Map<string, string>();
  let count = 0;
  const node = Effect.fnUntraced(function* (
    asset: (typeof assets)[number],
    parentId: string | null,
    level: string,
    key: string,
    protocol: string | null,
    inferred: boolean,
  ) {
    const at = `${asset.target_id}\u0000${parentId ?? ""}\u0000${key}`;
    const known = made.get(at);
    if (known !== undefined) return known;
    count += 1;
    const id = `nod_0038_${String(count).padStart(6, "0")}`;
    yield* sql`INSERT INTO surface_nodes
        (id, target_id, parent_id, level, key, protocol, inferred_template, created_at)
      VALUES (${id}, ${asset.target_id}, ${parentId}, ${level}, ${key}, ${protocol},
              ${inferred ? 1 : 0}, ${asset.first_seen_at})`;
    made.set(at, id);
    return id;
  });
  for (const asset of assets) {
    const authority = asset.host.includes(":") ? `[${asset.host}]` : asset.host;
    let at = yield* node(
      asset,
      null,
      "host",
      `${authority}:${String(asset.port)}`,
      null,
      false,
    );
    if (asset.kind === "endpoint" && asset.method !== null) {
      const path = asset.path ?? "/";
      for (const segment of (path.startsWith("/") ? path.slice(1) : path).split(
        "/",
      )) {
        const inferred = idSegment(segment);
        at = yield* node(
          asset,
          at,
          "namespace",
          inferred ? "/{id}" : `/${segment}`,
          "rest",
          inferred,
        );
      }
      at = yield* node(asset, at, "operation", asset.method, "rest", false);
    }
    yield* sql`INSERT INTO surface_node_assets (asset_id, node_id)
      VALUES (${asset.id}, ${at})`;
  }
  yield* sql`INSERT INTO observation_nodes
      (observation_id, node_id, relation, position, asset_id)
    SELECT oa.observation_id, placed.node_id, oa.relation,
           COALESCE(oa.position, 0), oa.asset_id
      FROM observation_assets oa
      JOIN surface_node_assets placed ON placed.asset_id = oa.asset_id`;
});

/**
 * ## `0039` — the nodes an intent is about, and how a worker's reads start (surface tree ST2)
 *
 * - `intent_nodes` — the surface nodes an intent names, in the order given: at least one for
 *   every intent an agent or the operator creates from here on. A row moves with its node
 *   when the tree does (a merge, a split, a gRPC re-hang) and to the parent when its node
 *   is deleted for being empty, so an intent never names a node that is gone.
 * - `attempts.worker_observations` — the goal's *Workers' observations* setting as it stood
 *   when the attempt started (`pushed` or `pulled`): stamped once, like the compaction
 *   settings of `0037`, and a session reopened by a later attempt keeps the one it was
 *   opened under. Null for an attempt started before it, which reads as `pushed`.
 *
 * **Existing intents get their nodes here**, so a database from before this migration reads
 * whole: the nodes of the observations an intent was anchored to and of those recorded
 * under it (`tested` links), in that order; and for an intent with neither, the target's
 * host nodes. An intent of a target with no tree yet gets none.
 */
const intentNodes = statements(
  `CREATE TABLE intent_nodes (
     intent_id TEXT NOT NULL REFERENCES intents(id),
     node_id TEXT NOT NULL REFERENCES surface_nodes(id),
     position INTEGER NOT NULL,
     PRIMARY KEY (intent_id, node_id)
   )`,
  `CREATE INDEX intent_nodes_by_node ON intent_nodes (node_id)`,
  `ALTER TABLE attempts ADD COLUMN worker_observations TEXT
     CHECK (worker_observations IS NULL
            OR worker_observations IN ('pushed', 'pulled'))`,
  `INSERT INTO intent_nodes (intent_id, node_id, position)
   SELECT intent_id, node_id,
          ROW_NUMBER() OVER (PARTITION BY intent_id ORDER BY first_at, node_id) - 1
     FROM (
       SELECT source.intent_id AS intent_id, placed.node_id AS node_id,
              MIN(source.at) AS first_at
         FROM (
           SELECT intent_id, observation_id, position AS at FROM intent_anchors
           UNION ALL
           SELECT intent_id, id AS observation_id, 1000000 + sequence AS at
             FROM observations
         ) source
         JOIN observation_nodes placed
           ON placed.observation_id = source.observation_id
          AND placed.relation = 'tested'
        GROUP BY source.intent_id, placed.node_id
     )`,
  `INSERT INTO intent_nodes (intent_id, node_id, position)
   SELECT intents.id, hosts.id,
          ROW_NUMBER() OVER (
            PARTITION BY intents.id ORDER BY hosts.created_at, hosts.id) - 1
     FROM intents
     JOIN surface_nodes hosts
       ON hosts.target_id = intents.target_id AND hosts.parent_id IS NULL
    WHERE NOT EXISTS (
      SELECT 1 FROM intent_nodes named WHERE named.intent_id = intents.id)`,
);

/**
 * ## `0040` — gRPC under the path it is served at (surface tree ST3a)
 *
 * Until now a gRPC method hung under its host's own `grpc:/` transport whatever its URL
 * path was, so a gRPC-web or Connect gateway mounted at a prefix lost the prefix
 * (`contracts/surface.ts`). From here on the transport of `/api/grpc/acme.Orders/Get` hangs
 * under the REST namespace `/api/grpc`, and this re-hangs what is already recorded.
 *
 * For every asset on a gRPC method whose path has something before
 * `/package.Service/Method`:
 *
 * - the prefix's namespaces are found or made under the host, segment by segment as a
 *   write places them: the node an operator's rule names, else the parent's inferred
 *   template for an id-like segment, else a literal node;
 * - the `grpc:/` transport, the package parts, the service and the method are copied under
 *   the last of them, and the asset hangs on the copy;
 * - the asset's own rows of `observation_nodes` move to the copy. A row another asset on
 *   the same old method left — a native method and a gateway's shared one node — stays.
 *
 * Then the intents, by ST2's re-hang rule: an intent that named an old gRPC node moves to
 * its copies when no asset is left on that node or below it, and otherwise keeps it and
 * names the copies as well — it was about the native method too. That holds for the method
 * and for every gRPC node above it (a service, a package, the transport), each of which has
 * a copy. Last, the old nodes that hold nothing any more are deleted, methods first.
 *
 * A native gRPC asset (no prefix) is not touched, and a database with no gRPC asset is
 * left exactly as it was. The id inference is a frozen copy, as in `0038`.
 */
const grpcUnderPrefix = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  interface Node {
    readonly id: string;
    readonly target_id: string;
    readonly parent_id: string | null;
    readonly level: string;
    readonly key: string;
    readonly protocol: string | null;
    readonly created_at: number;
  }
  const nodeOf = (id: string) =>
    Effect.map(
      sql<Node>`SELECT id, target_id, parent_id, level, key, protocol, created_at
                  FROM surface_nodes WHERE id = ${id}`,
      (rows) => rows[0],
    );
  const idSegment = (segment: string): boolean =>
    /^\d+$/u.test(segment) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
      segment,
    ) ||
    /^[0-9a-f]{16,}$/iu.test(segment);
  let count = 0;
  /** One node under a parent, by key: the one that is there, or a new one. */
  const ensure = Effect.fnUntraced(function* (input: {
    readonly targetId: string;
    readonly parentId: string;
    readonly level: string;
    readonly key: string;
    readonly protocol: string;
    readonly inferred: boolean;
    readonly at: number;
  }) {
    const found = yield* sql<{
      readonly id: string;
    }>`SELECT id FROM surface_nodes
       WHERE target_id = ${input.targetId} AND parent_id = ${input.parentId}
         AND key = ${input.key}`;
    if (found[0] !== undefined) return found[0].id;
    count += 1;
    const id = `nod_0040_${String(count).padStart(6, "0")}`;
    yield* sql`INSERT INTO surface_nodes
        (id, target_id, parent_id, level, key, protocol, inferred_template, created_at)
      VALUES (${id}, ${input.targetId}, ${input.parentId}, ${input.level}, ${input.key},
              ${input.protocol}, ${input.inferred ? 1 : 0}, ${input.at})`;
    return id;
  });

  const placed = yield* sql<{
    readonly asset_id: string;
    readonly node_id: string;
    readonly target_id: string;
    readonly path: string;
    readonly first_seen_at: number;
  }>`SELECT p.asset_id AS asset_id, p.node_id AS node_id, a.target_id AS target_id,
            a.path AS path, a.first_seen_at AS first_seen_at
       FROM surface_node_assets p
       JOIN surface_nodes n ON n.id = p.node_id
       JOIN assets a ON a.id = p.asset_id
      WHERE n.protocol = 'grpc' AND n.level = 'operation' AND a.path IS NOT NULL
      ORDER BY a.first_seen_at, a.id`;

  /** Each old gRPC node that lost an asset from on or below it, with its copies. */
  const copies = new Map<string, { depth: number; ids: string[] }>();
  for (const asset of placed) {
    // The method's chain up to what carries it: the transport first, the method last.
    const chain: Node[] = [];
    let carrier: Node | undefined;
    let next: string | null = asset.node_id;
    while (next !== null) {
      const node: Node | undefined = yield* nodeOf(next);
      if (node === undefined) break;
      if (node.protocol !== "grpc") {
        carrier = node;
        break;
      }
      chain.unshift(node);
      next = node.parent_id;
    }
    const method = chain.at(-1);
    // Only a method under its host's own transport: that is all there was before this.
    if (
      carrier === undefined ||
      carrier.parent_id !== null ||
      method === undefined ||
      chain[0]?.level !== "transport"
    )
      continue;
    const key = `/${chain
      .slice(1, -1)
      .map((node) => node.key)
      .join(".")}${method.key}`;
    if (!asset.path.endsWith(key)) continue;
    const prefix = asset.path.slice(0, asset.path.length - key.length);
    if (prefix === "") continue;

    let parentId = carrier.id;
    for (const segment of prefix.slice(1).split("/")) {
      const rule = yield* sql<{
        readonly node_id: string;
      }>`SELECT node_id FROM surface_segment_rules
          WHERE parent_id = ${parentId} AND segment = ${segment}`;
      if (rule[0] !== undefined) {
        parentId = rule[0].node_id;
        continue;
      }
      const inferred = idSegment(segment);
      if (inferred) {
        const template = yield* sql<{
          readonly id: string;
        }>`SELECT id FROM surface_nodes
            WHERE parent_id = ${parentId} AND inferred_template = 1
            ORDER BY created_at, id LIMIT 1`;
        if (template[0] !== undefined) {
          parentId = template[0].id;
          continue;
        }
      }
      parentId = yield* ensure({
        targetId: asset.target_id,
        parentId,
        level: "namespace",
        key: inferred ? "/{id}" : `/${segment}`,
        protocol: "rest",
        inferred,
        at: asset.first_seen_at,
      });
    }
    for (const [depth, node] of chain.entries()) {
      parentId = yield* ensure({
        targetId: asset.target_id,
        parentId,
        level: node.level,
        key: node.key,
        protocol: "grpc",
        inferred: false,
        at: node.created_at,
      });
      const known = copies.get(node.id) ?? { depth, ids: [] };
      if (!known.ids.includes(parentId)) known.ids.push(parentId);
      copies.set(node.id, known);
    }
    yield* sql`UPDATE surface_node_assets SET node_id = ${parentId}
                WHERE asset_id = ${asset.asset_id}`;
    // `OR IGNORE`, then the leftovers: a row already on the copy stays one row.
    yield* sql`UPDATE OR IGNORE observation_nodes SET node_id = ${parentId}
                WHERE asset_id = ${asset.asset_id} AND node_id = ${method.id}`;
    yield* sql`DELETE FROM observation_nodes
                WHERE asset_id = ${asset.asset_id} AND node_id = ${method.id}`;
  }

  // The intents, then what is empty: methods before the nodes above them.
  const old = [...copies].sort((a, b) => b[1].depth - a[1].depth);
  for (const [nodeId, { ids }] of old) {
    const left = yield* sql<{ readonly assets: number }>`
      WITH RECURSIVE below(id) AS (
        SELECT ${nodeId}
        UNION ALL
        SELECT child.id FROM surface_nodes child JOIN below ON child.parent_id = below.id
      )
      SELECT COUNT(*) AS assets FROM surface_node_assets
       WHERE node_id IN (SELECT id FROM below)`;
    const [first, ...others] = ids;
    if (first === undefined) continue;
    // Nothing left on it or below it: its intents go to its first copy and name the
    // others beside that. Something left: they keep it, and name every copy beside it.
    const emptied = (left[0]?.assets ?? 0) === 0;
    if (emptied) {
      yield* sql`UPDATE OR IGNORE intent_nodes SET node_id = ${first}
                  WHERE node_id = ${nodeId}`;
      yield* sql`DELETE FROM intent_nodes WHERE node_id = ${nodeId}`;
    }
    const kept = emptied ? first : nodeId;
    for (const added of emptied ? others : ids) {
      yield* sql`INSERT OR IGNORE INTO intent_nodes (intent_id, node_id, position)
        SELECT named.intent_id, ${added},
               (SELECT MAX(own.position) + 1 FROM intent_nodes own
                 WHERE own.intent_id = named.intent_id)
          FROM intent_nodes named WHERE named.node_id = ${kept}`;
    }
    yield* sql`DELETE FROM surface_nodes
                WHERE id = ${nodeId}
                  AND NOT EXISTS (SELECT 1 FROM surface_nodes child
                                   WHERE child.parent_id = ${nodeId})
                  AND NOT EXISTS (SELECT 1 FROM surface_node_assets held
                                   WHERE held.node_id = ${nodeId})
                  AND NOT EXISTS (SELECT 1 FROM observation_nodes recorded
                                   WHERE recorded.node_id = ${nodeId})
                  AND NOT EXISTS (SELECT 1 FROM intent_nodes named
                                   WHERE named.node_id = ${nodeId})`;
  }
});

/**
 * `0041` — the butler's stage (surface tree ST3b-1).
 *
 * A round's butler is a stage of its own, **before** the chain: kind `butler`, stage `0`,
 * so the chain's stages keep the numbers every draft, suggestion and worker stage names
 * them by. `round_stages` (0007) refuses both — `kind IN ('challenger', 'main')` and
 * `stage >= 1` — and SQLite cannot alter a CHECK, so the table is rebuilt with the two
 * widened and nothing else changed: the same columns in the same order, the same primary
 * key, every row copied. No table references `round_stages` and it has no index or trigger
 * of its own, so the drop and the rename move nothing else.
 *
 * Rounds from before this migration have no stage `0` and run as they did: a butler stage
 * exists only for a round opened with one in its chain snapshot.
 *
 * The butler is an **agent role** too — a target's `agents/butler.md` is loaded like every
 * other definition — so `agent_records.role` has to admit it, and is rebuilt the same way,
 * as `0035` rebuilt it for the triager: every column it has, every row copied, and nothing
 * references the table.
 */
const butlerStage = statements(
  `CREATE TABLE round_stages_with_butler (
     round_id TEXT NOT NULL REFERENCES planner_rounds(id),
     stage INTEGER NOT NULL CHECK (stage >= 0),
     kind TEXT NOT NULL CHECK (kind IN ('butler', 'challenger', 'main')),
     definition_id TEXT NOT NULL CHECK (length(definition_id) > 0),
     brief TEXT NOT NULL,
     pill_harness TEXT,
     pill_model TEXT,
     pill_thinking TEXT,
     status TEXT NOT NULL DEFAULT 'waiting'
       CHECK (status IN ('waiting', 'running', 'done', 'skipped', 'interrupted', 'not_run')),
     failure TEXT,
     harness_session_id TEXT,
     harness_instance_id TEXT,
     provider_id TEXT,
     model_id TEXT,
     thinking TEXT,
     message TEXT,
     given_drafts INTEGER NOT NULL DEFAULT 0,
     given_suggestions INTEGER NOT NULL DEFAULT 0,
     started_at INTEGER,
     ended_at INTEGER,
     PRIMARY KEY (round_id, stage)
   )`,
  `INSERT INTO round_stages_with_butler (round_id, stage, kind, definition_id, brief,
       pill_harness, pill_model, pill_thinking, status, failure, harness_session_id,
       harness_instance_id, provider_id, model_id, thinking, message, given_drafts,
       given_suggestions, started_at, ended_at)
   SELECT round_id, stage, kind, definition_id, brief, pill_harness, pill_model,
          pill_thinking, status, failure, harness_session_id, harness_instance_id,
          provider_id, model_id, thinking, message, given_drafts, given_suggestions,
          started_at, ended_at
     FROM round_stages`,
  `DROP TABLE round_stages`,
  `ALTER TABLE round_stages_with_butler RENAME TO round_stages`,
  `CREATE TABLE agent_records_with_butler (
     target_id TEXT NOT NULL,
     name TEXT NOT NULL CHECK (length(name) > 0),
     role TEXT NOT NULL CHECK (role IN
       ('importer', 'goal', 'main', 'challenger', 'worker', 'triager', 'butler')),
     description TEXT NOT NULL,
     body TEXT NOT NULL,
     file TEXT NOT NULL,
     file_text TEXT,
     text_hash TEXT NOT NULL DEFAULT '',
     loaded_at INTEGER NOT NULL,
     first_seen_at INTEGER NOT NULL,
     mark TEXT CHECK (mark IS NULL OR mark IN ('new', 'changed')),
     state TEXT NOT NULL DEFAULT 'loaded'
       CHECK (state IN ('loaded', 'file_missing', 'claimed_twice', 'file_not_offered')),
     claimed_by TEXT NOT NULL DEFAULT '[]',
     seeded_revision TEXT,
     PRIMARY KEY (target_id, name)
   )`,
  `INSERT INTO agent_records_with_butler (
     target_id, name, role, description, body, file, file_text, text_hash, loaded_at,
     first_seen_at, mark, state, claimed_by, seeded_revision
   )
   SELECT target_id, name, role, description, body, file, file_text, text_hash, loaded_at,
          first_seen_at, mark, state, claimed_by, seeded_revision
     FROM agent_records`,
  `DROP TABLE agent_records`,
  `ALTER TABLE agent_records_with_butler RENAME TO agent_records`,
);

/**
 * `0042`: **constraints** (surface tree ST3b-2).
 *
 * - **`constraints`**: one rule agents are given, on one node of the surface tree or — with
 *   `node_id` null — on the whole target. `pending` (a worker's proposal, for its goal's
 *   butler) → `approved` | `operator_review` → `approved` | `rejected`; `approved` →
 *   `retired`. Deleting removes the row. A row of any status keeps its node from being
 *   pruned, which is what makes the reference safe.
 * - **`constraint_evidence`**: what a proposal cites, in order: observations and stored
 *   proxy requests.
 * - **`constraint_revisions`**, one row per target: moved by every change to what agents are
 *   given — an approval, an edit, a move, a retirement, the deletion of an approved one.
 * - **`attempt_constraints`**: the constraints an attempt's system prompt was built with, as
 *   they read then. No reference to `constraints`: a deleted constraint leaves the copy, and
 *   what a session is told after a compaction is the difference between this and now.
 * - **`attempts.constraints_revision`**: the revision that prompt was built at.
 * - **`attempts.end_constraint_id`**: the constraint an attempt that ended
 *   `constraint_prohibited` named.
 *
 * And **`register_fact` is gone**: a fact an agent saved and nobody decided can no longer be
 * decided anywhere, so it is declined here, with a reason that says so. Its text stays in
 * its row and in the Event log.
 */
const constraints = statements(
  `CREATE TABLE constraints (
     id TEXT PRIMARY KEY,
     target_id TEXT NOT NULL,
     node_id TEXT REFERENCES surface_nodes(id),
     kind TEXT NOT NULL CHECK (kind IN ('behavioural', 'policy')),
     rule TEXT NOT NULL CHECK (length(rule) > 0),
     why TEXT,
     status TEXT NOT NULL CHECK (status IN
       ('pending', 'operator_review', 'approved', 'rejected', 'retired')),
     created_by TEXT NOT NULL CHECK (created_by IN ('operator', 'worker')),
     goal_id TEXT,
     intent_id TEXT,
     attempt_id TEXT,
     caller_scope TEXT,
     operation_id TEXT,
     remark TEXT,
     duplicate_of TEXT,
     decided_by TEXT CHECK (decided_by IS NULL OR decided_by IN ('operator', 'butler')),
     reject_reason TEXT,
     created_at INTEGER NOT NULL,
     decided_at INTEGER,
     edited_at INTEGER,
     retired_at INTEGER,
     CHECK ((created_by = 'worker') = (attempt_id IS NOT NULL))
   )`,
  `CREATE INDEX constraints_by_target ON constraints (target_id, status)`,
  `CREATE INDEX constraints_by_node ON constraints (node_id)`,
  `CREATE TABLE constraint_evidence (
     constraint_id TEXT NOT NULL REFERENCES constraints(id) ON DELETE CASCADE,
     position INTEGER NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('observation', 'request')),
     ref TEXT NOT NULL CHECK (length(ref) > 0),
     PRIMARY KEY (constraint_id, position)
   )`,
  `CREATE TABLE constraint_revisions (
     target_id TEXT PRIMARY KEY,
     revision INTEGER NOT NULL CHECK (revision > 0)
   )`,
  `CREATE TABLE attempt_constraints (
     attempt_id TEXT NOT NULL REFERENCES attempts(id),
     constraint_id TEXT NOT NULL,
     position INTEGER NOT NULL,
     kind TEXT NOT NULL,
     rule TEXT NOT NULL,
     node_path TEXT,
     PRIMARY KEY (attempt_id, constraint_id)
   )`,
  `ALTER TABLE attempts ADD COLUMN constraints_revision INTEGER`,
  `ALTER TABLE attempts ADD COLUMN end_constraint_id TEXT`,
  `CREATE INDEX attempts_by_end_constraint ON attempts (end_constraint_id)
     WHERE end_constraint_id IS NOT NULL`,
  `UPDATE facts
      SET status = 'declined',
          decline_reason = 'Agents no longer save facts: register_fact was removed. Nobody had decided this one.',
          decided_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE status = 'pending'`,
);

/**
 * `0043`: **only live rules hold a node** (surface tree ST3c, ST3b-2 review 1 L5).
 *
 * A `pending`, `operator_review` or `approved` constraint keeps its node from being pruned;
 * a `retired` or `rejected` one does not. When its node goes, such a row loses the reference
 * and keeps the node's path in **`constraints.node_path`**: what the next briefing and the
 * "Blocked by" lines name it by. `node_path` is set only then, with `node_id` null, so a
 * row with neither is still the whole target's.
 */
const constraintNodePath = statements(
  `ALTER TABLE constraints ADD COLUMN node_path TEXT`,
);

/**
 * `0044`: **a note says who acted on it, and a goal's end closes the ones still waiting**
 * (surface tree ST3c, items 16 and 17).
 *
 * `planner_notes.state` (0009) gains two states, so the table is rebuilt — SQLite cannot
 * widen a `CHECK` in place:
 *
 * - **`done`** — the round's butler acted on a housekeeping note. Only the butler writes it;
 *   `adopted` and `declined` stay the main agent's (or a butler's decline). Like `adopted` it
 *   names the intents and the round.
 * - **`goal_ended`** — the goal ended while the note waited. No round resolved it, so it has
 *   no `resolved_round_id`; `resolved_at` is the goal's end and `outcome_reason` says so.
 *
 * `round_notes` references this table, so the rows are copied to a temporary table first and
 * the foreign keys are deferred to the commit: dropping the old table and renaming the new
 * one in its place leaves `round_notes`' reference by name intact. The notes of a goal that
 * already ended with one waiting are closed the same way, at the goal's end.
 */
const plannerNoteOutcomes = statements(
  `PRAGMA defer_foreign_keys = ON`,
  `CREATE TEMP TABLE planner_notes_0044 AS SELECT * FROM planner_notes`,
  `CREATE TABLE planner_notes_rebuilt (
     id TEXT PRIMARY KEY,
     goal_id TEXT NOT NULL REFERENCES goals(id),
     target_id TEXT NOT NULL,
     number INTEGER NOT NULL CHECK (number >= 1),
     caller_scope TEXT NOT NULL CHECK (length(caller_scope) > 0),
     operation_id TEXT NOT NULL CHECK (length(operation_id) > 0),
     text TEXT NOT NULL CHECK (length(text) > 0),
     intent_ids TEXT NOT NULL DEFAULT '[]',
     harness_session_id TEXT,
     sent_at INTEGER NOT NULL,
     state TEXT NOT NULL DEFAULT 'waiting'
       CHECK (state IN ('waiting', 'adopted', 'declined', 'done', 'goal_ended')),
     outcome_reason TEXT,
     resolved_intent_ids TEXT,
     resolved_round_id TEXT REFERENCES planner_rounds(id),
     resolved_at INTEGER,
     CHECK ((state IN ('waiting', 'goal_ended')) = (resolved_round_id IS NULL)),
     CHECK ((state = 'waiting') = (resolved_at IS NULL)),
     CHECK (state NOT IN ('declined', 'goal_ended')
            OR length(trim(coalesce(outcome_reason, ''))) > 0),
     UNIQUE (goal_id, number)
   )`,
  `DROP TABLE planner_notes`,
  `ALTER TABLE planner_notes_rebuilt RENAME TO planner_notes`,
  `INSERT INTO planner_notes SELECT * FROM temp.planner_notes_0044`,
  `DROP TABLE temp.planner_notes_0044`,
  `CREATE INDEX planner_notes_goal_idx ON planner_notes(goal_id, state)`,
  `UPDATE planner_notes
      SET state = 'goal_ended',
          outcome_reason = 'The goal ended before it was acted on.',
          resolved_at = (SELECT coalesce(g.ended_at, planner_notes.sent_at)
                           FROM goals AS g WHERE g.id = planner_notes.goal_id)
    WHERE state = 'waiting'
      AND goal_id IN (SELECT id FROM goals WHERE status NOT IN ('running', 'paused'))`,
);

/**
 * `0045`: **a rule waiting for the operator says who sent it** (surface tree ST3c, L6).
 *
 * A proposal reaches `operator_review` two ways: its goal's butler sends it on, or its goal
 * ends before the butler judged it (0044's sibling for notes). **`constraints.sent_by`** says
 * which — `butler` or `goal_end` — so the Constraints view does not credit the butler with
 * a goal's end. Rows already waiting are backfilled: the goal's end wrote its fixed remark,
 * and every other way there was the butler. A decided row keeps null: who sent it was not
 * recorded before this, and nothing reads it once the operator has decided.
 */
const constraintSentBy = statements(
  `ALTER TABLE constraints ADD COLUMN sent_by TEXT
     CHECK (sent_by IS NULL OR sent_by IN ('butler', 'goal_end'))`,
  `UPDATE constraints
      SET sent_by = CASE
            WHEN remark = 'its goal ended before its butler judged it' THEN 'goal_end'
            ELSE 'butler'
          END
    WHERE status = 'operator_review'`,
);

/**
 * `0046`: **an already-ended goal's undecided proposals go to the operator** (surface tree
 * ST3c fix 1, RV-M1b).
 *
 * Since ST3c a goal's end hands its `pending` proposals to the operator in the same
 * transaction (`endGoalWithin`), and 0044 closed an already-ended goal's waiting notes — but
 * nothing handed on the proposals of a goal that ended before this code ran. They would wait
 * for a butler that never comes, counted "with its goal's butler" forever, and the operator
 * cannot delete a `pending` row. They are handed on now as the goal's end hands one: the same
 * remark, `sent_by = 'goal_end'`. A paused goal's proposals wait for its butler, as at a
 * pause.
 */
const endedGoalProposals = statements(
  `UPDATE constraints
      SET status = 'operator_review',
          remark = 'its goal ended before its butler judged it',
          sent_by = 'goal_end'
    WHERE status = 'pending'
      AND goal_id IN (SELECT id FROM goals WHERE status NOT IN ('running', 'paused'))`,
);

/**
 * `0047`: **facts on nodes, the contradicted mark, goal links** (surface tree ST4).
 *
 * - **`facts.node_id`**: the node of the surface tree a fact holds on, inherited down it as
 *   a constraint is; null is the whole target, which every fact written before this is.
 *   Only an approved fact holds its node: retiring one releases it, and a retired fact
 *   whose node is pruned loses the reference.
 * - **`fact_history.node_id`** and **`fact_history.contradicted_by` /
 *   `contradicted_reason`**: where the fact sat and whether a check had contradicted it,
 *   at each revision that changed it — so the set of any revision is rebuilt with the node
 *   each fact sat on then and the mark it carried. No foreign key: a node a merge folds away
 *   is renamed here as on the fact (the place was renamed, not the fact).
 * - **`facts.contradicted_by` / `contradicted_reason` / `contradicted_at`**: the attempt of a
 *   `fact_check` intent that ended disagreeing with the fact, and its one-line reason. Set
 *   with the attempt's end, cleared only by the operator (an edit or *Keep as is*).
 * - **`intents.fact_id`**: the operator fact a `fact_check` intent tests, when it names one.
 * - **`goal_reads`**: goal B reads goal A's observations as its own (F8's link). One-way,
 *   same target (the store checks it), never a goal to itself, one row per pair. Removing a
 *   link deletes its row.
 */
const factNodesAndGoalReads = statements(
  `ALTER TABLE facts ADD COLUMN node_id TEXT REFERENCES surface_nodes(id)`,
  `CREATE INDEX facts_by_node ON facts (node_id)`,
  `ALTER TABLE facts ADD COLUMN contradicted_by TEXT`,
  `ALTER TABLE facts ADD COLUMN contradicted_reason TEXT`,
  `ALTER TABLE facts ADD COLUMN contradicted_at INTEGER`,
  `ALTER TABLE fact_history ADD COLUMN node_id TEXT`,
  `ALTER TABLE fact_history ADD COLUMN contradicted_by TEXT`,
  `ALTER TABLE fact_history ADD COLUMN contradicted_reason TEXT`,
  `ALTER TABLE intents ADD COLUMN fact_id TEXT REFERENCES facts(id)`,
  `CREATE TABLE goal_reads (
     reader_goal_id TEXT NOT NULL REFERENCES goals(id),
     source_goal_id TEXT NOT NULL REFERENCES goals(id),
     created_at INTEGER NOT NULL,
     PRIMARY KEY (reader_goal_id, source_goal_id),
     CHECK (reader_goal_id <> source_goal_id)
   )`,
  `CREATE INDEX goal_reads_by_source ON goal_reads (source_goal_id)`,
);

/**
 * `0048`: **a fact check marks only the words it checked** (surface tree ST4 fix 1, RV-M2).
 *
 * - **`attempts.fact_revision`**: the revision of the operator fact its `fact_check` intent
 *   names (`intents.fact_id`), as the fact stood when the attempt started — its newest
 *   `fact_history` row. Null when its intent names no fact, and for every attempt started
 *   before this.
 * - **`attempts.end_outdated_fact_id`**: the fact an end that disagreed with it did *not*
 *   mark, because the operator had changed its words since the attempt started. The end
 *   says it disagreed with an earlier version; the fact carries nothing new.
 */
const factCheckRevision = statements(
  `ALTER TABLE attempts ADD COLUMN fact_revision INTEGER`,
  `ALTER TABLE attempts ADD COLUMN end_outdated_fact_id TEXT REFERENCES facts(id)`,
);

/**
 * `0049`: **drops `attempts.fact_revision`** (ST4b, ST4 review 2 RV2-L1 and N3).
 *
 * The words a fact check checked are derived from `attempts.facts_revision` — the facts
 * revision the attempt was told, which a Resume, a continuation and a replacement keep from
 * the attempt they carry on — as the fact's newest `fact_history` row at or below it. The
 * column `0048` stamped at each insert gave a carried-on check the words as they stood when
 * *it* started, not those it was told, and nothing reads it now. Nothing references it (no
 * index, key or view), so SQLite drops it in place; every other row and column is untouched.
 * `end_outdated_fact_id` stays.
 */
const dropFactCheckRevision = statements(
  `ALTER TABLE attempts DROP COLUMN fact_revision`,
);

/**
 * `0050`: **a challenger's side-quest draft** (findings loop F8b fix 1, RV-M1).
 *
 * - **`round_drafts.side_quest_why`**: set when a challenger saved the draft as a side-quest —
 *   a direction outside the goal's objective but worth testing — with why. Null for every
 *   other draft, and for every draft saved before this. The main agent promoting such a draft
 *   proposes it to the operator as `propose_intent` would.
 */
const draftSideQuest = statements(
  `ALTER TABLE round_drafts ADD COLUMN side_quest_why TEXT`,
);

/**
 * `0051`: **drops `attempts.worker_observations`** (Follow-ups E, the operator's ruling of
 * 2026-12-08 after ST5: keep *pushed*, delete the *pulled* arm).
 *
 * `0039` stamped each attempt with the goal's *Workers' observations* setting (`pushed` or
 * `pulled`). The setting is gone, every worker is told what a pushed worker was, and nothing
 * reads the stamp any more. Nothing references the column (no index, key or view); its one
 * CHECK is its own, so SQLite drops it in place, as `0049` dropped `fact_revision`. Every other
 * row and column is untouched. An attempt that ran pulled keeps nothing of it but its
 * transcript, which is what it was told.
 */
const dropWorkerObservations = statements(
  `ALTER TABLE attempts DROP COLUMN worker_observations`,
);

/**
 * `0052`: **the findings store** (findings loop F6a; DECISIONS §16, "minimal implementation:
 * versioned finding, cached report").
 *
 * - **`findings`**: one confirmed claim about the target. `id` is its display id, `F-<number>`,
 *   numbered in this file — one file per target, so per target. It remembers where it came
 *   from (`source_goal_id`, `source_intent_id`, the attempt that confirmed it) and **which
 *   settling of that intent made it** (`source_settled_at`, the intent's `completed_at` then):
 *   `UNIQUE (source_intent_id, source_settled_at)` is the store's once-per-settling rule held
 *   by the file itself, so a replay or a re-delivery of the same settling cannot add a second
 *   finding, while the same intent reopened and confirmed again makes a new one (duplicates
 *   are allowed; the operator withdraws one). `revision` is its current revision. Withdrawal
 *   (`withdrawn_at`, `withdraw_reason`, both or neither) is stored here and **is not a
 *   revision**: it never makes a report stale. No un-withdraw.
 * - **`finding_revisions`**: what the finding said at each revision — claim, impact,
 *   limitations (null: not written yet), the observation ids and evidence (Caido request) ids
 *   it rests on as JSON arrays, who wrote it (`bit` for revision 1, `planner` with its round
 *   and harness session for an update) and a one-line *what changed*. The revision moves only
 *   on these report-relevant fields.
 * - **`reports`**: a report written from one revision (`source_revision`), with the
 *   reviewer's notes and whether it needs the operator. Read here, written by F6b. A report is
 *   stale iff its `source_revision` is behind the finding's `revision` — derived, never stored.
 */
const findingsStore = statements(
  `CREATE TABLE findings (
    id TEXT PRIMARY KEY,
    number INTEGER NOT NULL UNIQUE CHECK (number > 0),
    target_id TEXT NOT NULL,
    source_goal_id TEXT NOT NULL REFERENCES goals(id),
    source_intent_id TEXT NOT NULL REFERENCES intents(id),
    source_attempt_id TEXT REFERENCES attempts(id),
    source_settled_at INTEGER NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    created_at INTEGER NOT NULL,
    withdrawn_at INTEGER,
    withdraw_reason TEXT,
    CHECK (id = 'F-' || number),
    CHECK ((withdrawn_at IS NULL) = (withdraw_reason IS NULL)),
    CHECK (withdraw_reason IS NULL OR length(trim(withdraw_reason)) > 0),
    UNIQUE (source_intent_id, source_settled_at)
  )`,
  `CREATE TABLE finding_revisions (
    finding_id TEXT NOT NULL REFERENCES findings(id),
    revision INTEGER NOT NULL CHECK (revision > 0),
    claim TEXT NOT NULL CHECK (length(trim(claim)) > 0),
    impact TEXT,
    limitations TEXT,
    observation_ids TEXT NOT NULL,
    evidence_ids TEXT NOT NULL,
    author TEXT NOT NULL CHECK (author IN ('bit', 'planner')),
    round_id TEXT,
    harness_session_id TEXT,
    caller_scope TEXT,
    operation_id TEXT,
    what_changed TEXT NOT NULL CHECK (length(trim(what_changed)) > 0),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (finding_id, revision),
    CHECK ((author = 'planner') = (round_id IS NOT NULL))
  )`,
  `CREATE TABLE reports (
    id TEXT PRIMARY KEY,
    finding_id TEXT NOT NULL REFERENCES findings(id),
    source_revision INTEGER NOT NULL CHECK (source_revision > 0),
    content TEXT NOT NULL,
    review_notes TEXT,
    needs_operator INTEGER NOT NULL DEFAULT 0 CHECK (needs_operator IN (0, 1)),
    created_at INTEGER NOT NULL,
    FOREIGN KEY (finding_id, source_revision)
      REFERENCES finding_revisions(finding_id, revision)
  )`,
  `CREATE INDEX reports_by_finding ON reports (finding_id, created_at)`,
);

/**
 * `0053`: **the report reviewer's role** (findings loop F6b).
 *
 * A target's agent definitions are kept in `agent_records`, whose `role` is held to a
 * closed list by a CHECK (`0041` last). A `report_reviewer` definition — bit's seeded
 * `report-reviewer.md`, or the operator's own — would be refused there, and SQLite cannot
 * alter a CHECK, so the table is rebuilt with the role added: every row and column as it
 * was. Nothing references the table.
 */
const reportReviewerRole = statements(
  `CREATE TABLE agent_records_with_reviewer (
     target_id TEXT NOT NULL,
     name TEXT NOT NULL CHECK (length(name) > 0),
     role TEXT NOT NULL CHECK (role IN
       ('importer', 'goal', 'main', 'challenger', 'worker', 'triager', 'butler',
        'report_reviewer')),
     description TEXT NOT NULL,
     body TEXT NOT NULL,
     file TEXT NOT NULL,
     file_text TEXT,
     text_hash TEXT NOT NULL DEFAULT '',
     loaded_at INTEGER NOT NULL,
     first_seen_at INTEGER NOT NULL,
     mark TEXT CHECK (mark IS NULL OR mark IN ('new', 'changed')),
     state TEXT NOT NULL DEFAULT 'loaded'
       CHECK (state IN ('loaded', 'file_missing', 'claimed_twice', 'file_not_offered')),
     claimed_by TEXT NOT NULL DEFAULT '[]',
     seeded_revision TEXT,
     PRIMARY KEY (target_id, name)
   )`,
  `INSERT INTO agent_records_with_reviewer (
     target_id, name, role, description, body, file, file_text, text_hash, loaded_at,
     first_seen_at, mark, state, claimed_by, seeded_revision
   )
   SELECT target_id, name, role, description, body, file, file_text, text_hash, loaded_at,
          first_seen_at, mark, state, claimed_by, seeded_revision
     FROM agent_records`,
  `DROP TABLE agent_records`,
  `ALTER TABLE agent_records_with_reviewer RENAME TO agent_records`,
);

/**
 * `0054`: **the report pipeline** (findings loop F6b-1).
 *
 * - **`report_submissions`**: one report a worker submitted on a finding intent
 *   (`submit_report`), and where it stands: `received → triaging → reviewing → accepted |
 *   returned | dismissed`, or `review_failed` waiting for the operator. Its id is the report
 *   id the worker holds (`rpt_…`), and the row is its own receipt: `operation_key` (the
 *   caller's scope, the tool and the operation id) is unique, `request_hash` says whether a
 *   second call under it was the same input. `session_attempt_id` is the attempt that opened
 *   the worker's harness session — a Resume reopens it under a new attempt — which is what
 *   the dismissal and return counts are kept under. The fields are the worker's as sent:
 *   short claim, impact and limitations, marker results with their request ids, the cited
 *   requests, the body, and the proof files, copied at submission into `snapshot_folder`, a
 *   folder bit owns, so a worker that edits its `proofs/` afterwards changes nothing that is
 *   under review. `stage` is the stage the report is in or failed in, `stage_failures` the
 *   runs of it that gave no verdict since it was entered (or re-run). `verdict_reason` is
 *   the triager's dismissal or the reviewer's notes, `decided_by` who settled it. `told_at`:
 *   when the worker was answered the verdict by `await_report_verdict`; `notice_sent_at`:
 *   when bit sent it the one-line notice instead.
 * - **`report_runs`**: each run of a stage on a report — a harness session of its own, as
 *   `triage_runs` is for a claim — numbered per report and stage, with the verdict it gave
 *   or why it gave none.
 * - **`findings`** gains where it came from when a report made it (`source_report_id`,
 *   unique) and its proofs' folder in the workspace (`proofs_folder`), with when the copy
 *   finished (`proofs_copied_at`; null is *proofs missing*, which a restart retries).
 * - A finding intent's attempt that ended Positive before this carries `end_result`
 *   `confirmed`, as one does from now on (`endResultOf`): a finding intent is now settled
 *   by its result like a fact check, and an older Positive end, written when a finding's
 *   positive carried no result, would otherwise read as voided.
 */
const reportPipeline = statements(
  `CREATE TABLE report_submissions (
    id TEXT PRIMARY KEY,
    target_id TEXT NOT NULL,
    goal_id TEXT NOT NULL REFERENCES goals(id),
    intent_id TEXT NOT NULL REFERENCES intents(id),
    attempt_id TEXT NOT NULL REFERENCES attempts(id),
    session_attempt_id TEXT NOT NULL REFERENCES attempts(id),
    harness_session_id TEXT,
    operation_key TEXT NOT NULL UNIQUE,
    operation_id TEXT NOT NULL,
    caller_scope TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    claim TEXT NOT NULL CHECK (length(trim(claim)) > 0),
    impact TEXT NOT NULL,
    limitations TEXT NOT NULL,
    marker_results TEXT NOT NULL,
    cited_requests TEXT NOT NULL,
    body TEXT NOT NULL,
    proof_files TEXT NOT NULL,
    snapshot_folder TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN
      ('received', 'triaging', 'reviewing', 'accepted', 'returned', 'dismissed',
       'review_failed')),
    stage TEXT NOT NULL DEFAULT 'triage' CHECK (stage IN ('triage', 'review')),
    stage_failures INTEGER NOT NULL DEFAULT 0 CHECK (stage_failures >= 0),
    failure TEXT,
    verdict_reason TEXT,
    decided_by TEXT CHECK (decided_by IS NULL OR decided_by IN
      ('triager', 'reviewer', 'operator')),
    needs_operator INTEGER NOT NULL DEFAULT 0 CHECK (needs_operator IN (0, 1)),
    finding_id TEXT REFERENCES findings(id),
    settled_at INTEGER,
    told_at INTEGER,
    notice_sent_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK ((state = 'accepted') = (finding_id IS NOT NULL)),
    CHECK ((state IN ('accepted', 'returned', 'dismissed')) = (settled_at IS NOT NULL)),
    CHECK ((state = 'review_failed') = (failure IS NOT NULL))
  )`,
  `CREATE INDEX report_submissions_by_intent
     ON report_submissions (intent_id, created_at)`,
  `CREATE INDEX report_submissions_by_session
     ON report_submissions (session_attempt_id, created_at)`,
  `CREATE INDEX report_submissions_by_state ON report_submissions (target_id, state)`,
  `CREATE TABLE report_runs (
    id TEXT PRIMARY KEY,
    report_id TEXT NOT NULL REFERENCES report_submissions(id),
    target_id TEXT NOT NULL,
    stage TEXT NOT NULL CHECK (stage IN ('triage', 'review')),
    number INTEGER NOT NULL CHECK (number > 0),
    trigger TEXT NOT NULL CHECK (trigger IN ('submit', 'retry', 'restart', 'operator')),
    definition_id TEXT,
    harness_session_id TEXT,
    harness_instance_id TEXT,
    driver TEXT,
    provider_id TEXT,
    model_id TEXT,
    model TEXT,
    thinking TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    verdict TEXT CHECK (verdict IS NULL OR verdict IN
      ('valid', 'dismissed', 'couldnt_check', 'accepted', 'returned')),
    cause TEXT,
    reason TEXT,
    UNIQUE (report_id, stage, number)
  )`,
  `ALTER TABLE findings ADD COLUMN source_report_id TEXT REFERENCES report_submissions(id)`,
  `ALTER TABLE findings ADD COLUMN proofs_folder TEXT`,
  `ALTER TABLE findings ADD COLUMN proofs_copied_at INTEGER`,
  `CREATE UNIQUE INDEX findings_by_source_report ON findings (source_report_id)
     WHERE source_report_id IS NOT NULL`,
  `UPDATE attempts SET end_result = 'confirmed'
     WHERE end_verdict = 'positive' AND end_result IS NULL
       AND intent_id IN (SELECT id FROM intents WHERE kind = 'finding')`,
);

/**
 * `0055`: **a worker parked on its report, and the verdict it is owed** (findings loop F6c).
 *
 * - **`attempts.parked_at`**: when the attempt's turn ended while a report of its intent was
 *   still with the triager, the reviewer or the operator — or was settled with its verdict
 *   not yet delivered — and its chain parked it: its session closed, the intent's claim
 *   kept. An attempt **is parked** while this is set and it still holds its intent's claim;
 *   the wake that hands the claim to its continuing attempt, a Stop or the goal's end is
 *   what ends that, and none of them clears the column — it stays as the record that the
 *   attempt was parked.
 * - **`report_wakes`**: the verdict bit owes a worker, one row per settled report, written
 *   in the transaction that settles it (the reviewer's or the triager's verdict, the
 *   operator's Accept or Return; a Re-run is not a verdict). `attempt_id` is the attempt
 *   owed it: the one parked on the intent when the verdict landed, else the one that
 *   submitted the report. `delivered_at` is null until the verdict has reached a worker of
 *   the intent — as the answer to its `await_report_verdict` (`await`), as the first
 *   message of the session bit reopened for it (`wake`), or as the first message of a
 *   fresh worker when that session could not be reopened or no worker was parked
 *   (`fresh`) — and `delivered_to_attempt_id` says which attempt got it. A restart
 *   delivers every row still undelivered whose intent is still held by a parked attempt.
 *
 * Reports settled before this migration get no row: they were told by the notice and the
 * hand-off lines this slice removes, and nothing waits on them.
 */
const reportWakes = statements(
  `ALTER TABLE attempts ADD COLUMN parked_at INTEGER`,
  `CREATE TABLE report_wakes (
    report_id TEXT PRIMARY KEY REFERENCES report_submissions(id),
    target_id TEXT NOT NULL,
    intent_id TEXT NOT NULL REFERENCES intents(id),
    attempt_id TEXT NOT NULL REFERENCES attempts(id),
    verdict TEXT NOT NULL CHECK (verdict IN ('accepted', 'returned', 'dismissed')),
    created_at INTEGER NOT NULL,
    delivered_at INTEGER,
    delivered_to_attempt_id TEXT REFERENCES attempts(id),
    delivered_by TEXT CHECK (delivered_by IS NULL OR delivered_by IN
      ('await', 'wake', 'fresh')),
    CHECK ((delivered_at IS NULL) = (delivered_by IS NULL)),
    CHECK ((delivered_at IS NULL) = (delivered_to_attempt_id IS NULL))
  )`,
  `CREATE INDEX report_wakes_undelivered ON report_wakes (intent_id)
     WHERE delivered_at IS NULL`,
);

/**
 * `0056`: **drops `report_submissions.notice_sent_at`** (Follow-ups K, F6c's "remove next" 1).
 *
 * `0054` kept when bit sent a worker the one-line verdict notice instead of an
 * `await_report_verdict` answer. F6c replaced the notice with the wake (`report_wakes`), and
 * nothing has written the column since. Nothing references it (no index, key, view or
 * CHECK), so SQLite drops it in place, as `0049` and `0051` dropped theirs; every other row
 * and column is untouched. `told_at` stays.
 */
const dropReportNoticeSentAt = statements(
  `ALTER TABLE report_submissions DROP COLUMN notice_sent_at`,
);

/**
 * `0057`: **`report_with_operator` becomes `other`** (Follow-ups K, F6c's "remove next" 3).
 *
 * F6b-2 had a worker whose report could not be reviewed end Inconclusive with the reason
 * `report_with_operator`, told to say in its own reason that the report waits for the
 * operator. F6c retired the end — that worker is parked — and with it the reason, which no
 * tool has accepted since. No reason replaced it: the stored end now reads as `other`, "none
 * of the above; the free text must say what", and its free text (`attempts.end_reason`, an
 * observation's own text) still says what. The rows: `attempts.end_inconclusive_reason` and
 * `observations.inconclusive_reason`, the two columns the contract's `InconclusiveReason`
 * decodes. `events` payloads keep the old word — events are immutable (`0001`'s trigger) —
 * and their readers take any value, naming no reason for one they do not know.
 */
const retireReportWithOperator = statements(
  `UPDATE attempts SET end_inconclusive_reason = 'other'
     WHERE end_inconclusive_reason = 'report_with_operator'`,
  `UPDATE observations SET inconclusive_reason = 'other'
     WHERE inconclusive_reason = 'report_with_operator'`,
);

/**
 * `0058`: **what a check or a planner stage ran with** (Follow-ups L, fuh R1-L3).
 *
 * The agent sessions list marks a session "full access" from `@bit/prompts`'
 * `ROLE_PERMISSIONS`. Read from today's map, a Pi triage, report check, butler or challenger
 * from before Follow-ups H — which ran with a shell — showed as confined. Each run and stage
 * now records its role's entry on its driver at its start (`full`, `preapproved` or
 * `reads`), and the list reads that. A row from before this migration keeps null: what it
 * ran with is read from the map as it stood when it started (`ranWithFullAccess`), since a
 * stage row does not say its driver and a run's driver alone does not say whether its server
 * already ran Follow-ups H.
 */
const sessionPermissions = statements(
  `ALTER TABLE triage_runs ADD COLUMN permissions TEXT
     CHECK (permissions IS NULL OR permissions IN ('full', 'preapproved', 'reads'))`,
  `ALTER TABLE report_runs ADD COLUMN permissions TEXT
     CHECK (permissions IS NULL OR permissions IN ('full', 'preapproved', 'reads'))`,
  `ALTER TABLE round_stages ADD COLUMN permissions TEXT
     CHECK (permissions IS NULL OR permissions IN ('full', 'preapproved', 'reads'))`,
);

/**
 * `0059`: **identity requests** (Follow-ups M; operator, 2026-12-15).
 *
 * A session is tied to its account by an identity request: one request to the app's
 * endpoint that names the signed-in account, sent with that session and cited. The worker
 * marks it on the citation.
 *
 * - `observation_requests.identifies` — the actor (by its id in the observation's cases) a
 *   cited request is the identity request for; null on every other citation and every one
 *   stored before.
 * - `report_submissions.identities` — what a report's cited requests identify, resolved
 *   when it was submitted from its observations' marks: JSON `[{ caidoId, actorId,
 *   account }]`. Null on a report submitted before.
 */
const identityRequests = statements(
  `ALTER TABLE observation_requests ADD COLUMN identifies TEXT
     CHECK (identifies IS NULL OR length(identifies) > 0)`,
  `ALTER TABLE report_submissions ADD COLUMN identities TEXT`,
);

/**
 * `0060`: **what a question is about** (encv; operator, 2026-12-15).
 *
 * The surface tree's `member` level is built: a cookie, a header, a query, body, path or
 * fragment parameter is a `surface_nodes` row of level `member` under its host or its
 * operation. `surface_nodes.level` has no CHECK list, so it needs no change here.
 *
 * - `observation_dimensions.node_id` — the node an untested dimension is about, when its
 *   worker named one: a member, or any node. Null on every dimension that names none and
 *   every one stored before. A merge moves it with the node, and a node it is about is not
 *   pruned.
 */
const dimensionNodes = statements(
  `ALTER TABLE observation_dimensions ADD COLUMN node_id TEXT REFERENCES surface_nodes(id)`,
  `CREATE INDEX observation_dimensions_by_node ON observation_dimensions (node_id)
     WHERE node_id IS NOT NULL`,
);

/**
 * Where an observation's claim sits on the surface tree (round ptree): one row per
 * observation, the node the worker named in `record_observation`'s `node` — the highest
 * node the claim holds for, which may be a namespace no asset hangs on — or moved it to
 * with `move_observation`. Its own table, not a row of `observation_nodes`: those are the
 * links, one per asset the observation called, and stay what was actually called; this is
 * the worker's statement of where the claim belongs, and a move replaces it without
 * touching a link. `asset_id` is a link of the observation whose path the node is on, which
 * is what lets a split take the placement with the asset it moves. An observation recorded
 * before this migration, or written without assets, has no row: nothing is inferred for it.
 */
const observationPlacements = statements(
  `CREATE TABLE observation_placements (
     observation_id TEXT PRIMARY KEY REFERENCES observations(id),
     node_id TEXT NOT NULL REFERENCES surface_nodes(id),
     asset_id TEXT NOT NULL REFERENCES assets(id),
     placed_at INTEGER NOT NULL
   )`,
  `CREATE INDEX observation_placements_by_node ON observation_placements (node_id)`,
  `CREATE INDEX observation_placements_by_asset ON observation_placements (asset_id)`,
);

/**
 * `0062`: **a goal's definition, and what its planner close rests on** (round goaldef; UAT
 * items 5 and 7).
 *
 * - `goals.ends_on_finding` — the creation form's "Ends on a finding". Defaults to `1`, so
 *   every goal created before reads as ticked; `0` is a knowledge goal.
 * - `goals.positive_criterion`, `goals.negative_criterion` — when to end the goal as a
 *   confident positive and as a confident negative, in the operator's words. Null: none.
 * - `goals.end_basis` — JSON `GoalEndBasis`: the findings a planner's Met names, "no
 *   finding" with its reason, or the negative observations a ruled-out close cites. Null
 *   for an open goal, an operator's ending and every ending recorded before.
 *
 * `planner_rounds.disposition` has no CHECK list, so the new `ruled_out` needs no change.
 */
const goalDefinition = statements(
  `ALTER TABLE goals ADD COLUMN ends_on_finding INTEGER NOT NULL DEFAULT 1
     CHECK (ends_on_finding IN (0, 1))`,
  `ALTER TABLE goals ADD COLUMN positive_criterion TEXT`,
  `ALTER TABLE goals ADD COLUMN negative_criterion TEXT`,
  `ALTER TABLE goals ADD COLUMN end_basis TEXT`,
);

/**
 * `0063`: **the order a goal's waiting intents start in** (round intentorder).
 *
 * - `intent_orders` — at most one row per goal: the list its planner saved last
 *   (`set_intent_order`), first to start first, the reason for the list, and the round and
 *   time it was saved. `intent_ids` is a JSON list of intent ids. An id that no longer waits
 *   is ignored when the list is read, so nothing prunes it. No row: oldest first.
 * - `intents.turn_at` — the turn under the target's shared cap this intent stands for, when
 *   that is no longer its own age. The target's slots go round its goals oldest waiting
 *   intent first; when a goal starts a listed intent on the turn another one of its intents
 *   earned, the two swap turns. So a list moves a goal's own intents about and never moves the
 *   goal ahead of another, or behind it. Null: its age, which is what every intent already
 *   here has.
 */
const intentOrder = statements(
  `CREATE TABLE intent_orders (
     goal_id TEXT PRIMARY KEY REFERENCES goals(id),
     intent_ids TEXT NOT NULL,
     reason TEXT NOT NULL,
     round_id TEXT NOT NULL REFERENCES planner_rounds(id),
     saved_at INTEGER NOT NULL
   )`,
  `ALTER TABLE intents ADD COLUMN turn_at INTEGER`,
);

/**
 * `0064`: **execution contexts** (round contexts1; the design of 2026-12-25): what was
 * reached through an in-scope asset.
 *
 * - `execution_contexts` — one service or file server, seen from one vantage: a host node or
 *   another context. Its identity is the vantage and the address, where one is known, hence
 *   the two partial unique indexes; without an address nothing here tells two apart.
 * - `context_relationships` — one way in: a surface node, or a context, that reaches one.
 * - `relationship_evidence` — one observation's part in a relationship, by its place in that
 *   observation. `address` is the one this observation gave, in the stored form. `asset_id`
 *   is the asset link its way in came from, which is what lets a split or a gRPC declaration
 *   take the evidence with the asset it moves; null when the way in is a context.
 *
 * The word lists (`kind`, `shows`) are the contract's (`executionContext.ts`) and have no
 * CHECK, so a later kind needs no rebuilt table. `context_permissions` is step 4's.
 */
const executionContexts = statements(
  `CREATE TABLE execution_contexts (
     id TEXT PRIMARY KEY,
     target_id TEXT NOT NULL,
     kind TEXT NOT NULL,
     vantage_node_id TEXT REFERENCES surface_nodes(id),
     vantage_context_id TEXT REFERENCES execution_contexts(id),
     name TEXT NOT NULL CHECK (length(name) > 0),
     address TEXT CHECK (address IS NULL OR length(address) > 0),
     created_by_observation_id TEXT NOT NULL REFERENCES observations(id),
     created_at INTEGER NOT NULL,
     CHECK ((vantage_node_id IS NULL) <> (vantage_context_id IS NULL)),
     CHECK (kind <> 'file_server' OR address IS NULL)
   )`,
  `CREATE INDEX execution_contexts_by_target ON execution_contexts (target_id)`,
  `CREATE INDEX execution_contexts_by_vantage_node
     ON execution_contexts (vantage_node_id)`,
  `CREATE INDEX execution_contexts_by_vantage_context
     ON execution_contexts (vantage_context_id)`,
  `CREATE UNIQUE INDEX execution_contexts_node_address
     ON execution_contexts (vantage_node_id, address)
     WHERE vantage_node_id IS NOT NULL AND address IS NOT NULL`,
  `CREATE UNIQUE INDEX execution_contexts_context_address
     ON execution_contexts (vantage_context_id, address)
     WHERE vantage_context_id IS NOT NULL AND address IS NOT NULL`,
  `CREATE TABLE context_relationships (
     id TEXT PRIMARY KEY,
     target_id TEXT NOT NULL,
     kind TEXT NOT NULL,
     from_node_id TEXT REFERENCES surface_nodes(id),
     from_context_id TEXT REFERENCES execution_contexts(id),
     to_context_id TEXT NOT NULL REFERENCES execution_contexts(id),
     created_at INTEGER NOT NULL,
     CHECK ((from_node_id IS NULL) <> (from_context_id IS NULL))
   )`,
  `CREATE UNIQUE INDEX context_relationships_from_node
     ON context_relationships (from_node_id, to_context_id, kind)
     WHERE from_node_id IS NOT NULL`,
  `CREATE UNIQUE INDEX context_relationships_from_context
     ON context_relationships (from_context_id, to_context_id, kind)
     WHERE from_context_id IS NOT NULL`,
  `CREATE INDEX context_relationships_to ON context_relationships (to_context_id)`,
  `CREATE TABLE relationship_evidence (
     relationship_id TEXT NOT NULL REFERENCES context_relationships(id),
     observation_id TEXT NOT NULL REFERENCES observations(id),
     position INTEGER NOT NULL,
     shows TEXT NOT NULL,
     resource TEXT CHECK (resource IS NULL OR length(resource) > 0),
     address TEXT CHECK (address IS NULL OR length(address) > 0),
     asset_id TEXT REFERENCES assets(id),
     withdrawn_at INTEGER,
     withdrawn_reason TEXT,
     PRIMARY KEY (observation_id, position),
     CHECK ((withdrawn_at IS NULL) = (withdrawn_reason IS NULL))
   )`,
  `CREATE INDEX relationship_evidence_by_relationship
     ON relationship_evidence (relationship_id)`,
  `CREATE INDEX relationship_evidence_by_asset
     ON relationship_evidence (asset_id)`,
);

/**
 * `0065`: **what agents may do with a service or files reached through an in-scope host**
 * (round contexts4; step 4 of the same design).
 *
 * - `context_permissions` — one row per option as it was set, never updated: the newest row
 *   by `id` holds. `context_id` null is the target's own. `decision` null lets a service
 *   follow the target again, so the target itself never has one. `goal_id`,
 *   `goal_session_id` and `operator_words` are there when the goal agent set it on the
 *   operator's word. No row at all: `report_only`, where every target starts.
 * - `goal_sessions.permissions_told` — the newest row the session's agent was told of, as
 *   `facts_revision` is for facts. Null: a session from before this, which is told what is
 *   set with its next message.
 */
const contextPermissions = statements(
  `CREATE TABLE context_permissions (
     id INTEGER PRIMARY KEY,
     target_id TEXT NOT NULL,
     context_id TEXT REFERENCES execution_contexts(id),
     decision TEXT,
     set_by TEXT NOT NULL,
     goal_id TEXT REFERENCES goals(id),
     goal_session_id TEXT REFERENCES goal_sessions(id),
     operator_words TEXT,
     set_at INTEGER NOT NULL,
     CHECK (decision IS NOT NULL OR context_id IS NOT NULL),
     CHECK ((set_by = 'operator') = (goal_session_id IS NULL)),
     CHECK ((goal_session_id IS NULL) = (goal_id IS NULL)),
     CHECK ((goal_session_id IS NULL) = (operator_words IS NULL))
   )`,
  `CREATE INDEX context_permissions_by_target ON context_permissions (target_id, id)`,
  `CREATE TRIGGER context_permissions_are_immutable
     BEFORE UPDATE ON context_permissions
     BEGIN SELECT RAISE(ABORT, 'context_permissions is append-only'); END`,
  `CREATE TRIGGER context_permissions_are_append_only
     BEFORE DELETE ON context_permissions
     BEGIN SELECT RAISE(ABORT, 'context_permissions is append-only'); END`,
  `ALTER TABLE goal_sessions ADD COLUMN permissions_told INTEGER`,
);

/**
 * `0066`: **`read_only` goes** (round access1; design `2026-12-27-yolo-and-full-access`,
 * section 1). A target or a service it still holds for gets a new row with `report_only`, the
 * smaller of what is left, by whoever set it and as of then: the operator decided nothing new
 * now. The older rows stay the history they are. A new row is a new revision, so every goal
 * session is told of it with its next message, as of any other option.
 */
const readOnlyOptionGoes = statements(
  `INSERT INTO context_permissions (target_id, context_id, decision, set_by, goal_id,
       goal_session_id, operator_words, set_at)
     SELECT target_id, context_id, 'report_only', set_by, goal_id,
            goal_session_id, operator_words, set_at
       FROM context_permissions AS held
      WHERE decision = 'read_only'
        AND id = (SELECT MAX(id) FROM context_permissions
                   WHERE target_id = held.target_id AND context_id IS held.context_id)
      ORDER BY id`,
);

/**
 * `0067`: **the fallback main agent** (round fallback1).
 *
 * A round whose goal names one has three stages after the main agent: an `evaluator`, the
 * `fallback` and a second `evaluator`. `round_stages.kind` has a CHECK, which SQLite cannot
 * alter, so the table is rebuilt as `0041` rebuilt it: every column, every row, and three
 * columns more. Nothing references the table and it has no index or trigger.
 *
 * - `safety_stops` — the stage's answers a safety filter stopped, `[{at, words}]`, written
 *   as bit sees each, in every round.
 * - `recorded_end` — the end this agent recorded, as JSON with a close's basis, in a round
 *   that holds it until the agent was looked at. It stays; `planner_rounds.disposition`
 *   takes it over, or not.
 * - `checked` — what was found of this agent's run, `{answer, by, words, quote}`, once.
 *
 * On the round: `not_checked` — an evaluator failed twice, so that end stands unchecked —
 * and `stopped`, `{stage, kind, by, words, quote}`, of a round nobody planned because the
 * agents were refused.
 *
 * A round from before reads as one with no fallback and no stop.
 */
const fallbackMainAgent = statements(
  `CREATE TABLE round_stages_with_fallback (
     round_id TEXT NOT NULL REFERENCES planner_rounds(id),
     stage INTEGER NOT NULL CHECK (stage >= 0),
     kind TEXT NOT NULL CHECK (kind IN
       ('butler', 'challenger', 'main', 'evaluator', 'fallback')),
     definition_id TEXT NOT NULL CHECK (length(definition_id) > 0),
     brief TEXT NOT NULL,
     pill_harness TEXT,
     pill_model TEXT,
     pill_thinking TEXT,
     status TEXT NOT NULL DEFAULT 'waiting'
       CHECK (status IN ('waiting', 'running', 'done', 'skipped', 'interrupted', 'not_run')),
     failure TEXT,
     harness_session_id TEXT,
     harness_instance_id TEXT,
     provider_id TEXT,
     model_id TEXT,
     thinking TEXT,
     message TEXT,
     given_drafts INTEGER NOT NULL DEFAULT 0,
     given_suggestions INTEGER NOT NULL DEFAULT 0,
     started_at INTEGER,
     ended_at INTEGER,
     permissions TEXT
       CHECK (permissions IS NULL OR permissions IN ('full', 'preapproved', 'reads')),
     safety_stops TEXT NOT NULL DEFAULT '[]',
     recorded_end TEXT,
     checked TEXT,
     PRIMARY KEY (round_id, stage)
   )`,
  `INSERT INTO round_stages_with_fallback (round_id, stage, kind, definition_id, brief,
       pill_harness, pill_model, pill_thinking, status, failure, harness_session_id,
       harness_instance_id, provider_id, model_id, thinking, message, given_drafts,
       given_suggestions, started_at, ended_at, permissions)
   SELECT round_id, stage, kind, definition_id, brief, pill_harness, pill_model,
          pill_thinking, status, failure, harness_session_id, harness_instance_id,
          provider_id, model_id, thinking, message, given_drafts, given_suggestions,
          started_at, ended_at, permissions
     FROM round_stages`,
  `DROP TABLE round_stages`,
  `ALTER TABLE round_stages_with_fallback RENAME TO round_stages`,
  `ALTER TABLE planner_rounds ADD COLUMN not_checked INTEGER NOT NULL DEFAULT 0
     CHECK (not_checked IN (0, 1))`,
  `ALTER TABLE planner_rounds ADD COLUMN stopped TEXT`,
);

/**
 * `0068`: **the main agent evaluator's role** (round fallback1). `agent_records.role` is held
 * to a closed list by a CHECK, so the table is rebuilt with the role added, as `0053` did
 * for the report reviewer: every row and column as it was. Nothing references the table.
 */
const mainEvaluatorRole = statements(
  `CREATE TABLE agent_records_with_evaluator (
     target_id TEXT NOT NULL,
     name TEXT NOT NULL CHECK (length(name) > 0),
     role TEXT NOT NULL CHECK (role IN
       ('importer', 'goal', 'main', 'challenger', 'worker', 'triager', 'butler',
        'report_reviewer', 'main_evaluator')),
     description TEXT NOT NULL,
     body TEXT NOT NULL,
     file TEXT NOT NULL,
     file_text TEXT,
     text_hash TEXT NOT NULL DEFAULT '',
     loaded_at INTEGER NOT NULL,
     first_seen_at INTEGER NOT NULL,
     mark TEXT CHECK (mark IS NULL OR mark IN ('new', 'changed')),
     state TEXT NOT NULL DEFAULT 'loaded'
       CHECK (state IN ('loaded', 'file_missing', 'claimed_twice', 'file_not_offered')),
     claimed_by TEXT NOT NULL DEFAULT '[]',
     seeded_revision TEXT,
     PRIMARY KEY (target_id, name)
   )`,
  `INSERT INTO agent_records_with_evaluator (
     target_id, name, role, description, body, file, file_text, text_hash, loaded_at,
     first_seen_at, mark, state, claimed_by, seeded_revision
   )
   SELECT target_id, name, role, description, body, file, file_text, text_hash, loaded_at,
          first_seen_at, mark, state, claimed_by, seeded_revision
     FROM agent_records`,
  `DROP TABLE agent_records`,
  `ALTER TABLE agent_records_with_evaluator RENAME TO agent_records`,
);

/**
 * `0069`: **facts and constraints saved from a goal chat** (round savepause1). One the goal
 * agent saved on the operator's word is the operator's (`created_by` as if they had written
 * it), with the goal session it was said in, `goal_id`, and their own words. Null on every
 * row from before, and on what the operator writes on the page.
 */
const savedFromChat = statements(
  `ALTER TABLE facts ADD COLUMN goal_session_id TEXT REFERENCES goal_sessions(id)`,
  `ALTER TABLE facts ADD COLUMN operator_words TEXT
     CHECK ((operator_words IS NULL) = (goal_session_id IS NULL))`,
  `ALTER TABLE constraints ADD COLUMN goal_session_id TEXT REFERENCES goal_sessions(id)`,
  `ALTER TABLE constraints ADD COLUMN operator_words TEXT
     CHECK ((operator_words IS NULL) = (goal_session_id IS NULL))`,
);

/**
 * `0070`: **who paused a goal, and why** (round savepause1).
 *
 * - `goal_pauses` has one row for each pause, closed by the Resume that ends it: the next
 *   round is told of it, and the pages show an agent's. An agent's pause names its round, the
 *   agent, its reason and the constraint that asked for it, with the rule as it stood.
 *   A goal paused now was paused by the operator, who alone could.
 * - `planner_rounds.pause_agent`, `pause_constraint_id` — what a round's recorded pause
 *   carries besides its rationale, until the round is over and it takes effect. The end
 *   itself is `disposition = 'goal_paused'`; the column has no CHECK list.
 */
const goalPauses = statements(
  `CREATE TABLE goal_pauses (
     goal_id TEXT NOT NULL REFERENCES goals(id),
     number INTEGER NOT NULL CHECK (number >= 1),
     paused_at INTEGER NOT NULL,
     paused_by TEXT NOT NULL CHECK (paused_by IN ('operator', 'planner')),
     round_id TEXT REFERENCES planner_rounds(id),
     agent TEXT CHECK (agent IS NULL OR agent IN ('butler', 'main', 'fallback')),
     reason TEXT,
     constraint_id TEXT,
     constraint_rule TEXT,
     resumed_at INTEGER,
     PRIMARY KEY (goal_id, number),
     CHECK ((paused_by = 'planner') = (round_id IS NOT NULL)),
     CHECK ((paused_by = 'planner') = (agent IS NOT NULL)),
     CHECK ((paused_by = 'planner') = (reason IS NOT NULL)),
     CHECK ((constraint_id IS NULL) = (constraint_rule IS NULL))
   )`,
  `CREATE UNIQUE INDEX goal_pauses_open ON goal_pauses (goal_id)
     WHERE resumed_at IS NULL`,
  `INSERT INTO goal_pauses (goal_id, number, paused_at, paused_by)
     SELECT id, 1, status_changed_at, 'operator' FROM goals
      WHERE status = 'paused' AND started_at IS NOT NULL
        AND status_changed_at IS NOT NULL`,
  `ALTER TABLE planner_rounds ADD COLUMN pause_agent TEXT
     CHECK (pause_agent IS NULL OR pause_agent IN ('butler', 'main', 'fallback'))`,
  `ALTER TABLE planner_rounds ADD COLUMN pause_constraint_id TEXT`,
);

/**
 * `0071`: **YOLO mode** (round yolo1).
 *
 * - `goal_yolo` has one row for each time the operator turned it on, closed when they turn it
 *   off: `turned_on_by` says whether with the switch or by answering the goal agent's
 *   question in a chat. A goal is in YOLO while its newest row is open.
 * - `yolo_requests` keeps the goal agent's `request_yolo_mode`, one row a question.
 * - `waiting_decisions` keeps what an agent, or bit, decided for the operator: the item, the
 *   decision, the reason, and since when it is no longer its — the fallback main agent
 *   decided it anew (`replaced_at`), or the operator did (`overruled_at`, with the kind of
 *   event that did).
 * - `planner_question_answers.agent`, `round_id` — who answered a planner question, when it
 *   was an agent. Null for the operator's own.
 * - `observation_triage.unchecked_at`, `report_submissions.unchecked_at` — since when bit has
 *   given up checking one. Its status stays `pending`, or `review_failed`: the operator can
 *   still check it.
 * - `triage_runs`, `report_runs`: the trigger `yolo`, bit's one more try. `goal_pauses`: a
 *   pause of bit's own, which names its round and its reason and no agent. Each CHECK is a
 *   list, so each table is rebuilt; nothing refers to them.
 */
const yoloMode = statements(
  `CREATE TABLE goal_yolo (
     goal_id TEXT NOT NULL REFERENCES goals(id),
     number INTEGER NOT NULL CHECK (number >= 1),
     turned_on_at INTEGER NOT NULL,
     turned_on_by TEXT NOT NULL CHECK (turned_on_by IN ('switch', 'chat')),
     goal_session_id TEXT REFERENCES goal_sessions(id),
     turned_off_at INTEGER,
     PRIMARY KEY (goal_id, number),
     CHECK ((turned_on_by = 'chat') = (goal_session_id IS NOT NULL))
   )`,
  `CREATE UNIQUE INDEX goal_yolo_open ON goal_yolo (goal_id)
     WHERE turned_off_at IS NULL`,
  `CREATE TABLE yolo_requests (
     id TEXT PRIMARY KEY,
     goal_id TEXT NOT NULL REFERENCES goals(id),
     target_id TEXT NOT NULL,
     goal_session_id TEXT NOT NULL REFERENCES goal_sessions(id),
     caller_scope TEXT NOT NULL,
     operation_id TEXT NOT NULL,
     summary TEXT NOT NULL CHECK (length(summary) > 0),
     state TEXT NOT NULL DEFAULT 'pending'
       CHECK (state IN ('pending', 'turned_on', 'refused', 'not_yet', 'withdrawn')),
     outcome TEXT,
     requested_at INTEGER NOT NULL,
     settled_at INTEGER,
     told_at INTEGER,
     UNIQUE (caller_scope, operation_id),
     CHECK ((state = 'pending') = (settled_at IS NULL))
   )`,
  `CREATE UNIQUE INDEX yolo_requests_open ON yolo_requests (goal_session_id)
     WHERE state = 'pending'`,
  `CREATE TABLE waiting_decisions (
     id TEXT PRIMARY KEY,
     goal_id TEXT NOT NULL REFERENCES goals(id),
     target_id TEXT NOT NULL,
     round_id TEXT REFERENCES planner_rounds(id),
     agent TEXT NOT NULL CHECK (agent IN ('main', 'fallback', 'butler', 'bit')),
     kind TEXT NOT NULL CHECK (kind IN ('approval', 'side_quest', 'planner_question',
       'paused_for_you', 'outcome_unknown', 'constraint', 'triage_pending',
       'report_waiting')),
     subject_id TEXT NOT NULL,
     intent_id TEXT REFERENCES intents(id),
     decision TEXT NOT NULL CHECK (decision IN ('run', 'decline', 'answer', 'resume',
       'withdraw', 'approve', 'reject', 'unchecked')),
     reason TEXT NOT NULL CHECK (length(reason) > 0),
     answer TEXT CHECK ((decision = 'answer') = (answer IS NOT NULL)),
     caller_scope TEXT,
     operation_id TEXT,
     decided_at INTEGER NOT NULL,
     replaced_at INTEGER,
     overruled_at INTEGER,
     overruled_by TEXT CHECK ((overruled_by IS NULL) = (overruled_at IS NULL)),
     UNIQUE (caller_scope, operation_id),
     CHECK ((agent = 'bit') = (round_id IS NULL))
   )`,
  `CREATE INDEX waiting_decisions_by_goal ON waiting_decisions (goal_id, decided_at)`,
  `CREATE INDEX waiting_decisions_by_subject ON waiting_decisions (subject_id)`,
  `ALTER TABLE planner_question_answers ADD COLUMN agent TEXT
     CHECK (agent IS NULL OR agent IN ('main', 'fallback'))`,
  `ALTER TABLE planner_question_answers ADD COLUMN round_id TEXT
     REFERENCES planner_rounds(id) CHECK ((round_id IS NULL) = (agent IS NULL))`,
  `ALTER TABLE observation_triage ADD COLUMN unchecked_at INTEGER`,
  `ALTER TABLE report_submissions ADD COLUMN unchecked_at INTEGER`,
  `CREATE TABLE triage_runs_with_yolo (
     id TEXT PRIMARY KEY,
     triage_id TEXT NOT NULL REFERENCES observation_triage(id),
     target_id TEXT NOT NULL,
     number INTEGER NOT NULL CHECK (number > 0),
     trigger TEXT NOT NULL CHECK (trigger IN ('call', 'restart', 'operator', 'yolo')),
     definition_id TEXT,
     harness_session_id TEXT,
     harness_instance_id TEXT,
     driver TEXT,
     permissions TEXT CHECK (permissions IS NULL
       OR permissions IN ('full', 'preapproved', 'reads')),
     provider_id TEXT,
     model_id TEXT,
     model TEXT,
     thinking TEXT,
     started_at INTEGER NOT NULL,
     ended_at INTEGER,
     verdict TEXT CHECK (verdict IS NULL
       OR verdict IN ('valid', 'dismissed', 'couldnt_check')),
     cause TEXT CHECK (cause IS NULL OR cause IN ('proxy_unreachable',
       'request_not_found', 'timed_out', 'triager_failed')),
     reason TEXT,
     UNIQUE (triage_id, number)
   )`,
  `INSERT INTO triage_runs_with_yolo (
     id, triage_id, target_id, number, trigger, definition_id, harness_session_id,
     harness_instance_id, driver, permissions, provider_id, model_id, model, thinking,
     started_at, ended_at, verdict, cause, reason
   )
   SELECT id, triage_id, target_id, number, trigger, definition_id, harness_session_id,
          harness_instance_id, driver, permissions, provider_id, model_id, model, thinking,
          started_at, ended_at, verdict, cause, reason
     FROM triage_runs`,
  `DROP TABLE triage_runs`,
  `ALTER TABLE triage_runs_with_yolo RENAME TO triage_runs`,
  `CREATE INDEX triage_runs_by_target ON triage_runs (target_id, started_at)`,
  `CREATE TABLE report_runs_with_yolo (
     id TEXT PRIMARY KEY,
     report_id TEXT NOT NULL REFERENCES report_submissions(id),
     target_id TEXT NOT NULL,
     stage TEXT NOT NULL CHECK (stage IN ('triage', 'review')),
     number INTEGER NOT NULL CHECK (number > 0),
     trigger TEXT NOT NULL
       CHECK (trigger IN ('submit', 'retry', 'restart', 'operator', 'yolo')),
     definition_id TEXT,
     harness_session_id TEXT,
     harness_instance_id TEXT,
     driver TEXT,
     permissions TEXT CHECK (permissions IS NULL
       OR permissions IN ('full', 'preapproved', 'reads')),
     provider_id TEXT,
     model_id TEXT,
     model TEXT,
     thinking TEXT,
     started_at INTEGER NOT NULL,
     ended_at INTEGER,
     verdict TEXT CHECK (verdict IS NULL OR verdict IN ('valid', 'dismissed',
       'couldnt_check', 'accepted', 'returned')),
     cause TEXT,
     reason TEXT,
     UNIQUE (report_id, stage, number)
   )`,
  `INSERT INTO report_runs_with_yolo (
     id, report_id, target_id, stage, number, trigger, definition_id, harness_session_id,
     harness_instance_id, driver, permissions, provider_id, model_id, model, thinking,
     started_at, ended_at, verdict, cause, reason
   )
   SELECT id, report_id, target_id, stage, number, trigger, definition_id,
          harness_session_id, harness_instance_id, driver, permissions, provider_id,
          model_id, model, thinking, started_at, ended_at, verdict, cause, reason
     FROM report_runs`,
  `DROP TABLE report_runs`,
  `ALTER TABLE report_runs_with_yolo RENAME TO report_runs`,
  `CREATE TABLE goal_pauses_with_bit (
     goal_id TEXT NOT NULL REFERENCES goals(id),
     number INTEGER NOT NULL CHECK (number >= 1),
     paused_at INTEGER NOT NULL,
     paused_by TEXT NOT NULL CHECK (paused_by IN ('operator', 'planner', 'bit')),
     round_id TEXT REFERENCES planner_rounds(id),
     agent TEXT CHECK (agent IS NULL OR agent IN ('butler', 'main', 'fallback')),
     reason TEXT,
     constraint_id TEXT,
     constraint_rule TEXT,
     resumed_at INTEGER,
     PRIMARY KEY (goal_id, number),
     CHECK ((paused_by = 'operator') = (round_id IS NULL)),
     CHECK ((paused_by = 'planner') = (agent IS NOT NULL)),
     CHECK ((paused_by = 'operator') = (reason IS NULL)),
     CHECK ((constraint_id IS NULL) = (constraint_rule IS NULL))
   )`,
  `INSERT INTO goal_pauses_with_bit (goal_id, number, paused_at, paused_by, round_id,
     agent, reason, constraint_id, constraint_rule, resumed_at)
   SELECT goal_id, number, paused_at, paused_by, round_id, agent, reason, constraint_id,
          constraint_rule, resumed_at
     FROM goal_pauses`,
  `DROP TABLE goal_pauses`,
  `ALTER TABLE goal_pauses_with_bit RENAME TO goal_pauses`,
  `CREATE UNIQUE INDEX goal_pauses_open ON goal_pauses (goal_id)
     WHERE resumed_at IS NULL`,
);

/**
 * `0072`: **what was found of a worker's run** (round workerfb1).
 *
 * - `attempts.safety_stops` — its answers a safety filter stopped, `[{at, words}]`, written
 *   as bit sees each. `attempts.checked` — whether its model refused, `{answer, by, words,
 *   quote}`, once, after it ended without a positive. An attempt from before has neither,
 *   and what it recorded counts as it did.
 * - `attempt_checks` — one row per run of the worker evaluator on an attempt: its session,
 *   where it ran, and why it gave no answer when it gave none.
 * - `agent_records.role` gains `worker_evaluator`: rebuilt as `0068` rebuilt it.
 */
const fallbackWorker = statements(
  `ALTER TABLE attempts ADD COLUMN safety_stops TEXT NOT NULL DEFAULT '[]'`,
  `ALTER TABLE attempts ADD COLUMN checked TEXT`,
  `CREATE TABLE attempt_checks (
     id TEXT PRIMARY KEY,
     target_id TEXT NOT NULL,
     attempt_id TEXT NOT NULL REFERENCES attempts(id),
     number INTEGER NOT NULL CHECK (number >= 1),
     definition_id TEXT NOT NULL CHECK (length(definition_id) > 0),
     harness_session_id TEXT NOT NULL,
     harness_instance_id TEXT NOT NULL,
     provider_id TEXT NOT NULL,
     model_id TEXT NOT NULL,
     thinking TEXT,
     started_at INTEGER NOT NULL,
     ended_at INTEGER,
     failure TEXT,
     UNIQUE (attempt_id, number)
   )`,
  `CREATE TABLE agent_records_with_worker_evaluator (
     target_id TEXT NOT NULL,
     name TEXT NOT NULL CHECK (length(name) > 0),
     role TEXT NOT NULL CHECK (role IN
       ('importer', 'goal', 'main', 'challenger', 'worker', 'triager', 'butler',
        'report_reviewer', 'main_evaluator', 'worker_evaluator')),
     description TEXT NOT NULL,
     body TEXT NOT NULL,
     file TEXT NOT NULL,
     file_text TEXT,
     text_hash TEXT NOT NULL DEFAULT '',
     loaded_at INTEGER NOT NULL,
     first_seen_at INTEGER NOT NULL,
     mark TEXT CHECK (mark IS NULL OR mark IN ('new', 'changed')),
     state TEXT NOT NULL DEFAULT 'loaded'
       CHECK (state IN ('loaded', 'file_missing', 'claimed_twice', 'file_not_offered')),
     claimed_by TEXT NOT NULL DEFAULT '[]',
     seeded_revision TEXT,
     PRIMARY KEY (target_id, name)
   )`,
  `INSERT INTO agent_records_with_worker_evaluator (
     target_id, name, role, description, body, file, file_text, text_hash, loaded_at,
     first_seen_at, mark, state, claimed_by, seeded_revision
   )
   SELECT target_id, name, role, description, body, file, file_text, text_hash, loaded_at,
          first_seen_at, mark, state, claimed_by, seeded_revision
     FROM agent_records`,
  `DROP TABLE agent_records`,
  `ALTER TABLE agent_records_with_worker_evaluator RENAME TO agent_records`,
);

/**
 * The ordered chain. **Append only; never edit an applied entry.**
 *
 * The key's numeric prefix is the id the journal records, and the rest is its name, so
 * renaming a key changes what the journal reports for an already-applied migration.
 *
 * **The ids must increase, and leaving a gap is worse than it looks.** `Migrator.run` reads
 * the highest id *this database's* journal holds (`effect/src/sql/Migrator.ts`,
 * `latestMigrationId`, resolved once per run) and skips every resolved id at or below it,
 * while the loader sorts by id (`fromRecord`, `Arr.sort(migrationOrder)`). So an id dropped
 * into a gap later runs on a fresh database, in the right order, and never on a database
 * already past it: the two diverge and the journal reports both as current. That is not a
 * hypothesis — it is what happened to `0014` of the chain this baseline replaces, and the
 * cost was a `500` in production-shaped code. Append with a number above every key here.
 */
export const MIGRATIONS: Record<
  string,
  Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>
> = {
  "0001_baseline": baseline,
  "0002_import_session_agent": importSessionAgent,
  "0003_goal_session_model_options": goalSessionModelOptions,
  "0004_import_session_process_gone": importSessionProcessGone,
  "0005_goal_loop_goals": goalLoopGoals,
  "0006_prompt_edits": promptEdits,
  "0007_planner_chain": plannerChain,
  "0008_round_steers": roundSteers,
  "0009_planner_channels": plannerChannels,
  "0010_conversation_turns": conversationTurns,
  "0011_worker_chain": workerChain,
  "0012_attempt_definition": attemptDefinition,
  "0013_goal_agent_sessions": goalAgentSessions,
  "0014_critical_action_claims": criticalActionClaims,
  "0015_critical_action_told": criticalActionTold,
  "0016_agent_files": agentFiles,
  "0017_auto_loop": autoLoop,
  "0018_attempt_folders": attemptFolders,
  "0019_observation_assets": observationAssets,
  "0020_observation_asset_position": observationAssetPosition,
  "0021_round_briefed_at": roundBriefedAt,
  "0022_observation_result_line": observationResultLine,
  "0023_goal_started_at": goalStartedAt,
  "0024_goal_wind_down": goalWindDown,
  "0025_attempt_wind_down_end": attemptWindDownEnd,
  "0026_agent_records": agentRecords,
  "0027_agent_file_not_offered": agentFileNotOffered,
  "0028_attempt_end": attemptEnd,
  "0029_attempt_session_reopen": attemptSessionReopen,
  "0030_brief_records": briefRecords,
  "0031_inconclusive_reason": inconclusiveReason,
  "0032_skill_records": skillRecords,
  "0033_facts": facts,
  "0034_goal_session_facts": goalSessionFacts,
  "0035_citations_and_triage": citationsAndTriage,
  "0036_intent_kinds": intentKinds,
  "0037_session_compactions": sessionCompactions,
  "0038_surface_tree": surfaceTree,
  "0039_intent_nodes": intentNodes,
  "0040_grpc_under_prefix": grpcUnderPrefix,
  "0041_butler_stage": butlerStage,
  "0042_constraints": constraints,
  "0043_constraint_node_path": constraintNodePath,
  "0044_planner_note_outcomes": plannerNoteOutcomes,
  "0045_constraint_sent_by": constraintSentBy,
  "0046_ended_goal_proposals": endedGoalProposals,
  "0047_fact_nodes_goal_reads": factNodesAndGoalReads,
  "0048_fact_check_revision": factCheckRevision,
  "0049_drop_fact_check_revision": dropFactCheckRevision,
  "0050_draft_side_quest": draftSideQuest,
  "0051_drop_worker_observations": dropWorkerObservations,
  "0052_findings": findingsStore,
  "0053_report_reviewer_role": reportReviewerRole,
  "0054_report_pipeline": reportPipeline,
  "0055_report_wakes": reportWakes,
  "0056_drop_report_notice_sent_at": dropReportNoticeSentAt,
  "0057_retire_report_with_operator": retireReportWithOperator,
  "0058_session_permissions": sessionPermissions,
  "0059_identity_requests": identityRequests,
  "0060_dimension_nodes": dimensionNodes,
  "0061_observation_placements": observationPlacements,
  "0062_goal_definition": goalDefinition,
  "0063_intent_order": intentOrder,
  "0064_execution_contexts": executionContexts,
  "0065_context_permissions": contextPermissions,
  "0066_read_only_option_goes": readOnlyOptionGoes,
  "0067_fallback_main_agent": fallbackMainAgent,
  "0068_main_evaluator_role": mainEvaluatorRole,
  "0069_saved_from_chat": savedFromChat,
  "0070_goal_pauses": goalPauses,
  "0071_yolo_mode": yoloMode,
  "0072_fallback_worker": fallbackWorker,
};

/** The migrator's loader over {@link MIGRATIONS}. */
export const migrationLoader = SqliteMigrator.fromRecord(MIGRATIONS);

/**
 * Applies pending migrations, returning the `[id, name]` pairs this call applied.
 *
 * An empty array means the database was already current — which is the normal result of
 * every startup after the first, and what proves nothing re-ran.
 *
 * The defect-to-failure conversion is the point of this wrapper. `Migrator` dies on a
 * failed migration, so without it a bad migration would tear down the fiber with no
 * typed error for a caller to report or a test to assert on.
 */
export const migrate: Effect.Effect<
  ReadonlyArray<readonly [id: number, name: string]>,
  DatabaseError,
  SqlClient.SqlClient
> = runMigrations({ loader: migrationLoader });

/**
 * Runs an arbitrary migration chain with the typed-failure conversion.
 *
 * Exported for the tests, which need to drive deliberately broken and deliberately
 * partial chains through exactly the same code path the real one uses — a rollback
 * assertion against a different runner would prove nothing about this one.
 */
export function runMigrations<R = never>(
  options: SqliteMigrator.MigratorOptions<R>,
): Effect.Effect<
  ReadonlyArray<readonly [id: number, name: string]>,
  DatabaseError,
  SqlClient.SqlClient | R
> {
  return journalGuard(options.loader).pipe(
    Effect.andThen(SqliteMigrator.run(options)),
    Effect.catchCause((cause) =>
      Effect.fail(migrationFailure(cause as Cause.Cause<unknown>)),
    ),
  );
}

interface JournalEntry {
  readonly migration_id: number;
  readonly name: string;
}

/**
 * Refuses, before anything is applied, a database whose journal this build did not write.
 *
 * **Why the migrator alone is not enough.** `Migrator.run` reads only the *highest* id the
 * journal holds and skips every id at or below it; it never compares names. A database
 * from another line of bit — the goal-loop branch, whose `0004` is `goal_loop_goals` where
 * this chain's is `import_session_process_gone`, and whose journal runs to `0013` — would
 * be taken as current, skip every migration this build added under the same numbers, and
 * fail later on a column or CHECK it never got, half-read and possibly half-written.
 *
 * So every `(id, name)` pair in the journal has to be one the chain declares. A pair it
 * does not — a name it gives another id, an id it does not have, an id above its newest —
 * is refused in one sentence that names the database file and the foreign entry, and the
 * file is left exactly as it was. A fresh database (no journal yet) passes, and so does
 * one that is merely behind: its pairs are all known and the migrator applies the rest.
 *
 * Shared by the hunt and control chains, through {@link runMigrations}.
 */
// A function declaration, so it is hoisted: `migrate` above is built at module load.
function journalGuard<R>(loader: SqliteMigrator.Loader<R>) {
  return Effect.gen(function* () {
    const refusal = yield* foreignJournal(loader);
    if (refusal !== undefined) return yield* refusal;
  });
}

/**
 * The refusal {@link journalGuard} raises for the database on the surrounding client, or
 * `undefined` when its journal is this chain's (or it has none). Reads only: it can run on
 * a read-only connection, which is how the fleet checks every target's file before it
 * writes to the control database (`fleet.ts`, `refuseForeignFolder`).
 */
export function foreignJournal<R>(loader: SqliteMigrator.Loader<R>) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const journals = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'`;
    if (journals.length === 0) return undefined;
    const journal = yield* sql<JournalEntry>`
      SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`;
    const known = yield* loader;
    const foreign = journal.filter(
      (entry) =>
        !known.some(
          ([id, name]) => id === entry.migration_id && name === entry.name,
        ),
    );
    const first = foreign[0];
    if (first === undefined) return undefined;
    const files = yield* sql<{ readonly name: string; readonly file: string }>`
      PRAGMA database_list`;
    const path = files.find((row) => row.name === "main")?.file ?? "";
    // SQLite reports an in-memory database's file as the empty string.
    const file = path === "" ? "an in-memory database" : path;
    const label = (id: number, name: string) =>
      `${String(id).padStart(4, "0")}_${name}`;
    const newest = known.reduce<readonly [number, string] | undefined>(
      (latest, [id, name]) =>
        latest === undefined || id > latest[0] ? [id, name] : latest,
      undefined,
    );
    return new DatabaseError({
      operation: "migrate",
      reason: `${file} was written by another build of bit: its migration journal holds ${label(first.migration_id, first.name)}${foreign.length > 1 ? ` (and ${String(foreign.length - 1)} more)` : ""}, which this build's chain${newest === undefined ? "" : ` (through ${label(newest[0], newest[1])})`} does not have, so it is left untouched — start this server on a fresh data folder`,
      cause: foreign,
    });
  });
}

/** Renders whichever channel the migrator actually used as one typed failure. */
const migrationFailure = (cause: Cause.Cause<unknown>): DatabaseError => {
  for (const reason of cause.reasons) {
    const value = Cause.isFailReason(reason)
      ? reason.error
      : Cause.isDieReason(reason)
        ? reason.defect
        : undefined;
    if (value === undefined) continue;
    if (value instanceof DatabaseError) return value;
    const tagged = value as { _tag?: string; kind?: string; message?: string };
    if (tagged._tag === "MigrationError") {
      return new DatabaseError({
        operation: "migrate",
        reason: `${tagged.kind}: ${tagged.message}`,
        cause: value,
      });
    }
    if (tagged._tag === "SqlError") {
      return asDatabaseError("migrate")(value as never);
    }
  }
  return new DatabaseError({
    operation: "migrate",
    reason: Cause.pretty(cause),
    cause,
  });
};
