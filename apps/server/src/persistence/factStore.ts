/**
 * A target's facts (`facts`, `fact_revisions`, `fact_history`; migration `0033`, findings
 * loop F2), as the store reads and writes them. Spread into {@link ObservationStore} like the
 * planner channels, on the target's one connection.
 *
 * ## The states
 *
 * `pending → approved → retired`, and `pending → declined`. An agent's save is `pending`; a
 * fact the operator writes is `approved` at once.
 *
 * ## The revision
 *
 * One number per target. **Every approve, edit and retire moves it by one, in the
 * transaction that changes the fact** ({@link changeApprovedSet}); a pending save and a
 * decline do not, because neither changes what an agent is told. `fact_history` holds what
 * each fact said at every revision that changed it — null from the one that retired it — so
 * {@link approvedFactsAt} can rebuild the set of any revision. That is how a worker resumed
 * after an approval is still told exactly the facts it started under.
 *
 * Nothing here refuses a write because the revision moved, and nothing tells a running
 * worker about a new fact: an attempt is stamped with a revision when it starts
 * (`attempts.facts_revision`) and that is the whole of it.
 *
 * ## Declines
 *
 * A decline takes one or several pending facts and one reason, in one transaction, and
 * appends one Event-log entry per fact. That entry is the record: no read here returns a
 * declined fact, and none reaches a brief or a prompt.
 */
import type { FactView } from "@bit/contracts";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { prefixed } from "./identifier";
import { DatabaseError, asDatabaseError } from "./sql";

/**
 * A fact write this store declined, in words the caller can act on.
 *
 * - `conflict` — an `operation_id` reused with different input;
 * - `unknown` — no such fact on this target (never saved, or declined, or retired);
 * - `not_pending` — approve or decline of a fact that is not waiting for review;
 * - `not_approved` — edit or retire of a fact that is not approved;
 * - `invalid` — a source observation this target does not hold.
 */
export class FactWriteRefused extends Schema.TaggedError<FactWriteRefused>()(
  "FactWriteRefused",
  {
    reason: Schema.Literals([
      "conflict",
      "unknown",
      "not_pending",
      "not_approved",
      "invalid",
    ]),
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

/**
 * The agent saving a fact: who its credential says it is. A worker names its attempt and
 * intent; a planner stage its round and stage; the goal agent its goal-agent session. The
 * goal, the harness session and the instance it runs on are read from those rows.
 */
export type FactWriter = {
  readonly targetId: string;
  readonly callerScope: string;
} & (
  | {
      readonly role: "worker";
      readonly intentId: string;
      readonly attemptId: string;
    }
  | {
      readonly role: "main" | "challenger";
      readonly goalId: string;
      readonly roundId: string;
      /** The challenger's stage; the main agent's is the round's `main` stage. */
      readonly stage: number | null;
    }
  | {
      readonly role: "goal";
      readonly goalId: string;
      readonly goalSessionId: string;
    }
);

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

/** Where an agent's fact came from, as its own rows say. */
interface Origin {
  readonly goal_id: string | null;
  readonly harness_session_id: string | null;
  readonly harness_instance_id: string | null;
}

/** Every state a fact's row can be in. */
export type FactStatus = "pending" | "approved" | "declined" | "retired";

const factStatusOf = (status: string | undefined): FactStatus =>
  status === "approved" || status === "declined" || status === "retired"
    ? status
    : "pending";

const hashOf = (value: unknown): string =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");

/** An agent's fact id, derived from who saved it and its operation id, so a retry names it. */
export const derivedFactId = (
  callerScope: string,
  operationId: string,
): string =>
  `fact_${new Bun.CryptoHasher("sha256")
    .update(`${callerScope}:fact:${operationId}`)
    .digest("hex")
    .slice(0, 26)}`;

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
  status: row.status === "approved" ? "approved" : "pending",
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
  approvedAt: row.status === "approved" ? row.decided_at : null,
  approvedWithEdits: row.saved_body !== null && row.status === "approved",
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

  /** The facts on the page — approved or pending — each with who saved it, joined for the view. */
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
         WHERE f.target_id = ${targetId} AND f.status IN ('approved', 'pending')
         ORDER BY COALESCE(f.decided_at, f.created_at) DESC, f.id DESC`,
  });

  /** What the Facts page lists: the approved set and the pending facts, each newest first. */
  const factsForTarget = Effect.fn("FactStore.factsForTarget")(function* (
    targetId: string,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const revision = yield* factsRevision(targetId);
        const rows = (yield* inTx(selectViews(targetId))).map(viewOf);
        return {
          targetId,
          revision,
          approved: rows.filter((row) => row.status === "approved"),
          // Pending facts are ordered by when they were saved.
          pending: rows
            .filter((row) => row.status === "pending")
            .sort((a, b) => b.createdAt - a.createdAt),
        };
      }),
    );
  });

  /** How many facts wait for review: the rail's count. */
  const pendingFactCount = (targetId: string) =>
    query(
      sql<{ count: number }>`SELECT COUNT(*) AS count FROM facts
          WHERE target_id = ${targetId} AND status = 'pending'`,
    ).pipe(Effect.map((rows) => rows[0]?.count ?? 0));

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

  /** A fact in one of `states`, or the refusal that says which state it is in. */
  const factIn = (
    targetId: string,
    id: string,
    states: readonly ("pending" | "approved")[],
    move: string,
  ) =>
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
          detail: `no fact ${id} is on this target's Facts page: it was never saved, or it was declined or retired. Nothing was changed.`,
        });
      const status = found.value.status === "approved" ? "approved" : "pending";
      if (!states.includes(status))
        return yield* new FactWriteRefused({
          reason: status === "approved" ? "not_pending" : "not_approved",
          factId: id,
          detail:
            status === "approved"
              ? `fact ${id} is already approved, so there is nothing to ${move}. Nothing was changed.`
              : `fact ${id} is waiting for review, so there is nothing to ${move}: approve or decline it first. Nothing was changed.`,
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

  const selectReceipt = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ request_hash: Schema.String }),
    execute: (key) =>
      sql`SELECT request_hash FROM command_receipts WHERE key = ${key}`,
  });

  /**
   * An agent saves a fact: `pending`, at once. A retry under the same operation id answers
   * the same fact, in the state it is in now, and writes nothing; the same id with other
   * input is a conflict.
   */
  const savePendingFact = Effect.fn("FactStore.savePendingFact")(function* (
    writer: FactWriter,
    input: {
      readonly operationId: string;
      readonly body: string;
      readonly why: string;
      readonly sourceObservationId: string | null;
    },
  ) {
    const key = `${writer.callerScope}:register_fact:${input.operationId}`;
    const requestHash = hashOf({ scope: writer.callerScope, input });
    const id = derivedFactId(writer.callerScope, input.operationId);
    return yield* transaction(
      Effect.gen(function* () {
        const prior = yield* inTx(selectReceipt(key));
        if (Option.isSome(prior)) {
          if (prior.value.request_hash !== requestHash)
            return yield* new FactWriteRefused({
              reason: "conflict",
              factId: id,
              detail:
                "this operation_id was already used with different input; use a new operation_id for a new fact",
            });
          // Where the fact stands now (F2 review 1, N2): the operator may have decided it.
          const now = yield* inTx(
            sql<{ status: string }>`SELECT status FROM facts WHERE id = ${id}`,
          );
          return { id, status: factStatusOf(now[0]?.status), replayed: true };
        }
        if (input.sourceObservationId !== null) {
          const source = yield* inTx(
            sql<{
              id: string;
            }>`SELECT id FROM counted_observations AS observations
                WHERE id = ${input.sourceObservationId}
                  AND target_id = ${writer.targetId}`,
          );
          if (source.length === 0)
            return yield* new FactWriteRefused({
              reason: "invalid",
              factId: id,
              detail: `no observation '${input.sourceObservationId}' is recorded on this target. Name an observation id as record_observation returned it, or leave source_observation_id out. Nothing was saved.`,
            });
        }
        const now = yield* Clock.currentTimeMillis;
        // Who it is, from the rows its credential names: the goal, and where it runs.
        const who =
          writer.role === "worker"
            ? yield* inTx(
                sql<Origin>`SELECT i.goal_id AS goal_id,
                      a.harness_session_id AS harness_session_id,
                      a.harness_instance_id AS harness_instance_id
                    FROM attempts AS a JOIN intents AS i ON i.id = a.intent_id
                   WHERE a.id = ${writer.attemptId}`,
              )
            : writer.role === "goal"
              ? yield* inTx(
                  sql<Origin>`SELECT goal_id, harness_session_id, harness_instance_id
                      FROM goal_sessions WHERE id = ${writer.goalSessionId}`,
                )
              : yield* inTx(
                  sql<Origin>`SELECT ${writer.goalId} AS goal_id, harness_session_id,
                        harness_instance_id
                      FROM round_stages
                     WHERE round_id = ${writer.roundId}
                       AND (stage = ${writer.stage}
                            OR (${writer.stage} IS NULL AND kind = 'main'))`,
                );
        const origin = who[0];
        yield* inTx(sql`INSERT INTO facts (
              id, target_id, body, status, created_by, agent_role, caller_scope,
              operation_id, goal_id, intent_id, attempt_id, harness_session_id,
              harness_instance_id, why, source_observation_id, created_at
            ) VALUES (
              ${id}, ${writer.targetId}, ${input.body}, 'pending', 'agent',
              ${writer.role}, ${writer.callerScope}, ${input.operationId},
              ${origin?.goal_id ?? (writer.role === "worker" ? null : writer.goalId)},
              ${writer.role === "worker" ? writer.intentId : null},
              ${writer.role === "worker" ? writer.attemptId : null},
              ${origin?.harness_session_id ?? null},
              ${origin?.harness_instance_id ?? null}, ${input.why},
              ${input.sourceObservationId}, ${now}
            )`);
        yield* inTx(sql`INSERT INTO command_receipts (
              key, caller_scope, operation, operation_id, request_hash, result, created_at
            ) VALUES (
              ${key}, ${writer.callerScope}, 'register_fact', ${input.operationId},
              ${requestHash}, ${JSON.stringify({ id })}, ${now}
            )`);
        yield* inTx(
          deps.appendEvent({
            kind: "fact.saved",
            targetId: writer.targetId,
            callerScope: writer.callerScope,
            intentId: writer.role === "worker" ? writer.intentId : null,
            attemptId: writer.role === "worker" ? writer.attemptId : null,
            operation: "register_fact",
            operationId: input.operationId,
            subjectId: id,
            payload: {
              factId: id,
              role: writer.role,
              goalId: origin?.goal_id ?? null,
              body: input.body,
              why: input.why,
              sourceObservationId: input.sourceObservationId,
            },
            recordedAt: now,
          }),
        );
        return { id, status: "pending" as FactStatus, replayed: false };
      }),
    );
  });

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

  /** Approves a pending fact, as written or with the operator's text. */
  const approveFact = Effect.fn("FactStore.approveFact")(function* (
    targetId: string,
    id: string,
    editedBody?: string,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const fact = yield* factIn(targetId, id, ["pending"], "approve");
        const body = editedBody ?? fact.body;
        const edited = body !== fact.body;
        const now = yield* Clock.currentTimeMillis;
        yield* inTx(sql`UPDATE facts
            SET status = 'approved', body = ${body}, decided_at = ${now},
                saved_body = ${edited ? fact.body : null}
            WHERE id = ${id}`);
        const revision = yield* changeApprovedSet(targetId, id, body, now);
        yield* operatorEvent(
          targetId,
          "fact.approved",
          "approve_fact",
          id,
          { body, revision, ...(edited ? { savedBody: fact.body } : {}) },
          now,
        );
        return { id, revision };
      }),
    );
  });

  /**
   * Declines pending facts with one reason: all of them or none, one Event-log entry each.
   * The revision does not move — no agent was ever told a pending fact.
   */
  const declineFacts = Effect.fn("FactStore.declineFacts")(function* (
    targetId: string,
    ids: readonly string[],
    reason: string,
  ) {
    const unique = [...new Set(ids)];
    return yield* transaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        for (const id of unique) {
          const fact = yield* factIn(targetId, id, ["pending"], "decline");
          yield* inTx(sql`UPDATE facts
              SET status = 'declined', decline_reason = ${reason}, decided_at = ${now}
              WHERE id = ${id}`);
          yield* operatorEvent(
            targetId,
            "fact.declined",
            "decline_fact",
            id,
            { body: fact.body, reason },
            now,
          );
        }
        return { declined: unique };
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
        const fact = yield* factIn(targetId, id, ["approved"], "edit");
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
        const fact = yield* factIn(targetId, id, ["approved"], "retire");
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
    pendingFactCount,
    savePendingFact,
    writeFact,
    approveFact,
    declineFacts,
    editFact,
    retireFact,
  };
});

export type FactOperations = Effect.Success<
  ReturnType<typeof makeFactOperations>
>;
