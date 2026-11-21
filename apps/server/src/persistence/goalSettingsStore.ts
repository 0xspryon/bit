/**
 * Goal settings and the target's goal defaults, as the store reads and writes them.
 *
 * Split out of `store.ts` because it is one self-contained record with one rule set — a
 * versioned settings record, copied on create, never linked — and the store spreads these
 * operations into its own service, so every caller still reaches them as
 * `store.goalSettings(...)` through the one connection the target's file has.
 *
 * ## The rules, each enforced here
 *
 * - **Copy on create, never link.** {@link resolveForNewGoal} runs inside the transaction
 *   that inserts the goal: the defaults row is read, copied into the goal and stamped as
 *   its origin, all under SQLite's one write lock. A defaults save is either wholly before
 *   the create or wholly after it.
 * - **`version` guards concurrent edits.** Every save names the version its edit started
 *   from, and a save over any other is refused with both numbers
 *   ({@link SettingsConflict}). The check and the write are one transaction.
 * - **Defaults saves are logged on the target's event log** (`goal.defaults.saved`), not on
 *   any goal's: the defaults are a target's record. A goal's own saves are not logged,
 *   which is the brief's scope rather than an oversight — they change what the next round
 *   is given, and the round's own row records what it ran on.
 * - **A stored record is decoded through the contract's schema**, so a row this build cannot
 *   read is a {@link StoredRowError} naming the row rather than settings the planner
 *   silently misreads.
 */
import {
  GoalSettings,
  SettingsOrigin,
  builtInGoalSettings,
  changedSections,
  type GoalSettingsSection,
  type GoalSettingsSource,
} from "@bit/contracts";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { DatabaseError, asDatabaseError } from "./sql";

/** Who a browser save is recorded as. One operator, so one name. */
export const OPERATOR_EDITOR = "operator";

/** A save over a version that is no longer current, or of a goal that has ended. */
export class SettingsConflict extends Schema.TaggedError<SettingsConflict>()(
  "SettingsConflict",
  {
    reason: Schema.Literals(["stale", "goal_ended"]),
    /** `"defaults"`, or the goal's id. */
    record: Schema.String,
    expected: Schema.Int,
    current: Schema.Int,
    detail: Schema.String,
  },
) {}

/** No goal under that id in this file. */
export class SettingsGoalMissing extends Schema.TaggedError<SettingsGoalMissing>()(
  "SettingsGoalMissing",
  { goalId: Schema.String },
) {}

/** A stored settings value that does not decode against the contract. */
export class SettingsRowError extends Schema.TaggedError<SettingsRowError>()(
  "SettingsRowError",
  { table: Schema.String, rowId: Schema.String, detail: Schema.String },
) {}

const SettingsJson = Schema.fromJsonString(GoalSettings);
const OriginJson = Schema.fromJsonString(SettingsOrigin);
const encodeSettings = Schema.encodeSync(SettingsJson);
const encodeOrigin = Schema.encodeSync(OriginJson);

/** A target's goal defaults as stored. Absent: the target has saved none. */
export interface StoredGoalDefaults {
  readonly targetId: string;
  readonly settings: GoalSettings;
  readonly version: number;
  readonly updatedAt: number;
  readonly updatedBy: string;
}

/** One goal's settings as stored. */
export interface StoredGoalSettings {
  readonly goalId: string;
  readonly status: string;
  readonly settings: GoalSettings;
  readonly origin: SettingsOrigin;
  readonly version: number;
  /** The sections that differ from what the goal was given at its origin. */
  readonly changedSince: readonly GoalSettingsSection[];
}

const DefaultsRow = Schema.Struct({
  target_id: Schema.String,
  settings: Schema.String,
  version: Schema.Int,
  updated_at: Schema.Finite,
  updated_by: Schema.String,
});

const GoalSettingsRow = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  settings: Schema.String,
  settings_origin: Schema.String,
  settings_baseline: Schema.String,
  settings_version: Schema.Int,
});

type Errors = DatabaseError | SettingsRowError;

/** A goal that is running or paused takes settings changes; an ended one keeps its own. */
const openStatus = (status: string): boolean =>
  status === "running" || status === "paused";

export const makeGoalSettingsOperations = Effect.fnUntraced(function* (deps: {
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

  const decode = <A>(
    schema: Schema.Codec<A, string>,
    value: string,
    table: string,
    rowId: string,
  ): Effect.Effect<A, SettingsRowError> =>
    Schema.decodeEffect(schema)(value).pipe(
      Effect.mapError(
        (issue) =>
          new SettingsRowError({ table, rowId, detail: String(issue) }),
      ),
    );

  const query = <A>(effect: Effect.Effect<A, unknown>) =>
    effect.pipe(
      Effect.mapError((error) =>
        error instanceof DatabaseError
          ? error
          : asDatabaseError("query")(error as never),
      ),
    );

  const selectDefaults = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: DefaultsRow,
    execute: (targetId) =>
      sql`SELECT target_id, settings, version, updated_at, updated_by
            FROM goal_defaults WHERE target_id = ${targetId}`,
  });

  const selectGoalSettings = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: GoalSettingsRow,
    execute: (goalId) =>
      sql`SELECT id, status, settings, settings_origin, settings_baseline,
                 settings_version
            FROM goals WHERE id = ${goalId}`,
  });

  /** The target's saved defaults, or `undefined` while it has saved none. */
  const goalDefaults = (
    targetId: string,
  ): Effect.Effect<StoredGoalDefaults | undefined, Errors> =>
    Effect.gen(function* () {
      const row = yield* query(selectDefaults(targetId));
      if (Option.isNone(row)) return undefined;
      const settings = yield* decode(
        SettingsJson,
        row.value.settings,
        "goal_defaults",
        targetId,
      );
      return {
        targetId: row.value.target_id,
        settings,
        version: row.value.version,
        updatedAt: row.value.updated_at,
        updatedBy: row.value.updated_by,
      };
    });

  const readGoal = (
    goalId: string,
  ): Effect.Effect<StoredGoalSettings, Errors | SettingsGoalMissing> =>
    Effect.gen(function* () {
      const row = yield* query(selectGoalSettings(goalId));
      if (Option.isNone(row)) return yield* new SettingsGoalMissing({ goalId });
      const settings = yield* decode(
        SettingsJson,
        row.value.settings,
        "goals",
        goalId,
      );
      const baseline = yield* decode(
        SettingsJson,
        row.value.settings_baseline,
        "goals",
        goalId,
      );
      const origin = yield* decode(
        OriginJson,
        row.value.settings_origin,
        "goals",
        goalId,
      );
      return {
        goalId,
        status: row.value.status,
        settings,
        origin,
        version: row.value.settings_version,
        changedSince: changedSections(baseline, settings),
      };
    });

  /**
   * What a new goal copies, and the origin to stamp on it. Called inside the transaction
   * that inserts the goal: see the module's first rule.
   */
  const resolveForNewGoal = (
    targetId: string,
    from: GoalSettingsSource,
    now: number,
  ): Effect.Effect<
    { readonly settings: string; readonly origin: string },
    Errors
  > =>
    Effect.gen(function* () {
      const saved =
        from === "defaults" ? yield* goalDefaults(targetId) : undefined;
      if (saved === undefined) {
        return {
          settings: encodeSettings(builtInGoalSettings()),
          origin: encodeOrigin("built_in"),
        };
      }
      return {
        settings: encodeSettings(saved.settings),
        origin: encodeOrigin({ defaultsVersion: saved.version, copiedAt: now }),
      };
    });

  const stale = (record: string, expected: number, current: number) =>
    new SettingsConflict({
      reason: "stale",
      record,
      expected,
      current,
      detail:
        record === "defaults"
          ? `These goal defaults were saved again (now v${String(current)}) after you started editing v${String(expected)}, so your save was refused and nothing changed. Reload the defaults to see the other change, then make yours again.`
          : `This goal's settings were changed elsewhere (now version ${String(current)}) after you started editing version ${String(expected)}, so your save was refused and nothing changed. Reload the settings to see the other change, then make yours again.`,
    });

  const ended = (goalId: string, version: number) =>
    new SettingsConflict({
      reason: "goal_ended",
      record: goalId,
      expected: version,
      current: version,
      detail:
        "This goal has ended, so it keeps the settings it ended with. Nothing was changed.",
    });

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

  /** Writes the defaults row at `expected + 1` and logs the save. In the caller's transaction. */
  const writeDefaults = (
    targetId: string,
    settings: GoalSettings,
    expected: number,
    source: string,
  ) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const current = yield* goalDefaults(targetId);
      const currentVersion = current?.version ?? 0;
      if (currentVersion !== expected) {
        return yield* stale("defaults", expected, currentVersion);
      }
      const version = currentVersion + 1;
      const encoded = encodeSettings(settings);
      if (current === undefined) {
        yield* query(sql`INSERT INTO goal_defaults (
            target_id, settings, version, updated_at, updated_by
          ) VALUES (
            ${targetId}, ${encoded}, ${version}, ${now}, ${OPERATOR_EDITOR}
          )`);
      } else {
        yield* query(sql`UPDATE goal_defaults
            SET settings = ${encoded}, version = ${version},
                updated_at = ${now}, updated_by = ${OPERATOR_EDITOR}
            WHERE target_id = ${targetId} AND version = ${expected}`);
      }
      yield* deps
        .appendEvent({
          kind: "goal.defaults.saved",
          targetId,
          callerScope: null,
          intentId: null,
          attemptId: null,
          operation: "save_goal_defaults",
          operationId: null,
          subjectId: targetId,
          payload: {
            version,
            previousVersion: currentVersion,
            savedBy: OPERATOR_EDITOR,
            source,
            changed: changedSections(
              current?.settings ?? builtInGoalSettings(),
              settings,
            ),
          },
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
      return {
        targetId,
        settings,
        version,
        updatedAt: now,
        updatedBy: OPERATOR_EDITOR,
      } satisfies StoredGoalDefaults;
    });

  /** Saves the target's defaults over `expected`, the version the edit started from. */
  const saveGoalDefaults = (
    targetId: string,
    settings: GoalSettings,
    expected: number,
  ): Effect.Effect<StoredGoalDefaults, Errors | SettingsConflict> =>
    transaction(writeDefaults(targetId, settings, expected, "edited"));

  /** Writes a goal's settings at `version + 1`, with origin and baseline. In a transaction. */
  const writeGoal = (
    goalId: string,
    expected: number,
    next: {
      readonly settings: GoalSettings;
      readonly origin?: SettingsOrigin | undefined;
      readonly baseline?: GoalSettings | undefined;
    },
  ) =>
    Effect.gen(function* () {
      const current = yield* readGoal(goalId);
      if (!openStatus(current.status)) {
        return yield* ended(goalId, current.version);
      }
      if (current.version !== expected) {
        return yield* stale(goalId, expected, current.version);
      }
      const version = expected + 1;
      const settings = encodeSettings(next.settings);
      if (next.origin !== undefined && next.baseline !== undefined) {
        const origin = encodeOrigin(next.origin);
        const baseline = encodeSettings(next.baseline);
        yield* query(sql`UPDATE goals
            SET settings = ${settings}, settings_origin = ${origin},
                settings_baseline = ${baseline}, settings_version = ${version}
            WHERE id = ${goalId} AND settings_version = ${expected}`);
      } else {
        yield* query(sql`UPDATE goals
            SET settings = ${settings}, settings_version = ${version}
            WHERE id = ${goalId} AND settings_version = ${expected}`);
      }
      return yield* readGoal(goalId);
    });

  /** One goal's settings. */
  const goalSettings = (goalId: string) => readGoal(goalId);

  /** Saves one goal's settings over `expected`. */
  const saveGoalSettings = (
    goalId: string,
    settings: GoalSettings,
    expected: number,
  ): Effect.Effect<
    StoredGoalSettings,
    Errors | SettingsConflict | SettingsGoalMissing
  > => transaction(writeGoal(goalId, expected, { settings }));

  /**
   * Copies the target's current defaults over one goal's settings, re-stamping its origin
   * and baseline: after a reset, "changed since" is empty again.
   */
  const resetGoalSettings = (
    targetId: string,
    goalId: string,
    expected: number,
  ): Effect.Effect<
    StoredGoalSettings,
    Errors | SettingsConflict | SettingsGoalMissing
  > =>
    transaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const saved = yield* goalDefaults(targetId);
        const settings = saved?.settings ?? builtInGoalSettings();
        const origin: SettingsOrigin =
          saved === undefined
            ? "built_in"
            : { defaultsVersion: saved.version, copiedAt: now };
        return yield* writeGoal(goalId, expected, {
          settings,
          origin,
          baseline: settings,
        });
      }),
    );

  /**
   * Makes one goal's saved settings the target's defaults, in one transaction with the goal
   * re-stamped as copied from the version this save creates.
   *
   * Both versions are checked: the goal's, so what is saved is what the operator was
   * looking at, and the defaults', so a save made over someone else's is refused.
   */
  const saveGoalSettingsAsDefaults = (
    targetId: string,
    goalId: string,
    goalVersion: number,
    defaultsVersion: number,
  ): Effect.Effect<
    {
      readonly goal: StoredGoalSettings;
      readonly defaults: StoredGoalDefaults;
    },
    Errors | SettingsConflict | SettingsGoalMissing
  > =>
    transaction(
      Effect.gen(function* () {
        const current = yield* readGoal(goalId);
        if (current.version !== goalVersion) {
          return yield* stale(goalId, goalVersion, current.version);
        }
        // Everything but the goal agent: H6 does not show it (it is chosen in the Chat
        // tab), so Save as defaults from H6 never writes it. The defaults keep their own.
        const before = yield* goalDefaults(targetId);
        const defaults = yield* writeDefaults(
          targetId,
          {
            ...current.settings,
            goalAgent: (before?.settings ?? builtInGoalSettings()).goalAgent,
          },
          defaultsVersion,
          `goal:${goalId}`,
        );
        const goal = openStatus(current.status)
          ? yield* writeGoal(goalId, goalVersion, {
              settings: current.settings,
              origin: {
                defaultsVersion: defaults.version,
                copiedAt: defaults.updatedAt,
              },
              baseline: current.settings,
            })
          : current;
        return { goal, defaults };
      }),
    );

  /** Pins or unpins a goal. Answers whether a goal row was there to change. */
  const setGoalPinned = (
    goalId: string,
    pinned: boolean,
  ): Effect.Effect<boolean, DatabaseError> =>
    Effect.gen(function* () {
      const rows = yield* query(
        sql<{ id: string }>`UPDATE goals SET pinned = ${pinned ? 1 : 0}
            WHERE id = ${goalId} RETURNING id`,
      );
      return rows.length > 0;
    });

  return {
    goalDefaults,
    saveGoalDefaults,
    goalSettings,
    saveGoalSettings,
    resetGoalSettings,
    saveGoalSettingsAsDefaults,
    setGoalPinned,
    resolveForNewGoal,
  };
});

/** The operations the store spreads into its own service. */
export type GoalSettingsOperations = Effect.Success<
  ReturnType<typeof makeGoalSettingsOperations>
>;
