/**
 * A target's facts (`facts`, `fact_revisions`, `fact_history`; migration `0033`, findings
 * loop F2), as the store reads and writes them. Spread into {@link ObservationStore} like the
 * planner channels, on the target's one connection.
 *
 * ## The states
 *
 * `approved → retired`. Only the operator writes a fact, and it is `approved` at once
 * (surface tree ST3b-2: `register_fact` is gone, and with it the pending save, the approval
 * and the decline). The table still allows `pending` and `declined`: rows from before, which
 * no read here returns — `0042` declined every fact that was still pending. An approved
 * fact an agent saved then keeps who saved it and why.
 *
 * ## The revision
 *
 * One number per target. **Every write, edit and retire moves it by one, in the
 * transaction that changes the fact** ({@link changeApprovedSet}). `fact_history` holds what
 * each fact said at every revision that changed it — null from the one that retired it — so
 * {@link approvedFactsAt} can rebuild the set of any revision. That is how a worker resumed
 * after a new fact is still told exactly the facts it started under.
 *
 * Nothing here refuses a write because the revision moved, and nothing tells a running
 * worker about a new fact: an attempt is stamped with a revision when it starts
 * (`attempts.facts_revision`) and that is the whole of it.
 */
import type { FactView } from "@bit/contracts";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { prefixed } from "./identifier";
import { DatabaseError, asDatabaseError } from "./sql";

/**
 * A fact write this store declined, in words the caller can act on.
 *
 * - `unknown` — no such fact on this target's page (never written, or retired);
 * - `not_approved` — edit or retire of a fact that is not approved: a row from before
 *   agents stopped saving facts.
 */
export class FactWriteRefused extends Schema.TaggedError<FactWriteRefused>()(
  "FactWriteRefused",
  {
    reason: Schema.Literals(["unknown", "not_approved"]),
    factId: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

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

/** A target's approved facts at one revision, oldest first: what a prompt's block lists. */
export interface ApprovedFacts {
  readonly revision: number;
  readonly facts: readonly { readonly id: string; readonly body: string }[];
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
            reason: "a fact could not be read or written",
            cause: error,
          });

const FactRow = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  body: Schema.String,
  created_by: Schema.String,
  agent_role: Schema.NullOr(Schema.String),
  goal_id: Schema.NullOr(Schema.String),
  goal_title: Schema.NullOr(Schema.String),
  intent_id: Schema.NullOr(Schema.String),
  intent_question: Schema.NullOr(Schema.String),
  attempt_id: Schema.NullOr(Schema.String),
  attempt_number: Schema.NullOr(Schema.Int),
  chain_index: Schema.NullOr(Schema.Int),
  attempt_status: Schema.NullOr(Schema.String),
  harness_instance_id: Schema.NullOr(Schema.String),
  harness_session_id: Schema.NullOr(Schema.String),
  why: Schema.NullOr(Schema.String),
  source_observation_id: Schema.NullOr(Schema.String),
  source_intent_id: Schema.NullOr(Schema.String),
  source_goal_id: Schema.NullOr(Schema.String),
  saved_body: Schema.NullOr(Schema.String),
  created_at: Schema.Finite,
  decided_at: Schema.NullOr(Schema.Finite),
  edited_at: Schema.NullOr(Schema.Finite),
});

const isAgentRole = Schema.is(
  Schema.Literals(["goal", "main", "worker", "challenger"]),
);

const viewOf = (row: typeof FactRow.Type): FactView => ({
  id: row.id,
  body: row.body,
  agent:
    row.agent_role !== null && isAgentRole(row.agent_role)
      ? {
          role: row.agent_role,
          goalId: row.goal_id,
          goalTitle: row.goal_title,
          intentId: row.intent_id,
          intentQuestion: row.intent_question,
          attemptId: row.attempt_id,
          attemptNumber: row.attempt_number,
          workerNumber: row.chain_index === null ? null : row.chain_index + 1,
          attemptRunning:
            row.attempt_status === null
              ? null
              : row.attempt_status === "running",
          harness: row.harness_instance_id,
          harnessSessionId: row.harness_session_id,
        }
      : null,
  why: row.why,
  source:
    row.source_observation_id !== null &&
    row.source_intent_id !== null &&
    row.source_goal_id !== null
      ? {
          observationId: row.source_observation_id,
          goalId: row.source_goal_id,
          intentId: row.source_intent_id,
        }
      : null,
  createdAt: row.created_at,
  approvedAt: row.decided_at,
  approvedWithEdits: row.saved_body !== null,
  editedAt: row.edited_at,
});

export const makeFactOperations = Effect.fnUntraced(function* (deps: {
  readonly appendEvent: AppendEvent;
}) {
  const sql = yield* SqlClient.SqlClient;

  const query = <A>(
    effect: Effect.Effect<A, unknown>,
  ): Effect.Effect<A, DatabaseError> =>
    effect.pipe(Effect.mapError(dbFailure("query")));
  const inTx = <A>(
    effect: Effect.Effect<A, unknown>,
  ): Effect.Effect<A, DatabaseError> =>
    effect.pipe(Effect.mapError(dbFailure("transaction")));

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

  const selectRevision = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ revision: Schema.Int }),
    execute: (targetId) =>
      sql`SELECT revision FROM fact_revisions WHERE target_id = ${targetId}`,
  });

  /** The target's facts revision; 0 before its first approved fact. */
  const factsRevision = (targetId: string) =>
    query(selectRevision(targetId)).pipe(
      Effect.map((row) => (Option.isSome(row) ? row.value.revision : 0)),
    );

  const selectApprovedAt = SqlSchema.findAll({
    Request: Schema.Struct({ targetId: Schema.String, revision: Schema.Int }),
    Result: Schema.Struct({ id: Schema.String, body: Schema.String }),
    // Each fact's newest text at or below the revision, unless that revision retired it;
    // in the order the facts were first approved, so a new fact is added at the end.
    execute: ({ targetId, revision }) =>
      sql`SELECT f.id AS id, h.body AS body
            FROM facts AS f
            JOIN fact_history AS h ON h.fact_id = f.id
           WHERE f.target_id = ${targetId}
             AND h.revision = (SELECT MAX(revision) FROM fact_history
                                WHERE fact_id = f.id AND revision <= ${revision})
             AND h.body IS NOT NULL
           ORDER BY (SELECT MIN(revision) FROM fact_history WHERE fact_id = f.id), f.id`,
  });

  /**
   * The target's approved facts as they stood at `revision`, or as they stand now when none
   * is given. One read transaction, so the revision and the set it names agree.
   */
  const approvedFactsAt = Effect.fn("FactStore.approvedFactsAt")(function* (
    targetId: string,
    revision?: number,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const at = revision ?? (yield* factsRevision(targetId));
        const facts =
          at <= 0
            ? []
            : yield* inTx(selectApprovedAt({ targetId, revision: at }));
        return { revision: at, facts } satisfies ApprovedFacts;
      }),
    );
  });

  /** The approved facts, each with who saved it, joined for the view. */
  const selectViews = SqlSchema.findAll({
    Request: Schema.String,
    Result: FactRow,
    execute: (targetId) =>
      sql`SELECT
            f.id AS id, f.status AS status, f.body AS body, f.created_by AS created_by,
            f.agent_role AS agent_role, f.goal_id AS goal_id, g.title AS goal_title,
            f.intent_id AS intent_id, i.question AS intent_question,
            f.attempt_id AS attempt_id,
            CASE WHEN a.id IS NULL THEN NULL ELSE (
              SELECT COUNT(*) FROM attempts AS earlier
               WHERE earlier.intent_id = a.intent_id
                 AND (earlier.started_at < a.started_at
                      OR (earlier.started_at = a.started_at AND earlier.id <= a.id))) END
              AS attempt_number,
            a.chain_index AS chain_index, a.status AS attempt_status,
            f.harness_instance_id AS harness_instance_id,
            f.harness_session_id AS harness_session_id, f.why AS why,
            f.source_observation_id AS source_observation_id,
            o.intent_id AS source_intent_id, oi.goal_id AS source_goal_id,
            f.saved_body AS saved_body, f.created_at AS created_at,
            f.decided_at AS decided_at, f.edited_at AS edited_at
          FROM facts AS f
          LEFT JOIN goals AS g ON g.id = f.goal_id
          LEFT JOIN intents AS i ON i.id = f.intent_id
          LEFT JOIN attempts AS a ON a.id = f.attempt_id
          LEFT JOIN counted_observations AS o ON o.id = f.source_observation_id
          LEFT JOIN intents AS oi ON oi.id = o.intent_id
         WHERE f.target_id = ${targetId} AND f.status = 'approved'
         ORDER BY COALESCE(f.decided_at, f.created_at) DESC, f.id DESC`,
  });

  /** What the Facts page lists: the approved set, newest first. */
  const factsForTarget = Effect.fn("FactStore.factsForTarget")(function* (
    targetId: string,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const revision = yield* factsRevision(targetId);
        const approved = (yield* inTx(selectViews(targetId))).map(viewOf);
        return { targetId, revision, approved };
      }),
    );
  });

  const selectFact = SqlSchema.findOneOption({
    Request: Schema.Struct({ targetId: Schema.String, id: Schema.String }),
    Result: Schema.Struct({
      status: Schema.String,
      body: Schema.String,
      created_by: Schema.String,
    }),
    execute: ({ targetId, id }) =>
      sql`SELECT status, body, created_by FROM facts
           WHERE id = ${id} AND target_id = ${targetId}`,
  });

  /** An approved fact, or the refusal that says why it is not one. */
  const approvedFact = (targetId: string, id: string, move: string) =>
    Effect.gen(function* () {
      const found = yield* inTx(selectFact({ targetId, id }));
      if (
        Option.isNone(found) ||
        found.value.status === "declined" ||
        found.value.status === "retired"
      )
        return yield* new FactWriteRefused({
          reason: "unknown",
          factId: id,
          detail: `no fact ${id} is on this target's Facts page: it was never written, or it was retired. Nothing was changed.`,
        });
      if (found.value.status !== "approved")
        return yield* new FactWriteRefused({
          reason: "not_approved",
          factId: id,
          detail: `fact ${id} is not approved, so there is nothing to ${move}. Nothing was changed.`,
        });
      return found.value;
    });

  /**
   * The one place the approved set changes: moves the target's revision by one and records
   * what the fact says from that revision on (`null`: retired). In the caller's transaction.
   */
  const changeApprovedSet = (
    targetId: string,
    factId: string,
    body: string | null,
    at: number,
  ) =>
    Effect.gen(function* () {
      const rows = yield* inTx(
        sql<{
          revision: number;
        }>`INSERT INTO fact_revisions (target_id, revision)
            VALUES (${targetId}, 1)
            ON CONFLICT (target_id) DO UPDATE SET revision = revision + 1
            RETURNING revision`,
      );
      const revision = rows[0]?.revision ?? 1;
      yield* inTx(sql`INSERT INTO fact_history (fact_id, revision, body, at)
          VALUES (${factId}, ${revision}, ${body}, ${at})`);
      return revision;
    });

  const operatorEvent = (
    targetId: string,
    kind: string,
    operation: string,
    factId: string,
    payload: Record<string, unknown>,
    at: number,
  ) =>
    inTx(
      deps.appendEvent({
        kind,
        targetId,
        callerScope: `${targetId}/operator`,
        intentId: null,
        attemptId: null,
        operation,
        operationId: null,
        subjectId: factId,
        payload: { factId, ...payload },
        recordedAt: at,
      }),
    );

  /** The operator writes a fact: approved on save. */
  const writeFact = Effect.fn("FactStore.writeFact")(function* (
    targetId: string,
    body: string,
  ) {
    const id = prefixed("fact");
    return yield* transaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* inTx(sql`INSERT INTO facts (
              id, target_id, body, status, created_by, created_at, decided_at
            ) VALUES (${id}, ${targetId}, ${body}, 'approved', 'operator', ${now}, ${now})`);
        const revision = yield* changeApprovedSet(targetId, id, body, now);
        yield* operatorEvent(
          targetId,
          "fact.written",
          "write_fact",
          id,
          { body, revision },
          now,
        );
        return { id, revision };
      }),
    );
  });

  /** Changes an approved fact's text. It stays approved; the old wording goes to the log. */
  const editFact = Effect.fn("FactStore.editFact")(function* (
    targetId: string,
    id: string,
    body: string,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const fact = yield* approvedFact(targetId, id, "edit");
        // The same text is not a change: no revision is spent on it.
        if (fact.body === body)
          return { id, revision: yield* factsRevision(targetId) };
        const now = yield* Clock.currentTimeMillis;
        yield* inTx(
          sql`UPDATE facts SET body = ${body}, edited_at = ${now} WHERE id = ${id}`,
        );
        const revision = yield* changeApprovedSet(targetId, id, body, now);
        yield* operatorEvent(
          targetId,
          "fact.edited",
          "edit_fact",
          id,
          { body, previousBody: fact.body, revision },
          now,
        );
        return { id, revision };
      }),
    );
  });

  /** Retires an approved fact: gone from the page and from every prompt built from now on. */
  const retireFact = Effect.fn("FactStore.retireFact")(function* (
    targetId: string,
    id: string,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const fact = yield* approvedFact(targetId, id, "retire");
        const now = yield* Clock.currentTimeMillis;
        yield* inTx(
          sql`UPDATE facts SET status = 'retired', retired_at = ${now} WHERE id = ${id}`,
        );
        const revision = yield* changeApprovedSet(targetId, id, null, now);
        yield* operatorEvent(
          targetId,
          "fact.retired",
          "retire_fact",
          id,
          { body: fact.body, revision },
          now,
        );
        return { id, revision };
      }),
    );
  });

  return {
    factsRevision,
    approvedFactsAt,
    factsForTarget,
    writeFact,
    editFact,
    retireFact,
  };
});

export type FactOperations = Effect.Success<
  ReturnType<typeof makeFactOperations>
>;
