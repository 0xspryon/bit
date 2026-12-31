/**
 * A target's constraints (`constraints`, `constraint_evidence`, `constraint_revisions`,
 * `attempt_constraints`; migration `0042`, surface tree ST3b-2), as the store reads and
 * writes them. Spread into {@link ObservationStore} like the facts, on the target's one
 * connection.
 *
 * ## The states
 *
 * `pending → approved`, `pending → operator_review → approved | rejected`, and
 * `approved → retired`. A worker's proposal is `pending` and only its goal's butler reads
 * it; one the butler sends on is `operator_review` and only the operator reads it; one the
 * operator writes is `approved` at once, and so is one the goal agent saves for them from
 * what they said in its chat (round savepause1: `goal_session_id`, `operator_words`). Deleting removes the row.
 *
 * ## Where one reaches
 *
 * A constraint sits on one node, or on the whole target (`node_id` null). It **reaches** an
 * intent that names that node or a node below it; the whole target reaches every intent.
 * {@link reachOf} is that rule, in one place, for every read here.
 *
 * Only a **live** constraint — pending, waiting for the operator, approved — keeps its node
 * from being pruned (ST3c, L5). Retiring, rejecting or deleting the one that held a node
 * prunes it (`releaseNode`); a retired or rejected row whose node goes keeps the node's path
 * in `node_path` and loses `node_id`, so the briefing still names where it sat.
 *
 * ## The revision, and who is told
 *
 * One number per target. Every approval, edit, move and retirement moves it by one in the
 * transaction that changes the row, and so does deleting an approved one. A proposal, a
 * rejection and a hand to the operator do not: none changes what an agent is given.
 *
 * Each such write answers a {@link ConstraintChange}: the attempts running where the rule
 * reached before or reaches now, each with what to tell it. **The store tells nobody** —
 * a transaction does no harness work — so the caller sends those messages after the
 * commit. A deletion answers no change: a deleted rule is told to no agent.
 *
 * ## What an attempt was given
 *
 * `attempt_constraints` copies the constraints an attempt's system prompt was built with,
 * as they read then. A harness keeps the system prompt a session was opened with, so that
 * copy is what the session still holds; {@link constraintsForAttempt} is the difference to
 * what reaches it now.
 */
import type {
  BlockedIntent,
  ConstraintEvidence,
  ConstraintKind,
  ConstraintStatus,
  ConstraintView,
  ConstraintsView,
  GivenConstraint,
} from "@bit/contracts";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { prefixed } from "./identifier";
import {
  type Notice,
  type NoticeKind,
  type Reach,
  noticesAmong,
  reachOf,
  reaches,
  runningAttemptsOf,
  selectRunningAttemptRows,
  sitsBelow,
} from "./reach";
import {
  type ChatSave,
  alreadySaid,
  fromChatOf,
  saveScope,
} from "./savedFromChat";
import { REFUSED_ATTEMPT_SQL } from "./refused";
import { DatabaseError, asDatabaseError } from "./sql";
import type { SurfaceOperations } from "./surfaceStore";
import { inYoloSql } from "./inYolo";
import type { YoloOperations } from "./yoloStore";

/**
 * The remark on a proposal its goal's butler never judged, handed to the operator when the
 * goal ends (ST3c, ST3b-2 review 1 L6) — or proposed after it ended, by a worker still in
 * the goal's wind-down (ST3c fix 1, RV-L6). A paused goal's proposals wait for its butler.
 */
export const GOAL_ENDED_PROPOSAL_REMARK =
  "its goal ended before its butler judged it";

/**
 * A constraint write this store declined, in words the caller can act on.
 *
 * - `conflict` — an `operation_id` reused with different input;
 * - `stale` — the caller's attempt or round no longer holds write authority;
 * - `unknown` — no such constraint this caller can act on;
 * - `wrong_state` — the constraint is not in the state the move needs;
 * - `policy` — the butler tried to approve a policy constraint;
 * - `evidence` — a behavioural proposal with no citation, or one naming an observation
 *   this target does not hold or another goal recorded, or a request none of this
 *   target's observations stored;
 * - `unknown_path` — the node path names no node (`nearest` lists the closest);
 * - `invalid` — anything else about the input.
 */
export class ConstraintWriteRefused extends Schema.TaggedError<ConstraintWriteRefused>()(
  "ConstraintWriteRefused",
  {
    reason: Schema.Literals([
      "conflict",
      "stale",
      "unknown",
      "wrong_state",
      "policy",
      "evidence",
      "unknown_path",
      "invalid",
    ]),
    constraintId: Schema.String,
    detail: Schema.String,
    nearest: Schema.Array(Schema.String),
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

/** What a running attempt is told of one changed constraint. */
export type ConstraintNoticeKind = NoticeKind;

/** One running attempt to tell, and what. */
export type ConstraintNotice = Notice;

/** What a write that changed what agents are given answers. */
export interface ConstraintChange {
  readonly id: string;
  readonly revision: number;
  /** The constraint as it reads after the write (for a retirement: as it read). */
  readonly constraint: GivenConstraint;
  /** The attempts running where it reached or reaches. */
  readonly notices: readonly ConstraintNotice[];
}

/** What {@link ConstraintChange} is for a save: `written` false when it was said already. */
export interface ConstraintSaved extends ConstraintChange {
  readonly written: boolean;
}

/** What a worker's system prompt is built from. */
export interface IntentConstraints {
  readonly revision: number;
  /** The approved constraints that reach the intent, the whole target's first. */
  readonly given: readonly GivenConstraint[];
  /** How many approved constraints sit on nodes strictly below the intent's. */
  readonly below: number;
}

/** A worker's proposal as its goal's butler reads it. */
export interface PendingConstraint extends GivenConstraint {
  readonly why: string | null;
  readonly intentId: string | null;
  readonly attemptId: string | null;
  readonly evidence: readonly ConstraintEvidence[];
}

/** What the butler's inbox is built from. */
export interface ButlerConstraints {
  /** The proposals of this goal's workers that nobody has judged, oldest first. */
  readonly pending: readonly PendingConstraint[];
  /** Every approved constraint of the target, in tree order. */
  readonly approved: readonly GivenConstraint[];
  /** For each running attempt of the goal: the ids of the constraints that reach it. */
  readonly running: readonly {
    readonly attemptId: string;
    readonly intentId: string;
    readonly given: readonly string[];
  }[];
}

interface BlockedOf {
  readonly intentId: string;
  readonly question: string;
}

/** A retired constraint, with the intents of one goal that ended blocked by it. */
export interface RetiredConstraint {
  readonly constraintId: string;
  readonly rule: string;
  /** The node it sat on; null for the whole target. */
  readonly nodePath: string | null;
  readonly intents: readonly BlockedOf[];
}

/** What `read_constraints` answers. */
export interface ConstraintsRead {
  /** The node the path named; null when none was given. */
  readonly node: string | null;
  /** On the node and above it, the whole target included — or, with no path, all of them. */
  readonly applying: readonly GivenConstraint[];
  /** On nodes strictly below it. */
  readonly below: readonly GivenConstraint[];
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
            reason: "a constraint could not be read or written",
            cause: error,
          });

const hashOf = (value: unknown): string =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");

/** A proposal's id, derived from who proposed it and its operation id, so a retry names it. */
export const derivedConstraintId = (
  callerScope: string,
  operationId: string,
): string =>
  `con_${new Bun.CryptoHasher("sha256")
    .update(`${callerScope}:constraint:${operationId}`)
    .digest("hex")
    .slice(0, 16)}`;

const isKind = Schema.is(Schema.Literals(["behavioural", "policy"]));
const isStatus = Schema.is(
  Schema.Literals([
    "pending",
    "operator_review",
    "approved",
    "rejected",
    "retired",
  ]),
);

const ConstraintRow = Schema.Struct({
  id: Schema.String,
  node_id: Schema.NullOr(Schema.String),
  kind: Schema.String,
  rule: Schema.String,
  why: Schema.NullOr(Schema.String),
  status: Schema.String,
  goal_id: Schema.NullOr(Schema.String),
  intent_id: Schema.NullOr(Schema.String),
  attempt_id: Schema.NullOr(Schema.String),
  remark: Schema.NullOr(Schema.String),
  /** Who sent one waiting for the operator (0045): its butler, or its goal's end. */
  sent_by: Schema.NullOr(Schema.Literals(["butler", "goal_end"])),
  duplicate_of: Schema.NullOr(Schema.String),
  decided_by: Schema.NullOr(Schema.String),
  created_at: Schema.Finite,
  decided_at: Schema.NullOr(Schema.Finite),
  edited_at: Schema.NullOr(Schema.Finite),
  goal_session_id: Schema.NullOr(Schema.String),
  operator_words: Schema.NullOr(Schema.String),
  goal_title: Schema.NullOr(Schema.String),
});
type ConstraintRow = typeof ConstraintRow.Type;

const givenOf = (reach: Reach, row: ConstraintRow): GivenConstraint => ({
  id: row.id,
  kind: isKind(row.kind) ? row.kind : "behavioural",
  rule: row.rule,
  nodePath: reach.pathOf(row.node_id),
});

/** Tree order, the whole target first; within a node, the order they were approved in. */
const inTreeOrder =
  (reach: Reach) =>
  (a: ConstraintRow, b: ConstraintRow): number =>
    reach.rankOf(a.node_id) - reach.rankOf(b.node_id) ||
    (a.decided_at ?? a.created_at) - (b.decided_at ?? b.created_at) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const makeConstraintOperations = Effect.fnUntraced(function* (deps: {
  readonly appendEvent: AppendEvent;
  readonly surface: Pick<
    SurfaceOperations,
    "surfaceNodeOrder" | "resolveSurfaceNodes" | "releaseNode"
  >;
  /** Writes down what was decided for the operator (round yolo1), in this transaction. */
  readonly recordDecision: YoloOperations["recordDecision"];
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

  const refused = (
    reason: ConstraintWriteRefused["reason"],
    constraintId: string,
    detail: string,
    nearest: readonly string[] = [],
  ) => new ConstraintWriteRefused({ reason, constraintId, detail, nearest });

  const loadReach = (targetId: string) =>
    inTx(deps.surface.surfaceNodeOrder(targetId)).pipe(Effect.map(reachOf));

  // Ids are random, so two saved in one millisecond keep the order they were saved in.
  const selectByStatus = SqlSchema.findAll({
    Request: Schema.Struct({ targetId: Schema.String, status: Schema.String }),
    Result: ConstraintRow,
    execute: ({ targetId, status }) =>
      sql`SELECT id, node_id, kind, rule, why, status, goal_id, intent_id, attempt_id,
                 remark, sent_by, duplicate_of, decided_by, created_at, decided_at, edited_at,
                 goal_session_id, operator_words,
                 (SELECT title FROM goals WHERE goals.id = constraints.goal_id) AS goal_title
            FROM constraints
           WHERE target_id = ${targetId} AND status = ${status}
           ORDER BY created_at, rowid`,
  });

  const selectOne = SqlSchema.findOneOption({
    Request: Schema.Struct({ targetId: Schema.String, id: Schema.String }),
    Result: ConstraintRow,
    execute: ({ targetId, id }) =>
      sql`SELECT id, node_id, kind, rule, why, status, goal_id, intent_id, attempt_id,
                 remark, sent_by, duplicate_of, decided_by, created_at, decided_at, edited_at,
                 goal_session_id, operator_words,
                 (SELECT title FROM goals WHERE goals.id = constraints.goal_id) AS goal_title
            FROM constraints WHERE id = ${id} AND target_id = ${targetId}`,
  });

  const selectEvidence = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      constraint_id: Schema.String,
      kind: Schema.String,
      ref: Schema.String,
      goal_id: Schema.NullOr(Schema.String),
      intent_id: Schema.NullOr(Schema.String),
    }),
    execute: (targetId) =>
      sql`SELECT e.constraint_id AS constraint_id, e.kind AS kind, e.ref AS ref,
                 i.goal_id AS goal_id, o.intent_id AS intent_id
            FROM constraint_evidence AS e
            JOIN constraints AS c ON c.id = e.constraint_id
            LEFT JOIN counted_observations AS o
              ON e.kind = 'observation' AND o.id = e.ref
            LEFT JOIN intents AS i ON i.id = o.intent_id
           WHERE c.target_id = ${targetId}
           ORDER BY e.constraint_id, e.position`,
  });

  /** Every constraint's citations on a target, by constraint id. */
  const evidenceOf = (targetId: string) =>
    inTx(selectEvidence(targetId)).pipe(
      Effect.map((rows) => {
        const by = new Map<string, ConstraintEvidence[]>();
        for (const row of rows) {
          const list = by.get(row.constraint_id) ?? [];
          list.push({
            kind: row.kind === "observation" ? "observation" : "request",
            ref: row.ref,
            ...(row.goal_id === null || row.intent_id === null
              ? {}
              : { goalId: row.goal_id, intentId: row.intent_id }),
          });
          by.set(row.constraint_id, list);
        }
        return by;
      }),
    );

  const selectRevision = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ revision: Schema.Int }),
    execute: (targetId) =>
      sql`SELECT revision FROM constraint_revisions WHERE target_id = ${targetId}`,
  });

  /** The target's constraint revision; 0 before its first approved constraint. */
  const constraintsRevision = (targetId: string) =>
    query(selectRevision(targetId)).pipe(
      Effect.map((row) => (Option.isSome(row) ? row.value.revision : 0)),
    );

  /** Moves the target's revision by one. In the caller's transaction. */
  const bumpRevision = (targetId: string) =>
    inTx(
      sql<{
        revision: number;
      }>`INSERT INTO constraint_revisions (target_id, revision)
          VALUES (${targetId}, 1)
          ON CONFLICT (target_id) DO UPDATE SET revision = revision + 1
          RETURNING revision`,
    ).pipe(Effect.map((rows) => Number(rows[0]?.revision ?? 1)));

  const selectIntentNodes = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ node_id: Schema.String }),
    execute: (intentId) =>
      sql`SELECT node_id FROM intent_nodes WHERE intent_id = ${intentId}
           ORDER BY position`,
  });

  const runningAttempts = (targetId: string) =>
    inTx(selectRunningAttemptRows(sql, targetId)).pipe(
      Effect.map(runningAttemptsOf),
    );

  /** Who to tell of one change ({@link noticesAmong}), among the target's running attempts. */
  const noticesFor = Effect.fnUntraced(function* (
    targetId: string,
    reach: Reach,
    before: { readonly nodeId: string | null } | undefined,
    after: { readonly nodeId: string | null } | undefined,
    reworded: boolean,
  ) {
    return noticesAmong(
      reach,
      yield* runningAttempts(targetId),
      before,
      after,
      reworded,
    );
  });

  /* ── What agents read ──────────────────────────────────────────────────── */

  /** Every approved constraint of a target, in tree order, the whole target's first. */
  const approvedConstraints = Effect.fn("ConstraintStore.approvedConstraints")(
    function* (targetId: string) {
      return yield* transaction(
        Effect.gen(function* () {
          const reach = yield* loadReach(targetId);
          const rows = yield* inTx(
            selectByStatus({ targetId, status: "approved" }),
          );
          return [...rows]
            .sort(inTreeOrder(reach))
            .map((row) => givenOf(reach, row));
        }),
      );
    },
  );

  /**
   * What reaches one intent now: the approved constraints on its nodes' chains and on the
   * whole target, each once, and how many more sit below its nodes. One read transaction,
   * so the revision and the set it names agree.
   */
  const constraintsForIntent = Effect.fn(
    "ConstraintStore.constraintsForIntent",
  )(function* (targetId: string, intentId: string) {
    return yield* transaction(
      Effect.gen(function* () {
        const revision = yield* constraintsRevision(targetId);
        const reach = yield* loadReach(targetId);
        const nodes = (yield* inTx(selectIntentNodes(intentId))).map(
          (row) => row.node_id,
        );
        const rows = [
          ...(yield* inTx(selectByStatus({ targetId, status: "approved" }))),
        ].sort(inTreeOrder(reach));
        return {
          revision,
          given: rows
            .filter((row) => reaches(reach, row.node_id, nodes))
            .map((row) => givenOf(reach, row)),
          // One on a node the intent also names is given, not counted as below.
          below: rows.filter(
            (row) =>
              !reaches(reach, row.node_id, nodes) &&
              sitsBelow(reach, row.node_id, nodes),
          ).length,
        } satisfies IntentConstraints;
      }),
    );
  });

  /**
   * `read_constraints`: the approved constraints on one node and above it, and those below
   * it; with no path, all of them. A path that names no node is refused with the nearest.
   */
  const readConstraints = Effect.fn("ConstraintStore.readConstraints")(
    function* (targetId: string, path?: string) {
      return yield* transaction(
        Effect.gen(function* () {
          const reach = yield* loadReach(targetId);
          const rows = [
            ...(yield* inTx(selectByStatus({ targetId, status: "approved" }))),
          ].sort(inTreeOrder(reach));
          if (path === undefined || path.trim() === "")
            return {
              node: null,
              applying: rows.map((row) => givenOf(reach, row)),
              below: [],
            } satisfies ConstraintsRead;
          // One path, one node: a path that names none is refused with the nearest.
          const named = yield* deps.surface.resolveSurfaceNodes(targetId, [
            path,
          ]);
          const nodes = named.map((node) => node.nodeId);
          return {
            node: named[0]?.path ?? null,
            applying: rows
              .filter((row) => reaches(reach, row.node_id, nodes))
              .map((row) => givenOf(reach, row)),
            below: rows
              .filter((row) => sitsBelow(reach, row.node_id, nodes))
              .map((row) => givenOf(reach, row)),
          } satisfies ConstraintsRead;
        }),
      );
    },
  );

  /** What the butler of one goal reads ({@link ButlerConstraints}). */
  const constraintsForButler = Effect.fn(
    "ConstraintStore.constraintsForButler",
  )(function* (targetId: string, goalId: string) {
    return yield* transaction(
      Effect.gen(function* () {
        const reach = yield* loadReach(targetId);
        const evidence = yield* evidenceOf(targetId);
        const approved = [
          ...(yield* inTx(selectByStatus({ targetId, status: "approved" }))),
        ].sort(inTreeOrder(reach));
        // In YOLO mode (round yolo1) what a butler sent to the operator is a butler's again.
        const inYolo =
          (yield* inTx(
            sql<{ id: string }>`SELECT id FROM goals WHERE id = ${goalId}
                  AND ${sql.literal(inYoloSql("goals.id"))}`,
          )).length > 0;
        const pending = [
          ...(yield* inTx(selectByStatus({ targetId, status: "pending" }))),
          ...(inYolo
            ? yield* inTx(
                selectByStatus({ targetId, status: "operator_review" }),
              )
            : []),
        ]
          .filter((row) => row.goal_id === goalId)
          .sort((a, b) => a.created_at - b.created_at);
        const running = (yield* runningAttempts(targetId)).filter(
          (attempt) => attempt.goalId === goalId,
        );
        return {
          pending: pending.map((row) => ({
            ...givenOf(reach, row),
            why: row.why,
            intentId: row.intent_id,
            attemptId: row.attempt_id,
            evidence: evidence.get(row.id) ?? [],
          })),
          approved: approved.map((row) => givenOf(reach, row)),
          running: running.map((attempt) => ({
            attemptId: attempt.attemptId,
            intentId: attempt.intentId,
            given: approved
              .filter((row) => reaches(reach, row.node_id, attempt.nodes))
              .map((row) => row.id),
          })),
        } satisfies ButlerConstraints;
      }),
    );
  });

  /* ── What an attempt was given ─────────────────────────────────────────── */

  /**
   * Stamps a new attempt with the constraints its system prompt was built with. In the
   * transaction that inserts the attempt.
   */
  const writeAttemptConstraints = Effect.fnUntraced(function* (
    attemptId: string,
    given: {
      readonly revision: number;
      readonly constraints: readonly GivenConstraint[];
    },
  ) {
    yield* inTx(
      sql`UPDATE attempts SET constraints_revision = ${given.revision}
           WHERE id = ${attemptId}`,
    );
    for (const [position, each] of given.constraints.entries()) {
      yield* inTx(sql`INSERT OR IGNORE INTO attempt_constraints
            (attempt_id, constraint_id, position, kind, rule, node_path)
          VALUES (${attemptId}, ${each.id}, ${position}, ${each.kind}, ${each.rule},
                  ${each.nodePath})`);
    }
  });

  const selectAttemptConstraints = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      constraint_id: Schema.String,
      kind: Schema.String,
      rule: Schema.String,
      node_path: Schema.NullOr(Schema.String),
      gone: Schema.Int,
    }),
    execute: (attemptId) =>
      sql`SELECT given.constraint_id AS constraint_id, given.kind AS kind,
                 given.rule AS rule, given.node_path AS node_path,
                 NOT EXISTS (SELECT 1 FROM constraints
                              WHERE constraints.id = given.constraint_id) AS gone
            FROM attempt_constraints AS given
           WHERE given.attempt_id = ${attemptId}
           ORDER BY given.position`,
  });

  /**
   * What one attempt's system prompt holds, and what reaches its intent now. `prompt` is the
   * copy made when it started without the constraints deleted since, which are told to no
   * agent — so the difference between it and `now` never names one, and a reopened
   * session's next attempt is stamped with it.
   */
  const constraintsForAttempt = Effect.fn(
    "ConstraintStore.constraintsForAttempt",
  )(function* (targetId: string, attemptId: string, intentId: string) {
    const rows = yield* query(selectAttemptConstraints(attemptId));
    const asGiven = (row: (typeof rows)[number]): GivenConstraint => ({
      id: row.constraint_id,
      kind: isKind(row.kind) ? row.kind : "behavioural",
      rule: row.rule,
      nodePath: row.node_path,
    });
    const now = yield* constraintsForIntent(targetId, intentId);
    return {
      prompt: rows.filter((row) => row.gone === 0).map(asGiven),
      now,
    };
  });

  /* ── The page ──────────────────────────────────────────────────────────── */

  const selectProposers = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      id: Schema.String,
      goal_title: Schema.NullOr(Schema.String),
      intent_question: Schema.NullOr(Schema.String),
      attempt_number: Schema.NullOr(Schema.Int),
      harness_instance_id: Schema.NullOr(Schema.String),
      model_id: Schema.NullOr(Schema.String),
    }),
    execute: (targetId) =>
      sql`SELECT c.id AS id, g.title AS goal_title, i.question AS intent_question,
                 CASE WHEN a.id IS NULL THEN NULL ELSE (
                   SELECT COUNT(*) FROM attempts AS earlier
                    WHERE earlier.intent_id = a.intent_id
                      AND (earlier.started_at < a.started_at
                           OR (earlier.started_at = a.started_at AND earlier.id <= a.id)))
                 END AS attempt_number,
                 a.harness_instance_id AS harness_instance_id, a.model_id AS model_id
            FROM constraints AS c
            LEFT JOIN goals AS g ON g.id = c.goal_id
            LEFT JOIN intents AS i ON i.id = c.intent_id
            LEFT JOIN attempts AS a ON a.id = c.attempt_id
           WHERE c.target_id = ${targetId} AND c.created_by = 'worker'
             AND c.status IN ('approved', 'operator_review')`,
  });

  const selectBlocked = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      constraint_id: Schema.String,
      intent_id: Schema.String,
      question: Schema.String,
      goal_id: Schema.String,
      goal_title: Schema.String,
    }),
    execute: (targetId) =>
      sql`SELECT a.end_constraint_id AS constraint_id, i.id AS intent_id,
                 i.question AS question, g.id AS goal_id, g.title AS goal_title
            FROM attempts AS a
            JOIN intents AS i ON i.id = a.intent_id
            JOIN goals AS g ON g.id = i.goal_id
           WHERE a.target_id = ${targetId} AND a.end_constraint_id IS NOT NULL
             AND NOT ${sql.literal(REFUSED_ATTEMPT_SQL("a.id"))}
           GROUP BY a.end_constraint_id, i.id
           ORDER BY MIN(a.end_at), i.id`,
  });

  /** The intents each constraint of a target blocked, by constraint id. */
  const blockedBy = (targetId: string) =>
    inTx(selectBlocked(targetId)).pipe(
      Effect.map((rows) => {
        const by = new Map<string, BlockedIntent[]>();
        for (const row of rows) {
          const list = by.get(row.constraint_id) ?? [];
          list.push({
            intentId: row.intent_id,
            question: row.question,
            goalId: row.goal_id,
            goalTitle: row.goal_title,
          });
          by.set(row.constraint_id, list);
        }
        return by;
      }),
    );

  const selectRetired = SqlSchema.findAll({
    Request: Schema.Struct({ goalId: Schema.String, from: Schema.Finite }),
    Result: Schema.Struct({
      id: Schema.String,
      target_id: Schema.String,
      node_id: Schema.NullOr(Schema.String),
      node_path: Schema.NullOr(Schema.String),
      rule: Schema.String,
      intent_id: Schema.String,
      question: Schema.String,
    }),
    execute: ({ goalId, from }) =>
      sql`SELECT c.id AS id, c.target_id AS target_id, c.node_id AS node_id,
                 c.node_path AS node_path,
                 c.rule AS rule, i.id AS intent_id, i.question AS question
            FROM constraints AS c
            JOIN attempts AS a ON a.end_constraint_id = c.id
            JOIN intents AS i ON i.id = a.intent_id
           WHERE i.goal_id = ${goalId} AND c.status = 'retired'
             AND c.retired_at >= ${from}
             AND NOT ${sql.literal(REFUSED_ATTEMPT_SQL("a.id"))}
           GROUP BY c.id, i.id
           ORDER BY c.retired_at, c.id, MIN(a.end_at), i.id`,
  });

  /**
   * The constraints retired since `from` that intents of one goal ended blocked by, each
   * with those intents: what the goal's next round is told may be explored again. A
   * retired constraint that blocked nothing of the goal is not here, and a deleted one is
   * never anywhere — its row is gone.
   */
  const constraintsRetiredSince = Effect.fn(
    "ConstraintStore.constraintsRetiredSince",
  )(function* (goalId: string, from: number) {
    return yield* transaction(
      Effect.gen(function* () {
        const rows = yield* inTx(selectRetired({ goalId, from }));
        const first = rows[0];
        if (first === undefined) return [] as readonly RetiredConstraint[];
        const reach = yield* loadReach(first.target_id);
        const by = new Map<
          string,
          RetiredConstraint & { intents: BlockedOf[] }
        >();
        for (const row of rows) {
          const entry = by.get(row.id) ?? {
            constraintId: row.id,
            rule: row.rule,
            // A node pruned since keeps its path on the row (ST3c, L5).
            nodePath: row.node_path ?? reach.pathOf(row.node_id),
            intents: [],
          };
          entry.intents.push({
            intentId: row.intent_id,
            question: row.question,
          });
          by.set(row.id, entry);
        }
        return [...by.values()] as readonly RetiredConstraint[];
      }),
    );
  });

  /** What the Constraints view lists ({@link ConstraintsView}). */
  const constraintsView = Effect.fn("ConstraintStore.constraintsView")(
    function* (targetId: string) {
      return yield* transaction(
        Effect.gen(function* () {
          const revision = yield* constraintsRevision(targetId);
          const reach = yield* loadReach(targetId);
          const evidence = yield* evidenceOf(targetId);
          const blocked = yield* blockedBy(targetId);
          const running = yield* runningAttempts(targetId);
          const proposers = new Map(
            (yield* inTx(selectProposers(targetId))).map((row) => [
              row.id,
              row,
            ]),
          );
          const approved = [
            ...(yield* inTx(selectByStatus({ targetId, status: "approved" }))),
          ].sort(inTreeOrder(reach));
          const waiting = yield* inTx(
            selectByStatus({ targetId, status: "operator_review" }),
          );
          const withButler = (yield* inTx(
            selectByStatus({ targetId, status: "pending" }),
          )).length;
          const approvedById = new Map(approved.map((row) => [row.id, row]));
          const viewOf = (row: ConstraintRow): ConstraintView => {
            const proposer = proposers.get(row.id);
            const duplicate =
              row.duplicate_of === null
                ? undefined
                : approvedById.get(row.duplicate_of);
            return {
              id: row.id,
              kind: isKind(row.kind) ? row.kind : "behavioural",
              status:
                row.status === "approved" ? "approved" : "operator_review",
              rule: row.rule,
              why: row.why,
              nodePath: reach.pathOf(row.node_id),
              proposer:
                proposer === undefined
                  ? null
                  : {
                      goalId: row.goal_id,
                      goalTitle: proposer.goal_title,
                      intentId: row.intent_id,
                      intentQuestion: proposer.intent_question,
                      attemptId: row.attempt_id,
                      attemptNumber: proposer.attempt_number,
                      harness: proposer.harness_instance_id,
                      model: proposer.model_id,
                    },
              ...fromChatOf(row),
              evidence: evidence.get(row.id) ?? [],
              remark: row.remark,
              sentBy: row.sent_by,
              duplicateOf:
                duplicate === undefined
                  ? null
                  : {
                      id: duplicate.id,
                      rule: duplicate.rule,
                      nodePath: reach.pathOf(duplicate.node_id),
                      decidedBy:
                        duplicate.decided_by === "butler"
                          ? "butler"
                          : duplicate.decided_by === "operator"
                            ? "operator"
                            : null,
                      decidedAt: duplicate.decided_at,
                    },
              decidedBy:
                row.status !== "approved"
                  ? null
                  : row.decided_by === "butler"
                    ? "butler"
                    : "operator",
              decidedAt: row.status === "approved" ? row.decided_at : null,
              createdAt: row.created_at,
              editedAt: row.edited_at,
              blocked: blocked.get(row.id) ?? [],
              runningReached: running.filter((attempt) =>
                reaches(reach, row.node_id, attempt.nodes),
              ).length,
            };
          };
          const groups: {
            nodePath: string | null;
            constraints: ConstraintView[];
          }[] = [];
          for (const row of approved) {
            const view = viewOf(row);
            const last = groups.at(-1);
            if (last !== undefined && last.nodePath === view.nodePath)
              last.constraints.push(view);
            else groups.push({ nodePath: view.nodePath, constraints: [view] });
          }
          return {
            targetId,
            revision,
            waiting: waiting.map(viewOf),
            approved: groups,
            withButler,
            nodePaths: reach.order.map((node) => node.path),
          } satisfies ConstraintsView;
        }),
      );
    },
  );

  /**
   * Every constraint of a target by id, whatever its status, with its rule as it reads now:
   * what names the constraint an attempt's end cited. One that is not in it was deleted.
   */
  const constraintRules = (targetId: string) =>
    query(
      sql<{ id: string; rule: string }>`SELECT id, rule FROM constraints
          WHERE target_id = ${targetId}`,
    ).pipe(
      Effect.map((rows) => new Map(rows.map((row) => [row.id, row.rule]))),
    );

  /**
   * The constraints that wait for the operator, longest wait first (round needsyou). Not
   * those of a goal in YOLO mode (round yolo1): its butler decides them.
   */
  const waitingConstraints = (targetId: string) =>
    query(
      sql<{ id: string; created_at: number }>`
        SELECT id, created_at FROM constraints
          WHERE target_id = ${targetId} AND status = 'operator_review'
            AND NOT (goal_id IS NOT NULL AND ${sql.literal(inYoloSql("constraints.goal_id"))})
          ORDER BY created_at, id`,
    ).pipe(
      Effect.map((rows) =>
        rows.map((row) => ({ id: row.id, since: Number(row.created_at) })),
      ),
    );

  /** How many wait: {@link waitingConstraints}' number. */
  const waitingConstraintCount = (targetId: string) =>
    Effect.map(waitingConstraints(targetId), (waiting) => waiting.length);

  /* ── Writes ────────────────────────────────────────────────────────────── */

  /** The node a path names, as an id; null for the whole target. In the caller's transaction. */
  const nodeOf = (
    targetId: string,
    constraintId: string,
    path: string | null,
  ) =>
    Effect.gen(function* () {
      if (path === null || path.trim() === "") return null;
      const named = yield* deps.surface
        .resolveSurfaceNodes(targetId, [path])
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SurfaceRefused"
              ? refused(
                  "unknown_path",
                  constraintId,
                  `${error.detail} To put the constraint on the whole target, leave the node out. Nothing was saved.`,
                  error.nearest,
                )
              : dbFailure("transaction")(error),
          ),
        );
      return named[0]?.nodeId ?? null;
    });

  /** A constraint in one of `states`, or the refusal that says where it stands. */
  const constraintIn = (
    targetId: string,
    id: string,
    states: readonly ConstraintStatus[],
    move: string,
  ) =>
    Effect.gen(function* () {
      const found = yield* inTx(selectOne({ targetId, id }));
      if (
        Option.isNone(found) ||
        found.value.status === "rejected" ||
        found.value.status === "retired"
      )
        return yield* refused(
          "unknown",
          id,
          `no constraint ${id} is on this target: it was never saved, or it was rejected, retired or deleted. Nothing was changed.`,
        );
      const status = isStatus(found.value.status)
        ? found.value.status
        : "pending";
      if (!states.includes(status))
        return yield* refused(
          "wrong_state",
          id,
          status === "approved"
            ? `constraint ${id} is already approved, so there is nothing to ${move}. Nothing was changed.`
            : status === "pending"
              ? `constraint ${id} is still with its goal's butler, so there is nothing to ${move} yet. Nothing was changed.`
              : `constraint ${id} is waiting for the operator, so there is nothing to ${move}: approve or reject it first. Nothing was changed.`,
        );
      return found.value;
    });

  const selectReceipt = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ request_hash: Schema.String }),
    execute: (key) =>
      sql`SELECT request_hash FROM command_receipts WHERE key = ${key}`,
  });

  const writeReceipt = (
    key: string,
    callerScope: string,
    operation: string,
    operationId: string,
    requestHash: string,
    result: unknown,
    at: number,
  ) =>
    inTx(sql`INSERT INTO command_receipts (
          key, caller_scope, operation, operation_id, request_hash, result, created_at
        ) VALUES (
          ${key}, ${callerScope}, ${operation}, ${operationId}, ${requestHash},
          ${JSON.stringify(result)}, ${at}
        )`);

  const statusNow = (id: string) =>
    inTx(
      sql<{ status: string }>`SELECT status FROM constraints WHERE id = ${id}`,
    ).pipe(
      Effect.map((rows): ConstraintStatus | "deleted" => {
        const status = rows[0]?.status;
        return status !== undefined && isStatus(status) ? status : "deleted";
      }),
    );

  const operatorEvent = (
    targetId: string,
    kind: string,
    operation: string,
    constraintId: string,
    payload: Record<string, unknown>,
    at: number,
    from?: ChatSave,
  ) =>
    inTx(
      deps.appendEvent({
        kind,
        targetId,
        callerScope: saveScope(targetId, from),
        intentId: null,
        attemptId: null,
        operation,
        operationId: null,
        subjectId: constraintId,
        payload: { constraintId, ...payload },
        recordedAt: at,
      }),
    );

  /**
   * A worker proposes a constraint: `pending`, for its goal's butler. A retry under the same
   * operation id answers the same constraint, in the state it is in now, and writes
   * nothing; the same id with other input is a conflict.
   */
  const proposeConstraint = Effect.fn("ConstraintStore.proposeConstraint")(
    function* (
      writer: {
        readonly targetId: string;
        readonly callerScope: string;
        readonly intentId: string;
        readonly attemptId: string;
        /** The write-authority epoch its credential was minted against. */
        readonly attemptFence: number;
      },
      input: {
        readonly operationId: string;
        readonly kind: ConstraintKind;
        readonly nodePath: string | null;
        readonly rule: string;
        readonly why: string;
        readonly evidence: readonly {
          readonly kind: "observation" | "request";
          readonly ref: string;
        }[];
      },
    ) {
      const key = `${writer.callerScope}:propose_constraint:${input.operationId}`;
      const requestHash = hashOf({ scope: writer.callerScope, input });
      const id = derivedConstraintId(writer.callerScope, input.operationId);
      return yield* transaction(
        Effect.gen(function* () {
          const prior = yield* inTx(selectReceipt(key));
          if (Option.isSome(prior)) {
            if (prior.value.request_hash !== requestHash)
              return yield* refused(
                "conflict",
                id,
                "this operation_id was already used with different input; use a new operation_id for a new constraint",
              );
            return { id, status: yield* statusNow(id), replayed: true };
          }
          // A proposal is a write: only a running attempt that still holds its fence and
          // has not ended makes one.
          const attempt = yield* inTx(
            sql<{
              status: string;
              write_fence: number;
              end_at: number | null;
            }>`SELECT status, write_fence, end_at FROM attempts
                WHERE id = ${writer.attemptId} AND target_id = ${writer.targetId}
                  AND intent_id = ${writer.intentId}`,
          );
          const held = attempt[0];
          if (
            held === undefined ||
            held.status !== "running" ||
            held.end_at !== null ||
            Number(held.write_fence) !== writer.attemptFence
          )
            return yield* refused(
              "stale",
              id,
              `attempt ${writer.attemptId} no longer holds write authority${held === undefined ? "" : held.end_at !== null ? ": it was ended with end_attempt" : held.status !== "running" ? `: it is ${held.status}` : ": this credential was superseded"}, so this constraint was NOT proposed`,
            );
          if (input.kind === "behavioural" && input.evidence.length === 0)
            return yield* refused(
              "evidence",
              id,
              "a behavioural constraint says how the target behaves, so it cites what showed that: at least one observation (observation_id) or stored request (caido_id) in evidence. Record what you saw with record_observation first if you have not. Nothing was saved.",
            );
          const goal = yield* inTx(
            sql<{
              goal_id: string | null;
              goal_status: string | null;
            }>`SELECT i.goal_id AS goal_id, g.status AS goal_status
                FROM intents AS i LEFT JOIN goals AS g ON g.id = i.goal_id
                WHERE i.id = ${writer.intentId}`,
          );
          const goalId = goal[0]?.goal_id ?? null;
          // A worker still in its ended goal's wind-down (ST3c fix 1, RV-L6): no butler of
          // that goal will judge it, so it goes to the operator as the goal's end sends one.
          const goalEnded =
            goalId !== null &&
            goal[0]?.goal_status !== "running" &&
            goal[0]?.goal_status !== "paused";
          // What it cites is its own goal's to cite (ST3c, L2): an observation of this goal,
          // and a request one of this target's observations stored. The first one that is
          // not is named.
          for (const each of input.evidence) {
            if (each.kind === "observation") {
              const source = yield* inTx(
                sql<{ goal_id: string | null }>`SELECT i.goal_id AS goal_id
                    FROM counted_observations AS o
                    JOIN intents AS i ON i.id = o.intent_id
                   WHERE o.id = ${each.ref} AND o.target_id = ${writer.targetId}`,
              );
              if (source.length === 0)
                return yield* refused(
                  "evidence",
                  id,
                  `no observation '${each.ref}' is recorded on this target. Name an observation id as record_observation returned it. Nothing was saved.`,
                );
              if (source[0]?.goal_id !== goalId)
                return yield* refused(
                  "evidence",
                  id,
                  `observation '${each.ref}' was recorded for another goal, and a proposal cites what this goal's workers saw. Cite an observation of your own goal, or record what you saw with record_observation first. Nothing was saved.`,
                );
            } else {
              const source = yield* inTx(
                sql<{ caido_id: string }>`SELECT r.caido_id AS caido_id
                    FROM observation_requests AS r
                    JOIN observations AS o ON o.id = r.observation_id
                   WHERE r.caido_id = ${each.ref} AND o.target_id = ${writer.targetId}
                   LIMIT 1`,
              );
              if (source.length === 0)
                return yield* refused(
                  "evidence",
                  id,
                  `no stored request '${each.ref}' is cited by any observation on this target. Record the observation that request showed, with the request in its requests, then cite either. Nothing was saved.`,
                );
            }
          }
          const nodeId = yield* nodeOf(writer.targetId, id, input.nodePath);
          const now = yield* Clock.currentTimeMillis;
          const status = goalEnded ? "operator_review" : "pending";
          yield* inTx(sql`INSERT INTO constraints (
                id, target_id, node_id, kind, rule, why, status, created_by, goal_id,
                intent_id, attempt_id, caller_scope, operation_id, created_at,
                remark, sent_by
              ) VALUES (
                ${id}, ${writer.targetId}, ${nodeId}, ${input.kind}, ${input.rule},
                ${input.why}, ${status}, 'worker', ${goalId}, ${writer.intentId},
                ${writer.attemptId}, ${writer.callerScope}, ${input.operationId}, ${now},
                ${goalEnded ? GOAL_ENDED_PROPOSAL_REMARK : null},
                ${goalEnded ? "goal_end" : null}
              )`);
          for (const [position, each] of input.evidence.entries()) {
            yield* inTx(sql`INSERT INTO constraint_evidence
                  (constraint_id, position, kind, ref)
                VALUES (${id}, ${position}, ${each.kind}, ${each.ref})`);
          }
          yield* writeReceipt(
            key,
            writer.callerScope,
            "propose_constraint",
            input.operationId,
            requestHash,
            { id },
            now,
          );
          yield* inTx(
            deps.appendEvent({
              kind: "constraint.proposed",
              targetId: writer.targetId,
              callerScope: writer.callerScope,
              intentId: writer.intentId,
              attemptId: writer.attemptId,
              operation: "propose_constraint",
              operationId: input.operationId,
              subjectId: id,
              payload: {
                constraintId: id,
                goalId,
                kind: input.kind,
                nodePath: input.nodePath,
                rule: input.rule,
                why: input.why,
                evidence: input.evidence,
              },
              recordedAt: now,
            }),
          );
          return { id, status, replayed: false };
        }),
      );
    },
  );

  /**
   * The one place a constraint becomes approved, in the caller's transaction: the row, the
   * revision, and who to tell.
   */
  const approveRow = Effect.fnUntraced(function* (
    targetId: string,
    row: ConstraintRow,
    by: "operator" | "butler",
    wording: { readonly rule: string; readonly why: string | null },
    remark: string | null,
    at: number,
  ) {
    yield* inTx(sql`UPDATE constraints
          SET status = 'approved', rule = ${wording.rule}, why = ${wording.why},
              decided_by = ${by}, decided_at = ${at},
              remark = COALESCE(${remark}, remark)
        WHERE id = ${row.id}`);
    const revision = yield* bumpRevision(targetId);
    const reach = yield* loadReach(targetId);
    const notices = yield* noticesFor(
      targetId,
      reach,
      undefined,
      { nodeId: row.node_id },
      false,
    );
    return {
      id: row.id,
      revision,
      constraint: givenOf(reach, { ...row, rule: wording.rule }),
      notices,
    } satisfies ConstraintChange;
  });

  /**
   * The butler judges one pending constraint of its goal: approves it, hands it to the
   * operator, or marks it a duplicate of an approved one (which hands it to the operator to
   * discard). It never approves a `policy`: only the operator does.
   *
   * **In YOLO mode** (round yolo1) it decides every one itself, a policy too: `approve` or
   * `reject`, each written down as decided for the operator. What a butler had sent to the
   * operator before is its again. Turned off while the round ran, a decision it could not
   * have made without it goes to the operator instead, with its reason as the remark.
   */
  const judgeConstraint = Effect.fn("ConstraintStore.judgeConstraint")(
    function* (
      judge: {
        readonly targetId: string;
        readonly callerScope: string;
        readonly goalId: string;
        readonly roundId: string;
        /** The round's fence when the butler's stage began. */
        readonly roundFence: number;
      },
      input: {
        readonly operationId: string;
        readonly constraintId: string;
        readonly decision: "approve" | "to_operator" | "duplicate" | "reject";
        readonly duplicateOf: string | null;
        readonly remark: string | null;
        /** From the tool a butler has in YOLO mode, which decides every constraint. */
        readonly inYolo?: boolean | undefined;
      },
    ) {
      const key = `${judge.callerScope}:judge_constraint:${input.operationId}`;
      const requestHash = hashOf({ scope: judge.callerScope, input });
      const id = input.constraintId;
      return yield* transaction(
        Effect.gen(function* () {
          const prior = yield* inTx(selectReceipt(key));
          if (Option.isSome(prior)) {
            if (prior.value.request_hash !== requestHash)
              return yield* refused(
                "conflict",
                id,
                "this operation_id was already used with different input; use a new operation_id for a new judgement",
              );
            return {
              id,
              status: yield* statusNow(id),
              replayed: true,
              change: undefined as ConstraintChange | undefined,
            };
          }
          // A judgement is a write: only the butler of a running round that still holds
          // its fence makes one.
          const round = yield* inTx(
            sql<{
              status: string;
              write_fence: number;
              yolo: number;
            }>`SELECT status, write_fence,
                  (COALESCE(json_extract(chain, '$.yolo'), 0) = 1
                   AND ${sql.literal(inYoloSql("planner_rounds.goal_id"))}) AS yolo
                FROM planner_rounds
                WHERE id = ${judge.roundId} AND goal_id = ${judge.goalId}
                  AND target_id = ${judge.targetId}`,
          );
          if (
            round[0]?.status !== "running" ||
            Number(round[0].write_fence) !== judge.roundFence
          )
            return yield* refused(
              "stale",
              id,
              `round ${judge.roundId} no longer holds write authority${round[0] === undefined ? "" : round[0].status !== "running" ? `: it is ${round[0].status}` : ": it was superseded"}, so nothing was judged`,
            );
          const inYolo = Number(round[0].yolo) === 1;
          const found = yield* inTx(
            selectOne({ targetId: judge.targetId, id }),
          );
          if (
            Option.isNone(found) ||
            (found.value.status !== "pending" &&
              !(inYolo && found.value.status === "operator_review")) ||
            found.value.goal_id !== judge.goalId
          )
            return yield* refused(
              "unknown",
              id,
              `no constraint ${id} waits for you: your inbox lists the pending constraints of this goal's workers by id, and one you already judged is no longer among them. Nothing was changed.`,
            );
          const row = found.value;
          const now = yield* Clock.currentTimeMillis;
          let change: ConstraintChange | undefined;
          let status: ConstraintStatus;
          const decision =
            !inYolo &&
            (input.decision === "reject" ||
              (input.decision === "approve" &&
                input.inYolo === true &&
                row.kind === "policy"))
              ? ("to_operator" as const)
              : input.decision;
          if (decision === "reject") {
            yield* inTx(sql`UPDATE constraints
                  SET status = 'rejected', reject_reason = ${input.remark},
                      decided_by = 'butler', decided_at = ${now}
                WHERE id = ${id}`);
            status = "rejected";
          } else if (decision === "approve") {
            if (row.kind === "policy" && !inYolo)
              return yield* refused(
                "policy",
                id,
                `constraint ${id} is a policy rule: it narrows what may be tested, and only the operator approves those. Send it on with decision "to_operator". Nothing was changed.`,
              );
            change = yield* approveRow(
              judge.targetId,
              row,
              "butler",
              { rule: row.rule, why: row.why },
              input.remark,
              now,
            );
            status = "approved";
          } else {
            if (decision === "duplicate") {
              const other =
                input.duplicateOf === null
                  ? Option.none<ConstraintRow>()
                  : yield* inTx(
                      selectOne({
                        targetId: judge.targetId,
                        id: input.duplicateOf,
                      }),
                    );
              if (Option.isNone(other) || other.value.status !== "approved")
                return yield* refused(
                  "invalid",
                  id,
                  `a duplicate names the approved constraint it repeats, in duplicate_of, by its id as your inbox lists it${input.duplicateOf === null ? "" : ` — '${input.duplicateOf}' is not an approved constraint of this target`}. Nothing was changed.`,
                );
            }
            yield* inTx(sql`UPDATE constraints
                  SET status = 'operator_review', remark = ${input.remark},
                      sent_by = 'butler',
                      duplicate_of = ${decision === "duplicate" ? input.duplicateOf : null}
                WHERE id = ${id}`);
            status = "operator_review";
          }
          yield* writeReceipt(
            key,
            judge.callerScope,
            "judge_constraint",
            input.operationId,
            requestHash,
            { id },
            now,
          );
          yield* inTx(
            deps.appendEvent({
              kind: "constraint.judged",
              targetId: judge.targetId,
              callerScope: judge.callerScope,
              intentId: null,
              attemptId: null,
              operation: "judge_constraint",
              operationId: input.operationId,
              subjectId: id,
              payload: {
                constraintId: id,
                goalId: judge.goalId,
                decision,
                duplicateOf: input.duplicateOf,
                remark: input.remark,
                rule: row.rule,
                ...(change === undefined ? {} : { revision: change.revision }),
              },
              recordedAt: now,
            }),
          );
          if (inYolo && (decision === "approve" || decision === "reject"))
            yield* inTx(
              deps.recordDecision({
                goalId: judge.goalId,
                targetId: judge.targetId,
                roundId: judge.roundId,
                agent: "butler",
                kind: "constraint",
                subjectId: id,
                intentId: row.intent_id,
                decision,
                reason: input.remark ?? "",
                callerScope: judge.callerScope,
                operationId: input.operationId,
                at: now,
              }),
            );
          return { id, status, replayed: false, change };
        }),
      );
    },
  );

  /**
   * The operator writes a constraint: approved on save. `from`: the goal agent saves it on
   * their word, and one an approved rule says there already, word for word, is not written
   * again — whatever its kind, which only a new rule could change.
   */
  const writeConstraint = Effect.fn("ConstraintStore.writeConstraint")(
    function* (
      targetId: string,
      draft: {
        readonly nodePath: string | null;
        readonly kind: ConstraintKind;
        readonly rule: string;
        readonly why: string | null;
      },
      from?: ChatSave,
    ) {
      const id = prefixed("con");
      return yield* transaction(
        Effect.gen(function* () {
          const nodeId = yield* nodeOf(targetId, id, draft.nodePath);
          if (from !== undefined) {
            const reach = yield* loadReach(targetId);
            const rows = yield* inTx(
              selectByStatus({ targetId, status: "approved" }),
            );
            const said = alreadySaid(
              reach,
              rows.map((row) => ({ ...row, text: row.rule })),
              draft.rule,
              nodeId,
            );
            if (said !== undefined)
              return {
                id: said.id,
                revision: yield* constraintsRevision(targetId),
                constraint: givenOf(reach, said),
                notices: [],
                written: false,
              } satisfies ConstraintSaved;
          }
          const now = yield* Clock.currentTimeMillis;
          yield* inTx(sql`INSERT INTO constraints (
                id, target_id, node_id, kind, rule, why, status, created_by,
                decided_by, created_at, decided_at, goal_id, goal_session_id,
                operator_words
              ) VALUES (
                ${id}, ${targetId}, ${nodeId}, ${draft.kind}, ${draft.rule},
                ${draft.why}, 'approved', 'operator', 'operator', ${now}, ${now},
                ${from?.goalId ?? null}, ${from?.goalSessionId ?? null},
                ${from?.words ?? null}
              )`);
          const revision = yield* bumpRevision(targetId);
          const reach = yield* loadReach(targetId);
          const constraint: GivenConstraint = {
            id,
            kind: draft.kind,
            rule: draft.rule,
            nodePath: reach.pathOf(nodeId),
          };
          const notices = yield* noticesFor(
            targetId,
            reach,
            undefined,
            { nodeId },
            false,
          );
          yield* operatorEvent(
            targetId,
            "constraint.written",
            "write_constraint",
            id,
            {
              ...constraint,
              why: draft.why,
              revision,
              ...(from === undefined ? {} : { words: from.words }),
            },
            now,
            from,
          );
          return {
            id,
            revision,
            constraint,
            notices,
            written: true,
          } satisfies ConstraintSaved;
        }),
      );
    },
  );

  /**
   * The operator approves one that waits for them, as proposed or in their own words — or one
   * a butler rejected for them in YOLO mode (round yolo1), which is how they overrule it.
   */
  const approveConstraint = Effect.fn("ConstraintStore.approveConstraint")(
    function* (
      targetId: string,
      id: string,
      edits: {
        readonly rule?: string | undefined;
        readonly why?: string | null | undefined;
      } = {},
    ) {
      return yield* transaction(
        Effect.gen(function* () {
          const rejected = yield* inTx(selectOne({ targetId, id }));
          let row =
            Option.isSome(rejected) &&
            rejected.value.status === "rejected" &&
            rejected.value.decided_by === "butler"
              ? rejected.value
              : yield* constraintIn(
                  targetId,
                  id,
                  ["operator_review"],
                  "approve",
                );
          // A rejected rule holds its node no longer: gone, the rule has no place to stand.
          if (row.status === "rejected" && row.node_id === null) {
            const place = (yield* inTx(
              sql<{
                node_path: string | null;
              }>`SELECT node_path FROM constraints
                    WHERE id = ${id}`,
            ))[0]?.node_path;
            if (place != null) {
              const nodeId = yield* nodeOf(targetId, id, place);
              yield* inTx(
                sql`UPDATE constraints SET node_id = ${nodeId}, node_path = NULL
                    WHERE id = ${id}`,
              );
              row = { ...row, node_id: nodeId };
            }
          }
          const now = yield* Clock.currentTimeMillis;
          const wording = {
            rule: edits.rule ?? row.rule,
            why: edits.why === undefined ? row.why : edits.why,
          };
          const change = yield* approveRow(
            targetId,
            row,
            "operator",
            wording,
            null,
            now,
          );
          yield* operatorEvent(
            targetId,
            "constraint.approved",
            "approve_constraint",
            id,
            {
              ...change.constraint,
              revision: change.revision,
              ...(wording.rule === row.rule ? {} : { proposedRule: row.rule }),
            },
            now,
          );
          return change;
        }),
      );
    },
  );

  /**
   * The operator rejects one that waits for them, with a reason. The revision does not move:
   * no agent was ever given it.
   */
  const rejectConstraint = Effect.fn("ConstraintStore.rejectConstraint")(
    function* (targetId: string, id: string, reason: string) {
      return yield* transaction(
        Effect.gen(function* () {
          const row = yield* constraintIn(
            targetId,
            id,
            ["operator_review"],
            "reject",
          );
          const now = yield* Clock.currentTimeMillis;
          yield* inTx(sql`UPDATE constraints
                SET status = 'rejected', reject_reason = ${reason}, decided_by = 'operator',
                    decided_at = ${now}
              WHERE id = ${id}`);
          // Only a live rule holds its node (ST3c, L5).
          yield* deps.surface.releaseNode(row.node_id);
          yield* operatorEvent(
            targetId,
            "constraint.rejected",
            "reject_constraint",
            id,
            { rule: row.rule, kind: row.kind, reason },
            now,
          );
          return { id };
        }),
      );
    },
  );

  /**
   * Changes an approved rule's wording. A new rule is a new revision and is told where it
   * reaches; a new *why* alone is neither (ST3c, N1): no agent is given the why. The same
   * wording is no change.
   */
  const editConstraint = Effect.fn("ConstraintStore.editConstraint")(function* (
    targetId: string,
    id: string,
    wording: {
      readonly rule: string;
      readonly why?: string | null | undefined;
    },
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const row = yield* constraintIn(targetId, id, ["approved"], "edit");
        const why = wording.why === undefined ? row.why : wording.why;
        const reach = yield* loadReach(targetId);
        const reworded = wording.rule !== row.rule;
        if (!reworded && why === row.why)
          return {
            id,
            revision: yield* constraintsRevision(targetId),
            constraint: givenOf(reach, row),
            notices: [],
          } satisfies ConstraintChange;
        const now = yield* Clock.currentTimeMillis;
        yield* inTx(sql`UPDATE constraints
                SET rule = ${wording.rule}, why = ${why}, edited_at = ${now}
              WHERE id = ${id}`);
        const revision = reworded
          ? yield* bumpRevision(targetId)
          : yield* constraintsRevision(targetId);
        const constraint = givenOf(reach, { ...row, rule: wording.rule });
        const at = { nodeId: row.node_id };
        const notices = reworded
          ? yield* noticesFor(targetId, reach, at, at, true)
          : [];
        yield* operatorEvent(
          targetId,
          "constraint.edited",
          "edit_constraint",
          id,
          { ...constraint, why, previousRule: row.rule, revision },
          now,
        );
        return { id, revision, constraint, notices } satisfies ConstraintChange;
      }),
    );
  });

  /**
   * Moves an approved rule to another node, or to the whole target. A new revision: the
   * workers it reaches now are told it applies, those it no longer reaches that it does not.
   */
  const moveConstraint = Effect.fn("ConstraintStore.moveConstraint")(function* (
    targetId: string,
    id: string,
    nodePath: string | null,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const row = yield* constraintIn(targetId, id, ["approved"], "move");
        const nodeId = yield* nodeOf(targetId, id, nodePath);
        const reach = yield* loadReach(targetId);
        if (nodeId === row.node_id)
          return {
            id,
            revision: yield* constraintsRevision(targetId),
            constraint: givenOf(reach, row),
            notices: [],
          } satisfies ConstraintChange;
        const now = yield* Clock.currentTimeMillis;
        yield* inTx(sql`UPDATE constraints
                SET node_id = ${nodeId}, edited_at = ${now} WHERE id = ${id}`);
        const revision = yield* bumpRevision(targetId);
        const constraint = givenOf(reach, { ...row, node_id: nodeId });
        const notices = yield* noticesFor(
          targetId,
          reach,
          { nodeId: row.node_id },
          { nodeId },
          false,
        );
        yield* operatorEvent(
          targetId,
          "constraint.moved",
          "move_constraint",
          id,
          { ...constraint, from: reach.pathOf(row.node_id), revision },
          now,
        );
        // The node it left is held by one rule fewer, as retire, reject and delete leave it
        // (ST3c fix 1, RV-L5): pruned when nothing else holds it.
        yield* deps.surface.releaseNode(row.node_id);
        return { id, revision, constraint, notices } satisfies ConstraintChange;
      }),
    );
  });

  /**
   * Retires an approved rule: given to no agent from now on, and the workers running where
   * it reached are told it no longer applies. The next round's briefing names the intents
   * that ended blocked by it (`whatChangedSince` reads `retired_at`).
   */
  const retireConstraint = Effect.fn("ConstraintStore.retireConstraint")(
    function* (targetId: string, id: string) {
      return yield* transaction(
        Effect.gen(function* () {
          const row = yield* constraintIn(targetId, id, ["approved"], "retire");
          const now = yield* Clock.currentTimeMillis;
          yield* inTx(sql`UPDATE constraints
                SET status = 'retired', retired_at = ${now} WHERE id = ${id}`);
          const revision = yield* bumpRevision(targetId);
          // Who it reached is read on the tree as it stood; then only a live rule holds its
          // node (ST3c, L5).
          const reach = yield* loadReach(targetId);
          const constraint = givenOf(reach, row);
          const notices = yield* noticesFor(
            targetId,
            reach,
            { nodeId: row.node_id },
            undefined,
            false,
          );
          yield* operatorEvent(
            targetId,
            "constraint.retired",
            "retire_constraint",
            id,
            { ...constraint, revision },
            now,
          );
          yield* deps.surface.releaseNode(row.node_id);
          return {
            id,
            revision,
            constraint,
            notices,
          } satisfies ConstraintChange;
        }),
      );
    },
  );

  /**
   * Deletes a constraint that is approved or waits for the operator: the row and its
   * citations go, and **no agent is told** — not a running worker, not the next briefing. An
   * attempt that ended on it keeps the id. Deleting an approved one is a new revision.
   */
  const deleteConstraint = Effect.fn("ConstraintStore.deleteConstraint")(
    function* (targetId: string, id: string) {
      return yield* transaction(
        Effect.gen(function* () {
          const row = yield* constraintIn(
            targetId,
            id,
            ["approved", "operator_review"],
            "delete",
          );
          const now = yield* Clock.currentTimeMillis;
          const reach = yield* loadReach(targetId);
          yield* inTx(
            sql`DELETE FROM constraint_evidence WHERE constraint_id = ${id}`,
          );
          // One that names it as its duplicate no longer has an approved rule to show.
          yield* inTx(
            sql`UPDATE constraints SET duplicate_of = NULL WHERE duplicate_of = ${id}`,
          );
          yield* inTx(sql`DELETE FROM constraints WHERE id = ${id}`);
          // The node it alone held goes with it (ST3c, L5).
          yield* deps.surface.releaseNode(row.node_id);
          const revision =
            row.status === "approved"
              ? yield* bumpRevision(targetId)
              : yield* constraintsRevision(targetId);
          yield* operatorEvent(
            targetId,
            "constraint.deleted",
            "delete_constraint",
            id,
            { ...givenOf(reach, row), status: row.status, revision },
            now,
          );
          // No change to tell: a deleted rule is told to no agent.
          return { id, revision };
        }),
      );
    },
  );

  return {
    constraintsRevision,
    approvedConstraints,
    constraintsForIntent,
    readConstraints,
    constraintsForButler,
    /** Stamps a new attempt with what its prompt holds; inside the caller's transaction. */
    writeAttemptConstraints,
    constraintsForAttempt,
    constraintsRetiredSince,
    constraintsView,
    constraintRules,
    waitingConstraints,
    waitingConstraintCount,
    proposeConstraint,
    judgeConstraint,
    writeConstraint,
    approveConstraint,
    rejectConstraint,
    editConstraint,
    moveConstraint,
    retireConstraint,
    deleteConstraint,
  };
});

export type ConstraintOperations = Effect.Success<
  ReturnType<typeof makeConstraintOperations>
>;
