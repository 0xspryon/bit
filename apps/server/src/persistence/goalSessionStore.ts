/**
 * A goal's goal-agent sessions, the critical actions they ask the operator to approve, and
 * the messages they deliver into running attempts (goal-loop slice 6a, migration `0011`).
 *
 * ## Sessions
 *
 * A goal has several goal-agent sessions, each its own harness session, credential and
 * directory. A `goal_sessions` row is an **index of the harness's storage**, as it was when a
 * goal had one: it says a session was opened, never that one is live (grants live only in
 * memory). `last_active_at` orders the picker, and `ended_at` is the operator's End session
 * (or the goal's end). A session row's id is stable across a restart and a reopen; its
 * `harness_session_id` changes only when a reopen could not carry the harness session on.
 *
 * ## Critical actions
 *
 * `goal_critical_actions` holds what a session asked the operator to approve: a critical
 * message to a worker, or stopping one. It is written `pending` by the goal agent's tool,
 * with a receipt (`UNIQUE (caller_scope, operation_id)`), and settled once — by the
 * operator's answer, a dismissal, the session ending, the attempt no longer running, or the
 * startup sweep. **A pending row is a fact the operator has to see**: it counts toward the
 * goal's Needs you (`needsYou.ts`).
 *
 * **One claim per action** (fix 2, migration `0012`). An answer that does harness work —
 * Approve once delivers, Stop worker stops — first claims the pending row
 * ({@link claimCriticalAction}), and only that claim settles it afterwards. Every other
 * settling moves a pending row with no claim, so the two can never both happen: a message
 * is delivered at most once, and no row says it was withdrawn when it was sent.
 *
 * **One receipt per operation id across both tables** (fix 2, F1): a goal-agent session's
 * operation id names one request, whether it was a critical action
 * (`goal_critical_actions`) or a message sent at once (`attempt_goal_messages`);
 * {@link operationReceipt} reads both.
 *
 * ## Worker messages
 *
 * `attempt_goal_messages` is a message the harness **took** (deliver, then record, as for
 * `attempt_steers`), with the session that sent it and, for a critical one, the approved
 * action. Each write appends an `intent.*` event with the intent as its subject, which is
 * what the intent's history reads.
 *
 * Every write is one transaction with its event, and none does harness work.
 */
import type {
  CriticalActionKind,
  CriticalActionState,
  ModelOptionSelection,
} from "@bit/contracts";
import {
  ModelOptionSelection as ModelOptionSelectionSchema,
  goalIsOpen,
} from "@bit/contracts";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema, type Statement } from "effect/sql";

import { DatabaseError, asDatabaseError } from "./sql";

/** `store.ts`'s encoding of a model's options: sorted by id, empty is null. */
const canonicalModelOptions = (
  options: readonly ModelOptionSelection[] | null,
): readonly ModelOptionSelection[] | null =>
  options === null || options.length === 0
    ? null
    : [...options].sort((left, right) => left.id.localeCompare(right.id));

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

/** A write to a session or critical action the store would not make. */
export class GoalSessionWriteRefused extends Schema.TaggedError<GoalSessionWriteRefused>()(
  "GoalSessionWriteRefused",
  {
    reason: Schema.Literals([
      "unknown_session",
      "session_ended",
      "unknown_action",
      "conflict",
      "goal_ended",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/** One goal-agent session, as stored. */
export interface StoredGoalSession {
  readonly goalSessionId: string;
  readonly goalId: string;
  readonly targetId: string;
  readonly harnessSessionId: string;
  readonly harnessInstanceId: string | null;
  readonly model: string | null;
  readonly modelOptions: readonly ModelOptionSelection[] | null;
  readonly openedAt: number;
  readonly lastActiveAt: number;
  readonly endedAt: number | null;
  readonly endedReason: "operator" | "goal_ended" | null;
  /**
   * The system prompt text the session was opened with (goal port slice F, `0016`), passed
   * again unchanged on a resume; `null` for one opened before agent files. It holds the
   * target's facts as they stood when its harness session was first opened (F2 fix 1).
   */
  readonly systemPrompt: string | null;
  /**
   * The target's facts revision its agent was last told (F2 fix 1, `0034`): in its system
   * prompt at the first open, or ahead of a message since. `null`: told none.
   */
  readonly factsRevision: number | null;
  /**
   * The newest set option its agent knows of (round contexts4, `0065`): what was set before
   * the session was opened, which `read_scope` answers, or told ahead of a message since.
   */
  readonly permissionsTold: number | null;
}

/** One critical action, as stored. */
export interface StoredCriticalAction {
  readonly actionId: string;
  readonly goalId: string;
  readonly targetId: string;
  readonly goalSessionId: string;
  readonly kind: CriticalActionKind;
  readonly attemptId: string;
  readonly intentId: string;
  readonly callerScope: string;
  readonly operationId: string;
  readonly message: string | null;
  readonly why: string;
  readonly state: CriticalActionState;
  readonly outcome: string | null;
  readonly requestedAt: number;
  readonly settledAt: number | null;
  /** What claimed it while still pending (fix 2): an approval or a stop in progress. */
  readonly claim: CriticalActionClaim | null;
  readonly claimedAt: number | null;
  /** When bit's answer about it reached its session (fix 4, 0013); null until then. */
  readonly agentToldAt: number | null;
}

/** What an answer that does harness work claims a pending action for (fix 2). */
export type CriticalActionClaim = "approving" | "stopping";

/** One message a goal-agent session delivered into an attempt, as stored. */
export interface StoredAttemptGoalMessage {
  readonly messageId: string;
  readonly attemptId: string;
  readonly goalId: string;
  readonly goalSessionId: string;
  readonly message: string;
  readonly why: string;
  readonly critical: boolean;
  readonly actionId: string | null;
  readonly deliveredAt: number;
}

const dbFailure =
  (operation: "query" | "transaction") =>
  (error: unknown): DatabaseError =>
    error instanceof DatabaseError
      ? error
      : (error as { _tag?: string })._tag === "SqlError"
        ? asDatabaseError(operation)(error as never)
        : new DatabaseError({
            operation,
            reason: "a goal-agent session record could not be read or written",
            cause: error,
          });

const jsonModelOptions = Schema.fromJsonString(
  Schema.Array(ModelOptionSelectionSchema),
);

const SessionRow = Schema.Struct({
  id: Schema.String,
  goal_id: Schema.String,
  target_id: Schema.String,
  harness_session_id: Schema.String,
  harness_instance_id: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  model_options: Schema.NullOr(jsonModelOptions),
  opened_at: Schema.Finite,
  last_active_at: Schema.Finite,
  ended_at: Schema.NullOr(Schema.Finite),
  ended_reason: Schema.NullOr(Schema.Literals(["operator", "goal_ended"])),
  system_prompt: Schema.NullOr(Schema.String),
  facts_revision: Schema.NullOr(Schema.Int),
  permissions_told: Schema.NullOr(Schema.Int),
});

const toSession = (row: typeof SessionRow.Type): StoredGoalSession => ({
  goalSessionId: row.id,
  goalId: row.goal_id,
  targetId: row.target_id,
  harnessSessionId: row.harness_session_id,
  harnessInstanceId: row.harness_instance_id,
  model: row.model,
  modelOptions: row.model_options,
  openedAt: row.opened_at,
  lastActiveAt: row.last_active_at,
  endedAt: row.ended_at,
  endedReason: row.ended_reason,
  systemPrompt: row.system_prompt,
  factsRevision: row.facts_revision,
  permissionsTold: row.permissions_told,
});

const ActionRow = Schema.Struct({
  id: Schema.String,
  goal_id: Schema.String,
  target_id: Schema.String,
  goal_session_id: Schema.String,
  kind: Schema.Literals(["message", "stop"]),
  attempt_id: Schema.String,
  intent_id: Schema.String,
  caller_scope: Schema.String,
  operation_id: Schema.String,
  message: Schema.NullOr(Schema.String),
  why: Schema.String,
  state: Schema.Literals([
    "pending",
    "approved",
    "read_only",
    "denied",
    "dismissed",
    "withdrawn",
  ]),
  outcome: Schema.NullOr(Schema.String),
  requested_at: Schema.Finite,
  settled_at: Schema.NullOr(Schema.Finite),
  claim: Schema.NullOr(Schema.Literals(["approving", "stopping"])),
  claimed_at: Schema.NullOr(Schema.Finite),
  agent_told_at: Schema.NullOr(Schema.Finite),
});

const toAction = (row: typeof ActionRow.Type): StoredCriticalAction => ({
  actionId: row.id,
  goalId: row.goal_id,
  targetId: row.target_id,
  goalSessionId: row.goal_session_id,
  kind: row.kind,
  attemptId: row.attempt_id,
  intentId: row.intent_id,
  callerScope: row.caller_scope,
  operationId: row.operation_id,
  message: row.message,
  why: row.why,
  state: row.state,
  outcome: row.outcome,
  requestedAt: row.requested_at,
  settledAt: row.settled_at,
  claim: row.claim,
  claimedAt: row.claimed_at,
  agentToldAt: row.agent_told_at,
});

const MessageRow = Schema.Struct({
  message_id: Schema.String,
  attempt_id: Schema.String,
  goal_id: Schema.String,
  goal_session_id: Schema.String,
  message: Schema.String,
  why: Schema.String,
  critical: Schema.Finite,
  action_id: Schema.NullOr(Schema.String),
  delivered_at: Schema.Finite,
});

const toMessage = (row: typeof MessageRow.Type): StoredAttemptGoalMessage => ({
  messageId: row.message_id,
  attemptId: row.attempt_id,
  goalId: row.goal_id,
  goalSessionId: row.goal_session_id,
  message: row.message,
  why: row.why,
  critical: row.critical === 1,
  actionId: row.action_id,
  deliveredAt: row.delivered_at,
});

const SESSION_COLUMNS = `id, goal_id, target_id, harness_session_id, harness_instance_id,
  model, model_options, opened_at, last_active_at, ended_at, ended_reason, system_prompt,
  facts_revision, permissions_told`;

/** The goal-agent session operations, on the target's one connection. */
export const makeGoalSessionOperations = Effect.fnUntraced(function* (deps: {
  readonly appendEvent: AppendEvent;
}) {
  const sql = yield* SqlClient.SqlClient;

  const query = <A>(
    effect: Effect.Effect<A, unknown>,
  ): Effect.Effect<A, DatabaseError> =>
    effect.pipe(Effect.mapError(dbFailure("query")));
  const transaction = <A, E>(
    effect: Effect.Effect<A, E>,
  ): Effect.Effect<A, Exclude<E, { _tag: "SqlError" }> | DatabaseError> =>
    sql
      .withTransaction(effect)
      .pipe(
        Effect.mapError((error) =>
          (error as { _tag?: string })._tag === "SqlError"
            ? asDatabaseError("transaction")(error as never)
            : (error as Exclude<E, { _tag: "SqlError" }>),
        ),
      );
  const inTx = <A>(
    effect: Effect.Effect<A, unknown>,
  ): Effect.Effect<A, DatabaseError> =>
    effect.pipe(Effect.mapError(dbFailure("transaction")));

  /* ── Sessions ─────────────────────────────────────────────────────────── */

  const selectSession = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: SessionRow,
    execute: (id) =>
      sql`SELECT ${sql.literal(SESSION_COLUMNS)} FROM goal_sessions WHERE id = ${id}`,
  });

  const selectSessionsForGoal = SqlSchema.findAll({
    Request: Schema.String,
    Result: SessionRow,
    execute: (goalId) =>
      sql`SELECT ${sql.literal(SESSION_COLUMNS)} FROM goal_sessions
          WHERE goal_id = ${goalId}
          ORDER BY last_active_at DESC, opened_at DESC, id DESC`,
  });

  const selectSessionsForTarget = SqlSchema.findAll({
    Request: Schema.String,
    Result: SessionRow,
    execute: (targetId) =>
      sql`SELECT ${sql.literal(SESSION_COLUMNS)} FROM goal_sessions
          WHERE target_id = ${targetId}
          ORDER BY last_active_at DESC, opened_at DESC, id DESC`,
  });

  /** One goal-agent session, or `undefined` when none is recorded under that id. */
  const goalSessionById = Effect.fn("ObservationStore.goalSessionById")(
    function* (goalSessionId: string) {
      const row = yield* query(selectSession(goalSessionId));
      return Option.match(row, {
        onNone: () => undefined,
        onSome: toSession,
      });
    },
  );

  /** A goal's goal-agent sessions, most recently active first. */
  const goalSessionsForGoal = Effect.fn("ObservationStore.goalSessionsForGoal")(
    function* (goalId: string) {
      const rows = yield* query(selectSessionsForGoal(goalId));
      return rows.map(toSession);
    },
  );

  /** A target's goal-agent sessions, most recently active first. */
  const goalAgentSessionsForTarget = Effect.fn(
    "ObservationStore.goalAgentSessionsForTarget",
  )(function* (targetId: string) {
    const rows = yield* query(selectSessionsForTarget(targetId));
    return rows.map(toSession);
  });

  /**
   * Records a goal-agent session's harness session — a new session, or a reopen that
   * landed on another harness session — and marks it active now. Upserted by id; a session
   * the operator ended is refused (`session_ended`) rather than revived.
   */
  const recordGoalSession = Effect.fn("ObservationStore.recordGoalSession")(
    function* (input: {
      readonly goalSessionId: string;
      readonly goalId: string;
      readonly targetId: string;
      readonly harnessSessionId: string;
      readonly harnessInstanceId: string | null;
      readonly model: string;
      readonly modelOptions?: readonly ModelOptionSelection[] | undefined;
      /** The system prompt it was opened with (slice F); absent keeps what the row holds. */
      readonly systemPrompt?: string | undefined;
      /**
       * The facts revision that system prompt holds (F2 fix 1), given with it when a new
       * harness session is opened; absent keeps what the row holds.
       */
      readonly factsRevision?: number | undefined;
    }) {
      const now = yield* Clock.currentTimeMillis;
      const modelOptions = canonicalModelOptions(input.modelOptions ?? null);
      const encoded =
        modelOptions === null ? null : JSON.stringify(modelOptions);
      return yield* transaction(
        Effect.gen(function* () {
          const before = yield* inTx(selectSession(input.goalSessionId));
          if (Option.isSome(before) && before.value.ended_at !== null) {
            return yield* new GoalSessionWriteRefused({
              reason: "session_ended",
              detail: `goal-agent session ${input.goalSessionId} was ended, so it is not reopened`,
            });
          }
          if (Option.isSome(before) && before.value.goal_id !== input.goalId) {
            return yield* new GoalSessionWriteRefused({
              reason: "conflict",
              detail: `goal-agent session ${input.goalSessionId} belongs to another goal`,
            });
          }
          yield* inTx(sql`INSERT INTO goal_sessions (
                id, goal_id, target_id, harness_session_id, harness_instance_id, model,
                model_options, opened_at, last_active_at, system_prompt, facts_revision,
                permissions_told
              ) VALUES (
                ${input.goalSessionId}, ${input.goalId}, ${input.targetId},
                ${input.harnessSessionId}, ${input.harnessInstanceId}, ${input.model},
                ${encoded}, ${now}, ${now}, ${input.systemPrompt ?? null},
                ${input.factsRevision ?? null},
                (SELECT COALESCE(MAX(id), 0) FROM context_permissions
                  WHERE target_id = ${input.targetId})
              )
              ON CONFLICT(id) DO UPDATE SET
                harness_session_id = excluded.harness_session_id,
                harness_instance_id = excluded.harness_instance_id,
                model = excluded.model,
                model_options = excluded.model_options,
                last_active_at = excluded.last_active_at,
                system_prompt = coalesce(excluded.system_prompt, goal_sessions.system_prompt),
                facts_revision = coalesce(excluded.facts_revision, goal_sessions.facts_revision)`);
        }),
      );
    },
  );

  /** Marks a session active now: a message went to it. Never fails the caller's send. */
  const touchGoalSession = Effect.fn("ObservationStore.touchGoalSession")(
    function* (goalSessionId: string) {
      const now = yield* Clock.currentTimeMillis;
      yield* query(
        sql`UPDATE goal_sessions SET last_active_at = ${now}
            WHERE id = ${goalSessionId} AND ended_at IS NULL`,
      );
    },
  );

  /**
   * Records that a session's agent was told the target's facts at `revision` (F2 fix 1):
   * run once the message that carried them was handed to the harness. Never backwards — a
   * later revision told meanwhile stays.
   */
  const recordGoalSessionFactsTold = Effect.fn(
    "ObservationStore.recordGoalSessionFactsTold",
  )(function* (goalSessionId: string, revision: number) {
    yield* query(
      sql`UPDATE goal_sessions SET facts_revision = ${revision}
          WHERE id = ${goalSessionId}
            AND (facts_revision IS NULL OR facts_revision < ${revision})`,
    );
  });

  /** The same for what agents may do with a reached service (round contexts4). */
  const recordGoalSessionPermissionsTold = Effect.fn(
    "ObservationStore.recordGoalSessionPermissionsTold",
  )(function* (goalSessionId: string, revision: number) {
    yield* query(
      sql`UPDATE goal_sessions SET permissions_told = ${revision}
          WHERE id = ${goalSessionId}
            AND (permissions_told IS NULL OR permissions_told < ${revision})`,
    );
  });

  /**
   * A switched model onto one session's row, guarded by the harness session it was decided
   * against (A6 F4): `false` when the row names another one now.
   */
  const recordGoalSessionModel = Effect.fn(
    "ObservationStore.recordGoalSessionModel",
  )(function* (input: {
    readonly goalSessionId: string;
    readonly harnessSessionId: string;
    readonly model: string;
    readonly modelOptions: readonly ModelOptionSelection[] | undefined;
  }) {
    const modelOptions = canonicalModelOptions(input.modelOptions ?? null);
    const rows = yield* query(
      sql<{ id: string }>`UPDATE goal_sessions
          SET model = ${input.model},
              model_options = ${modelOptions === null ? null : JSON.stringify(modelOptions)}
          WHERE id = ${input.goalSessionId}
            AND harness_session_id = ${input.harnessSessionId}
          RETURNING id`,
    );
    return rows.length > 0;
  });

  /**
   * Ends one session (the operator's End session, or its goal ending): `true` when this call
   * ended it, `false` when it had already ended. The first end wins.
   *
   * Its pending critical actions are **not** withdrawn here (fix 2, F2): a withdrawal goes
   * through the critical-action service under the action's permit and the row's claim, so an
   * Approve once already delivering is never also recorded withdrawn. Once this row is ended
   * no new action can be asked in the session ({@link requestCriticalAction} refuses), so the
   * service's withdrawal after it sees every one there will be.
   */
  const endGoalSession = Effect.fn("ObservationStore.endGoalSession")(
    function* (goalSessionId: string, reason: "operator" | "goal_ended") {
      const now = yield* Clock.currentTimeMillis;
      const ended = yield* query(
        sql<{ id: string }>`UPDATE goal_sessions
            SET ended_at = ${now}, ended_reason = ${reason}
            WHERE id = ${goalSessionId} AND ended_at IS NULL
            RETURNING id`,
      );
      return { ended: ended.length > 0 };
    },
  );

  /* ── Critical actions ─────────────────────────────────────────────────── */

  const ACTION_COLUMNS = `id, goal_id, target_id, goal_session_id, kind, attempt_id,
    intent_id, caller_scope, operation_id, message, why, state, outcome, requested_at,
    settled_at, claim, claimed_at, agent_told_at`;

  const actionsWhere = (where: Statement.Fragment) =>
    SqlSchema.findAll({
      Request: Schema.Void,
      Result: ActionRow,
      execute: () =>
        sql`SELECT ${sql.literal(ACTION_COLUMNS)} FROM goal_critical_actions
            WHERE ${where} ORDER BY requested_at, id`,
    })(undefined);

  /** One critical action, or `undefined`. */
  const criticalAction = Effect.fn("ObservationStore.criticalAction")(
    function* (actionId: string) {
      const rows = yield* query(actionsWhere(sql`id = ${actionId}`));
      return rows[0] === undefined ? undefined : toAction(rows[0]);
    },
  );

  /** The critical action one caller scope recorded under one operation id, if any. */
  const criticalActionByOperation = Effect.fn(
    "ObservationStore.criticalActionByOperation",
  )(function* (callerScope: string, operationId: string) {
    const rows = yield* query(
      actionsWhere(
        sql`caller_scope = ${callerScope} AND operation_id = ${operationId}`,
      ),
    );
    return rows[0] === undefined ? undefined : toAction(rows[0]);
  });

  /**
   * What one caller scope's operation id already names (fix 2, F1), in **both** tables: the
   * critical action recorded under it, and the message sent at once under it. A critical
   * message's own delivery (`critical = 1`) is the action's, not a second request, so only a
   * message sent at once counts here.
   */
  const operationReceipt = Effect.fn("ObservationStore.operationReceipt")(
    function* (callerScope: string, operationId: string) {
      const actions = yield* query(
        actionsWhere(
          sql`caller_scope = ${callerScope} AND operation_id = ${operationId}`,
        ),
      );
      const messages = yield* query(sentAtOnce(callerScope, operationId));
      return {
        action: actions[0] === undefined ? undefined : toAction(actions[0]),
        message: messages[0] === undefined ? undefined : toMessage(messages[0]),
      };
    },
  );

  /** A goal's (or one session's) critical actions waiting on the operator, oldest first. */
  const pendingCriticalActions = Effect.fn(
    "ObservationStore.pendingCriticalActions",
  )(function* (
    filter:
      | { readonly goalId: string }
      | { readonly goalSessionId: string }
      | { readonly targetId: string },
  ) {
    const rows = yield* query(
      actionsWhere(
        "goalId" in filter
          ? sql`goal_id = ${filter.goalId} AND state = 'pending'`
          : "goalSessionId" in filter
            ? sql`goal_session_id = ${filter.goalSessionId} AND state = 'pending'`
            : sql`target_id = ${filter.targetId} AND state = 'pending'`,
      ),
    );
    return rows.map(toAction);
  });

  /** Every critical action about one intent's attempts, oldest first. */
  const criticalActionsForIntent = Effect.fn(
    "ObservationStore.criticalActionsForIntent",
  )(function* (intentId: string) {
    const rows = yield* query(actionsWhere(sql`intent_id = ${intentId}`));
    return rows.map(toAction);
  });

  /**
   * Records a critical action the goal agent asks for, `pending`, with its
   * `intent.critical_action.requested` event. A retry under the same caller scope and
   * operation id answers the action it already recorded (`replayed: true`).
   */
  const requestCriticalAction = Effect.fn(
    "ObservationStore.requestCriticalAction",
  )(function* (input: {
    readonly actionId: string;
    readonly goalId: string;
    readonly targetId: string;
    readonly goalSessionId: string;
    readonly kind: CriticalActionKind;
    readonly attemptId: string;
    readonly intentId: string;
    readonly callerScope: string;
    readonly operationId: string;
    readonly message: string | null;
    readonly why: string;
  }) {
    const at = yield* Clock.currentTimeMillis;
    return yield* transaction(
      Effect.gen(function* () {
        const prior = yield* inTx(
          actionsWhere(
            sql`caller_scope = ${input.callerScope} AND operation_id = ${input.operationId}`,
          ),
        );
        const before = prior[0];
        if (before !== undefined) {
          // A retry replays only the same request (fix 1, M1): the same operation id with
          // another kind, attempt, message or reason is a conflict, as every receipt in
          // bit is, and nothing new is asked.
          if (
            before.kind !== input.kind ||
            before.attempt_id !== input.attemptId ||
            before.message !== input.message ||
            before.why !== input.why
          ) {
            return yield* new GoalSessionWriteRefused({
              reason: "conflict",
              detail: `operation ${input.operationId} was already used for another request (${before.kind === "stop" ? "a stop request" : "a critical message"} about attempt ${before.attempt_id}, ${before.id}); nothing new was asked. Use a new operation id for a new request.`,
            });
          }
          return { action: toAction(before), replayed: true };
        }
        // The other table's receipt (fix 2, F1): an operation id that already sent a message
        // at once is that request, and a critical one under it is a conflict.
        const sent = yield* inTx(
          sentAtOnce(input.callerScope, input.operationId),
        );
        if (sent[0] !== undefined) {
          return yield* new GoalSessionWriteRefused({
            reason: "conflict",
            detail: `operation ${input.operationId} already sent a message to attempt ${sent[0].attempt_id} at once, without the operator's approval; nothing new was asked. Use a new operation id for a new request.`,
          });
        }
        // Nothing is asked in an ended session or of an ended goal (fix 2, F2): checked in the
        // transaction that writes the row, so End session and the goal's end — which withdraw
        // what is pending after they record the end — never miss one asked in between.
        const session = yield* inTx(selectSession(input.goalSessionId));
        if (Option.isNone(session) || session.value.ended_at !== null) {
          return yield* new GoalSessionWriteRefused({
            reason: "session_ended",
            detail: `goal-agent session ${input.goalSessionId} has ended, so nothing can be asked in it; nothing was asked`,
          });
        }
        const goal = yield* inTx(
          sql<{
            status: string;
          }>`SELECT status FROM goals WHERE id = ${input.goalId}`,
        );
        if (goal[0] === undefined || !goalIsOpen(goal[0].status as never)) {
          return yield* new GoalSessionWriteRefused({
            reason: "goal_ended",
            detail: `goal ${input.goalId} has ended, so nothing can be asked for it; nothing was asked`,
          });
        }
        yield* inTx(sql`INSERT INTO goal_critical_actions (id, goal_id, target_id,
              goal_session_id, kind, attempt_id, intent_id, caller_scope, operation_id,
              message, why, requested_at)
            VALUES (${input.actionId}, ${input.goalId}, ${input.targetId},
              ${input.goalSessionId}, ${input.kind}, ${input.attemptId}, ${input.intentId},
              ${input.callerScope}, ${input.operationId}, ${input.message}, ${input.why},
              ${at})`);
        const question = yield* inTx(intentQuestion(input.intentId));
        yield* inTx(
          deps.appendEvent({
            kind: "intent.critical_action.requested",
            targetId: input.targetId,
            callerScope: input.callerScope,
            intentId: null,
            attemptId: null,
            operation:
              input.kind === "stop" ? "request_worker_stop" : "message_worker",
            operationId: input.operationId,
            subjectId: input.intentId,
            payload: {
              actionId: input.actionId,
              kind: input.kind,
              goalId: input.goalId,
              goalSessionId: input.goalSessionId,
              attemptId: input.attemptId,
              why: input.why,
              question,
            },
            recordedAt: at,
          }),
        );
        const written = yield* inTx(actionsWhere(sql`id = ${input.actionId}`));
        const row = written[0];
        if (row === undefined) {
          return yield* new GoalSessionWriteRefused({
            reason: "unknown_action",
            detail: `critical action ${input.actionId} could not be read back`,
          });
        }
        return { action: toAction(row), replayed: false };
      }),
    );
  });

  const settledEvent = (
    action: StoredCriticalAction,
    state: CriticalActionState,
    outcome: string | null,
    at: number,
  ) =>
    deps.appendEvent({
      kind: "intent.critical_action.settled",
      targetId: action.targetId,
      // The operator's answer, or bit's own settling: never the goal agent's authority.
      callerScope: `${action.targetId}/operator`,
      intentId: null,
      attemptId: null,
      operation: "settle_critical_action",
      operationId: null,
      subjectId: action.intentId,
      payload: {
        actionId: action.actionId,
        kind: action.kind,
        goalId: action.goalId,
        goalSessionId: action.goalSessionId,
        attemptId: action.attemptId,
        state,
        outcome,
        why: action.why,
      },
      recordedAt: at,
    });

  /**
   * Claims one pending, unclaimed action for an answer that does harness work (fix 2, F2):
   * Approve once (`approving`) or Stop worker (`stopping`). Answers the claimed row, or
   * `undefined` when another path got there first — then the caller does nothing.
   */
  const claimCriticalAction = Effect.fn("ObservationStore.claimCriticalAction")(
    function* (actionId: string, claim: CriticalActionClaim) {
      const at = yield* Clock.currentTimeMillis;
      const claimed = yield* query(
        SqlSchema.findAll({
          Request: Schema.Void,
          Result: ActionRow,
          execute: () =>
            sql`UPDATE goal_critical_actions
                SET claim = ${claim}, claimed_at = ${at}
                WHERE id = ${actionId} AND state = 'pending' AND claim IS NULL
                RETURNING ${sql.literal(ACTION_COLUMNS)}`,
        })(undefined),
      );
      return claimed[0] === undefined ? undefined : toAction(claimed[0]);
    },
  );

  /**
   * Settles one pending action, once: answers the settled row, or `undefined` when it was
   * not there to settle.
   *
   * Without `claim`, only a pending row **nobody claimed** moves: a denial, a dismissal or a
   * withdrawal never settles a row an Approve once or a Stop worker is acting on. With
   * `claim`, only the row under that claim moves — the claimer's own settling. The claim
   * stays on the settled row as its record.
   */
  const settleCriticalAction = Effect.fn(
    "ObservationStore.settleCriticalAction",
  )(function* (input: {
    readonly actionId: string;
    readonly state: Exclude<CriticalActionState, "pending">;
    readonly outcome: string | null;
    readonly claim?: CriticalActionClaim | undefined;
  }) {
    const at = yield* Clock.currentTimeMillis;
    return yield* transaction(
      Effect.gen(function* () {
        const updated = yield* inTx(
          input.claim === undefined
            ? sql<{ id: string }>`UPDATE goal_critical_actions
                SET state = ${input.state}, outcome = ${input.outcome}, settled_at = ${at}
                WHERE id = ${input.actionId} AND state = 'pending' AND claim IS NULL
                RETURNING id`
            : sql<{ id: string }>`UPDATE goal_critical_actions
                SET state = ${input.state}, outcome = ${input.outcome}, settled_at = ${at}
                WHERE id = ${input.actionId} AND state = 'pending'
                  AND claim = ${input.claim}
                RETURNING id`,
        );
        if (updated.length === 0) return undefined;
        const rows = yield* inTx(actionsWhere(sql`id = ${input.actionId}`));
        const row = rows[0];
        if (row === undefined) return undefined;
        const action = toAction(row);
        yield* inTx(settledEvent(action, input.state, input.outcome, at));
        return action;
      }),
    );
  });

  /**
   * One session's settled actions its agent was never told about, oldest first (fix 4):
   * what its resume note names — settled while it was dormant, or by a server that stopped
   * before its answer reached the session.
   */
  const criticalActionsUntold = Effect.fn(
    "ObservationStore.criticalActionsUntold",
  )(function* (goalSessionId: string) {
    const rows = yield* query(
      actionsWhere(
        sql`goal_session_id = ${goalSessionId} AND state != 'pending'
            AND agent_told_at IS NULL`,
      ),
    );
    return rows.map(toAction);
  });

  /** Marks actions as told to their session: bit's answer, or a resume note, reached it. */
  const markCriticalActionsTold = Effect.fn(
    "ObservationStore.markCriticalActionsTold",
  )(function* (actionIds: readonly string[]) {
    const at = yield* Clock.currentTimeMillis;
    for (const actionId of actionIds)
      yield* query(
        sql`UPDATE goal_critical_actions SET agent_told_at = ${at}
            WHERE id = ${actionId} AND agent_told_at IS NULL`,
      );
  });

  /**
   * One session's actions settled after `since`, oldest first: what its resume note reads for
   * what the restart settled (fix 2, fix 3), and what End session counts as its own.
   */
  const criticalActionsSettledSince = Effect.fn(
    "ObservationStore.criticalActionsSettledSince",
  )(function* (input: {
    readonly goalSessionId: string;
    readonly since: number;
  }) {
    const rows = yield* query(
      actionsWhere(
        sql`goal_session_id = ${input.goalSessionId} AND state != 'pending'
            AND settled_at > ${input.since}`,
      ),
    );
    return rows.map(toAction);
  });

  /**
   * The intent's question, carried on the goal agent's worker events so their record names
   * the intent by what it asks rather than its id (bug-forge C2 fix 1). An intent that is
   * not found carries `""`, and its record falls back to the id.
   */
  const intentQuestion = (intentId: string) =>
    SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({ question: Schema.String }),
      execute: () => sql`SELECT question FROM intents WHERE id = ${intentId}`,
    })(undefined).pipe(Effect.map((rows) => rows[0]?.question ?? ""));

  /* ── Worker messages ──────────────────────────────────────────────────── */

  /** A message one caller scope sent at once under one operation id (not a critical one). */
  const sentAtOnce = (callerScope: string, operationId: string) =>
    SqlSchema.findAll({
      Request: Schema.Void,
      Result: MessageRow,
      execute: () =>
        sql`SELECT ${sql.literal(MESSAGE_COLUMNS)} FROM attempt_goal_messages
            WHERE caller_scope = ${callerScope} AND operation_id = ${operationId}
              AND critical = 0
            ORDER BY delivered_at, message_id`,
    })(undefined);

  const MESSAGE_COLUMNS = `attempt_goal_messages.message_id AS message_id,
    attempt_goal_messages.attempt_id AS attempt_id,
    attempt_goal_messages.goal_id AS goal_id,
    attempt_goal_messages.goal_session_id AS goal_session_id,
    attempt_goal_messages.message AS message, attempt_goal_messages.why AS why,
    attempt_goal_messages.critical AS critical,
    attempt_goal_messages.action_id AS action_id,
    attempt_goal_messages.delivered_at AS delivered_at`;

  /** The messages goal-agent sessions delivered into one intent's attempts, oldest first. */
  const attemptGoalMessagesForIntent = Effect.fn(
    "ObservationStore.attemptGoalMessagesForIntent",
  )(function* (intentId: string) {
    const rows = yield* query(
      SqlSchema.findAll({
        Request: Schema.String,
        Result: MessageRow,
        execute: (id) =>
          sql`SELECT ${sql.literal(MESSAGE_COLUMNS)} FROM attempt_goal_messages
              JOIN attempts ON attempts.id = attempt_goal_messages.attempt_id
              WHERE attempts.intent_id = ${id}
              ORDER BY attempt_goal_messages.delivered_at, attempt_goal_messages.message_id`,
      })(intentId),
    );
    return rows.map(toMessage);
  });

  /** The message recorded under one message id, if any: a retry's answer. */
  const attemptGoalMessageById = Effect.fn(
    "ObservationStore.attemptGoalMessageById",
  )(function* (messageId: string) {
    const rows = yield* query(
      SqlSchema.findAll({
        Request: Schema.String,
        Result: MessageRow,
        execute: (id) =>
          sql`SELECT ${sql.literal(MESSAGE_COLUMNS)} FROM attempt_goal_messages
              WHERE message_id = ${id}`,
      })(messageId),
    );
    return rows[0] === undefined ? undefined : toMessage(rows[0]);
  });

  /**
   * Records a message the harness **took** (deliver, then record), with its
   * `intent.goal_message` event under the sending session's caller scope. A message id
   * already recorded answers the row it has (a retry), never a second one.
   */
  const recordAttemptGoalMessage = Effect.fn(
    "ObservationStore.recordAttemptGoalMessage",
  )(function* (input: {
    readonly messageId: string;
    readonly attemptId: string;
    readonly intentId: string;
    readonly goalId: string;
    readonly targetId: string;
    readonly goalSessionId: string;
    readonly callerScope: string;
    readonly operationId: string;
    readonly message: string;
    readonly why: string;
    readonly actionId: string | null;
  }) {
    const at = yield* Clock.currentTimeMillis;
    return yield* transaction(
      Effect.gen(function* () {
        const before = yield* inTx(
          sql<{
            delivered_at: number;
          }>`SELECT delivered_at FROM attempt_goal_messages
              WHERE message_id = ${input.messageId}`,
        );
        if (before[0] !== undefined) return Number(before[0].delivered_at);
        yield* inTx(sql`INSERT INTO attempt_goal_messages (message_id, attempt_id, goal_id,
              target_id, goal_session_id, caller_scope, operation_id, message, why,
              critical, action_id, delivered_at)
            VALUES (${input.messageId}, ${input.attemptId}, ${input.goalId},
              ${input.targetId}, ${input.goalSessionId}, ${input.callerScope},
              ${input.operationId}, ${input.message}, ${input.why},
              ${input.actionId === null ? 0 : 1}, ${input.actionId}, ${at})`);
        const question = yield* inTx(intentQuestion(input.intentId));
        yield* inTx(
          deps.appendEvent({
            kind: "intent.goal_message",
            targetId: input.targetId,
            callerScope: input.callerScope,
            intentId: null,
            attemptId: null,
            operation: "message_worker",
            operationId: input.operationId,
            subjectId: input.intentId,
            payload: {
              goalId: input.goalId,
              goalSessionId: input.goalSessionId,
              attemptId: input.attemptId,
              messageId: input.messageId,
              critical: input.actionId !== null,
              actionId: input.actionId,
              question,
            },
            recordedAt: at,
          }),
        );
        return at;
      }),
    );
  });

  return {
    goalSessionById,
    goalSessionsForGoal,
    goalAgentSessionsForTarget,
    recordGoalSession,
    touchGoalSession,
    recordGoalSessionFactsTold,
    recordGoalSessionPermissionsTold,
    recordGoalSessionModel,
    endGoalSession,
    criticalAction,
    criticalActionByOperation,
    operationReceipt,
    pendingCriticalActions,
    criticalActionsForIntent,
    requestCriticalAction,
    claimCriticalAction,
    settleCriticalAction,
    criticalActionsSettledSince,
    criticalActionsUntold,
    markCriticalActionsTold,
    attemptGoalMessagesForIntent,
    attemptGoalMessageById,
    recordAttemptGoalMessage,
  };
});

export type GoalSessionOperations = Effect.Success<
  ReturnType<typeof makeGoalSessionOperations>
>;
