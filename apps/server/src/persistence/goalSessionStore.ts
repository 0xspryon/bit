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
 * goal's Needs your attention (`store.ts`, `goalAttention`).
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
import { ModelOptionSelection as ModelOptionSelectionSchema } from "@bit/contracts";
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
}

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
  model, model_options, opened_at, last_active_at, ended_at, ended_reason`;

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
                model_options, opened_at, last_active_at
              ) VALUES (
                ${input.goalSessionId}, ${input.goalId}, ${input.targetId},
                ${input.harnessSessionId}, ${input.harnessInstanceId}, ${input.model},
                ${encoded}, ${now}, ${now}
              )
              ON CONFLICT(id) DO UPDATE SET
                harness_session_id = excluded.harness_session_id,
                harness_instance_id = excluded.harness_instance_id,
                model = excluded.model,
                model_options = excluded.model_options,
                last_active_at = excluded.last_active_at`);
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
   * ended it, `false` when it had already ended. The first end wins. Its pending critical
   * actions are withdrawn in the same transaction, and their ids answered.
   */
  const endGoalSession = Effect.fn("ObservationStore.endGoalSession")(
    function* (goalSessionId: string, reason: "operator" | "goal_ended") {
      const now = yield* Clock.currentTimeMillis;
      return yield* transaction(
        Effect.gen(function* () {
          const ended = yield* inTx(
            sql<{ id: string }>`UPDATE goal_sessions
                SET ended_at = ${now}, ended_reason = ${reason}
                WHERE id = ${goalSessionId} AND ended_at IS NULL
                RETURNING id`,
          );
          const withdrawn = yield* withdrawWhere(
            { goalSessionId },
            reason === "operator"
              ? "withdrawn: the operator ended this goal-agent session before answering; nothing was sent or stopped"
              : "withdrawn: the goal ended before the operator answered; nothing was sent or stopped",
            now,
          );
          return { ended: ended.length > 0, withdrawn };
        }),
      );
    },
  );

  /* ── Critical actions ─────────────────────────────────────────────────── */

  const ACTION_COLUMNS = `id, goal_id, target_id, goal_session_id, kind, attempt_id,
    intent_id, caller_scope, operation_id, message, why, state, outcome, requested_at,
    settled_at`;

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
        yield* inTx(sql`INSERT INTO goal_critical_actions (id, goal_id, target_id,
              goal_session_id, kind, attempt_id, intent_id, caller_scope, operation_id,
              message, why, requested_at)
            VALUES (${input.actionId}, ${input.goalId}, ${input.targetId},
              ${input.goalSessionId}, ${input.kind}, ${input.attemptId}, ${input.intentId},
              ${input.callerScope}, ${input.operationId}, ${input.message}, ${input.why},
              ${at})`);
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

  /** Settles every pending action matching, in the caller's transaction; answers the rows. */
  const withdrawWhere = (
    filter:
      | { readonly goalSessionId: string }
      | { readonly requestedBefore: number | undefined },
    outcome: string,
    at: number,
  ) =>
    Effect.gen(function* () {
      const where =
        "goalSessionId" in filter
          ? sql`goal_session_id = ${filter.goalSessionId} AND state = 'pending'`
          : filter.requestedBefore === undefined
            ? sql`state = 'pending'`
            : sql`state = 'pending' AND requested_at < ${filter.requestedBefore}`;
      const pending = yield* inTx(actionsWhere(where));
      for (const row of pending) {
        yield* inTx(sql`UPDATE goal_critical_actions
            SET state = 'withdrawn', outcome = ${outcome}, settled_at = ${at}
            WHERE id = ${row.id} AND state = 'pending'`);
        yield* inTx(settledEvent(toAction(row), "withdrawn", outcome, at));
      }
      return pending.map((row) => row.id);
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
   * Settles one pending action, once: answers the settled row, or `undefined` when it was
   * not pending any more (another tab, the session ending, the sweep got there first).
   */
  const settleCriticalAction = Effect.fn(
    "ObservationStore.settleCriticalAction",
  )(function* (input: {
    readonly actionId: string;
    readonly state: Exclude<CriticalActionState, "pending">;
    readonly outcome: string | null;
  }) {
    const at = yield* Clock.currentTimeMillis;
    return yield* transaction(
      Effect.gen(function* () {
        const updated = yield* inTx(
          sql<{ id: string }>`UPDATE goal_critical_actions
              SET state = ${input.state}, outcome = ${input.outcome}, settled_at = ${at}
              WHERE id = ${input.actionId} AND state = 'pending'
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
   * The startup sweep's half (slice 6a): every action still pending was asked of a session
   * this process no longer holds, so it is withdrawn — nothing of it is sent or stopped.
   */
  const withdrawAllPendingCriticalActions = Effect.fn(
    "ObservationStore.withdrawAllPendingCriticalActions",
  )(function* (outcome: string, requestedBefore?: number) {
    const at = yield* Clock.currentTimeMillis;
    return yield* transaction(withdrawWhere({ requestedBefore }, outcome, at));
  });

  /* ── Worker messages ──────────────────────────────────────────────────── */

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
    recordGoalSessionModel,
    endGoalSession,
    criticalAction,
    criticalActionByOperation,
    pendingCriticalActions,
    criticalActionsForIntent,
    requestCriticalAction,
    settleCriticalAction,
    withdrawAllPendingCriticalActions,
    attemptGoalMessagesForIntent,
    attemptGoalMessageById,
    recordAttemptGoalMessage,
  };
});

export type GoalSessionOperations = Effect.Success<
  ReturnType<typeof makeGoalSessionOperations>
>;
