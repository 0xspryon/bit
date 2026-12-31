/**
 * A target's facts (`facts`, `fact_revisions`, `fact_history`; migration `0033`, findings
 * loop F2), as the store reads and writes them. Spread into {@link ObservationStore} like the
 * planner channels, on the target's one connection.
 *
 * ## The states
 *
 * `approved → retired`. A fact is the operator's word and is `approved` at once: written on
 * the Facts page, or saved for them by the goal agent from what they said in its chat (round
 * savepause1), which the row keeps (`goal_session_id`, `operator_words`). No agent saves one
 * of its own (surface tree ST3b-2: `register_fact` is gone, and with it the pending save, the
 * approval and the decline). The table still allows `pending` and `declined`: rows from before, which
 * no read here returns — `0042` declined every fact that was still pending. An approved
 * fact an agent saved then keeps who saved it and why.
 *
 * ## Where one reaches (surface tree ST4)
 *
 * A fact sits on one node of the surface tree, or on the whole target (`node_id` null), and
 * reaches every intent that names that node or a node below it — the constraints' rule, from
 * the one reach function both use (`reach.ts`). Only an approved fact holds its node: the
 * tree never prunes one, a merge moves it, a split leaves it on the template, a gRPC
 * re-declaration takes it along (`surfaceStore.ts`); retiring or moving one releases its
 * old node.
 *
 * ## The revision, and who is told
 *
 * One number per target. **Every write, edit, move and retire moves it by one, in the
 * transaction that changes the fact** ({@link changeApprovedSet}), and so do a check's
 * contradiction and the operator's *Keep as is*. `fact_history` holds what each fact said,
 * where it sat and whether a check contradicted it at every revision that changed it — null
 * from the one that retired it — so {@link approvedFactsAt} can rebuild the set of any
 * revision. An attempt is stamped with the revision its system prompt was built at
 * (`attempts.facts_revision`); that set, reached from its intent's nodes, is what its
 * session holds.
 *
 * Each operator write answers a {@link FactChange}: the attempts running where the fact
 * reached before or reaches now, each with what to tell it, as a constraint's write does.
 * **The store tells nobody** — a transaction does no harness work — so the caller sends
 * those messages after the commit.
 */
import {
  type FactContradiction,
  type FactGroup,
  type FactView,
  type GivenFact,
  type HostScopeLabel,
  type ScopeEntry,
  normaliseHost,
  scopeStateOf,
} from "@bit/contracts";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { prefixed } from "./identifier";
import {
  type Notice,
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
import { DatabaseError, asDatabaseError } from "./sql";
import type { SurfaceOperations } from "./surfaceStore";

/**
 * A fact write this store declined, in words the caller can act on.
 *
 * - `unknown` — no such fact on this target's page (never written, or retired);
 * - `not_approved` — edit or retire of a fact that is not approved: a row from before
 *   agents stopped saving facts;
 * - `not_contradicted` — *Keep as is* on a fact no check has contradicted;
 * - `unknown_path` — the node path names no node (`nearest` lists the closest).
 */
export class FactWriteRefused extends Schema.TaggedError<FactWriteRefused>()(
  "FactWriteRefused",
  {
    reason: Schema.Literals([
      "unknown",
      "not_approved",
      "not_contradicted",
      "unknown_path",
      "newer_mark",
    ]),
    factId: Schema.String,
    detail: Schema.String,
    nearest: Schema.optionalKey(Schema.Array(Schema.String)),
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
 * A target's approved facts at one revision, in tree order — the whole target's first, then
 * by node, within a node in the order they were first approved: what a prompt's block lists.
 */
export interface ApprovedFacts {
  readonly revision: number;
  readonly facts: readonly GivenFact[];
}

/** What a worker's system prompt is built from: the facts that reach its intent. */
export interface IntentFacts {
  readonly revision: number;
  /** The approved facts on its nodes' chains and on the whole target. */
  readonly given: readonly GivenFact[];
  /** How many approved facts sit on nodes strictly below the intent's. */
  readonly below: number;
}

/** What `read_facts` answers. */
export interface FactsRead {
  /** The node the path named; null when none was given. */
  readonly node: string | null;
  /** On the node and above it, the whole target included — or, with no path, all of them. */
  readonly applying: readonly GivenFact[];
  /** On nodes strictly below it. */
  readonly below: readonly GivenFact[];
}

/** What a write that changed what agents are given answers. */
export interface FactChange {
  readonly id: string;
  readonly revision: number;
  /** The fact as it reads after the write (for a retirement: as it read). */
  readonly fact: GivenFact;
  /** The attempts running where it reached or reaches. */
  readonly notices: readonly Notice[];
}

/** What {@link FactChange} is for a save: `written` false when it was said there already. */
export interface FactSaved extends FactChange {
  readonly written: boolean;
}

/** The target's scope as the goal agent's facts are filtered by (`targetScope`). */
interface ScopeForFacts {
  readonly entries: readonly ScopeEntry[];
  readonly hostLabels: readonly HostScopeLabel[];
}

/**
 * The host a node path is on, as the scope names hosts: the path's host segment without its
 * port (`127.0.0.1:4950/login` → `127.0.0.1`, `GET [::1]:80/x` → `::1`). A host key is the
 * first word with a colon in it: an operation's path starts with its method.
 */
const hostOfPath = (path: string): string => {
  const words = path.split(" ");
  const word = words.find((each) => each.includes(":")) ?? words[0] ?? "";
  const authority = word.split("/")[0] ?? word;
  const at = authority.lastIndexOf(":");
  const host = at < 0 ? authority : authority.slice(0, at);
  return normaliseHost(host.replace(/^\[|\]$/gu, ""));
};

/**
 * The facts the goal agent is given (design §7, a default): every approved fact but those on
 * a host the target's scope rules out. A target with nothing put in scope rules nothing out,
 * as its agents are given no scope block at all (`scope.ts`).
 */
export const factsInScope = (
  facts: readonly GivenFact[],
  scope: ScopeForFacts,
): readonly GivenFact[] => {
  const anythingIn =
    scope.entries.some((entry) => entry.effect === "in") ||
    scope.hostLabels.some((label) => label.state === "in");
  if (!anythingIn) return facts;
  const labels = new Map(scope.hostLabels.map((label) => [label.host, label]));
  return facts.filter((fact) => {
    if (fact.nodePath === null) return true;
    const host = hostOfPath(fact.nodePath);
    return (
      scopeStateOf({
        entries: scope.entries,
        hostLabel: labels.get(host),
        subject: { host },
      }).state !== "out"
    );
  });
};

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
  node_id: Schema.NullOr(Schema.String),
  created_by: Schema.String,
  agent_role: Schema.NullOr(Schema.String),
  goal_id: Schema.NullOr(Schema.String),
  goal_title: Schema.NullOr(Schema.String),
  goal_session_id: Schema.NullOr(Schema.String),
  operator_words: Schema.NullOr(Schema.String),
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
  contradicted_by: Schema.NullOr(Schema.String),
  contradicted_reason: Schema.NullOr(Schema.String),
  contradicted_at: Schema.NullOr(Schema.Finite),
  contradicting_intent_id: Schema.NullOr(Schema.String),
  contradicting_goal_id: Schema.NullOr(Schema.String),
  contradicting_goal_title: Schema.NullOr(Schema.String),
});

const isAgentRole = Schema.is(
  Schema.Literals(["goal", "main", "worker", "challenger"]),
);

const contradictionOf = (row: typeof FactRow.Type): FactContradiction | null =>
  row.contradicted_by === null
    ? null
    : {
        attemptId: row.contradicted_by,
        intentId: row.contradicting_intent_id,
        goalId: row.contradicting_goal_id,
        goalTitle: row.contradicting_goal_title,
        reason: row.contradicted_reason ?? "",
        at: row.contradicted_at ?? row.created_at,
      };

const viewOf = (reach: Reach, row: typeof FactRow.Type): FactView => ({
  id: row.id,
  body: row.body,
  nodePath: reach.pathOf(row.node_id),
  contradicted: contradictionOf(row),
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
  ...fromChatOf(row),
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

/** One fact at one revision, as `fact_history` holds it. */
const HistoryRow = Schema.Struct({
  id: Schema.String,
  body: Schema.String,
  node_id: Schema.NullOr(Schema.String),
  contradicted_by: Schema.NullOr(Schema.String),
  contradicted_reason: Schema.NullOr(Schema.String),
  first_revision: Schema.Int,
});
type HistoryRow = typeof HistoryRow.Type;

const givenOf = (reach: Reach, row: HistoryRow): GivenFact => ({
  id: row.id,
  body: row.body,
  nodePath: reach.pathOf(row.node_id),
  contradicted:
    row.contradicted_by === null
      ? null
      : {
          attemptId: row.contradicted_by,
          reason: row.contradicted_reason ?? "",
        },
});

/** Tree order, the whole target first; within a node, the order they were first approved in. */
const inTreeOrder =
  (reach: Reach) =>
  (a: HistoryRow, b: HistoryRow): number =>
    reach.rankOf(a.node_id) - reach.rankOf(b.node_id) ||
    a.first_revision - b.first_revision ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const makeFactOperations = Effect.fnUntraced(function* (deps: {
  readonly appendEvent: AppendEvent;
  readonly surface: Pick<
    SurfaceOperations,
    "surfaceNodeOrder" | "resolveSurfaceNodes" | "releaseNode"
  >;
  /** The target's scope, for the goal agent's set (`ObservationStore.targetScope`). */
  readonly targetScope: (
    targetId: string,
  ) => Effect.Effect<ScopeForFacts, unknown>;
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

  const loadReach = (targetId: string) =>
    inTx(deps.surface.surfaceNodeOrder(targetId)).pipe(Effect.map(reachOf));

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
    Result: HistoryRow,
    // Each fact's newest state at or below the revision, unless that revision retired it,
    // with the revision it was first approved at: what orders a node's facts.
    execute: ({ targetId, revision }) =>
      sql`SELECT f.id AS id, h.body AS body, h.node_id AS node_id,
                 h.contradicted_by AS contradicted_by,
                 h.contradicted_reason AS contradicted_reason,
                 (SELECT MIN(revision) FROM fact_history WHERE fact_id = f.id)
                   AS first_revision
            FROM facts AS f
            JOIN fact_history AS h ON h.fact_id = f.id
           WHERE f.target_id = ${targetId}
             AND h.revision = (SELECT MAX(revision) FROM fact_history
                                WHERE fact_id = f.id AND revision <= ${revision})
             AND h.body IS NOT NULL`,
  });

  /** The facts of one revision (now, when none is given) on the tree as it stands. In a transaction. */
  const rowsAt = (targetId: string, revision?: number) =>
    Effect.gen(function* () {
      const at = revision ?? (yield* factsRevision(targetId));
      const reach = yield* loadReach(targetId);
      const rows =
        at <= 0
          ? []
          : [...(yield* inTx(selectApprovedAt({ targetId, revision: at })))];
      return { revision: at, reach, rows: rows.sort(inTreeOrder(reach)) };
    });

  /**
   * The target's approved facts as they stood at `revision`, or as they stand now when none
   * is given, each on the node it sat on then: what a planner stage is given. One read
   * transaction, so the revision and the set it names agree.
   */
  const approvedFactsAt = Effect.fn("FactStore.approvedFactsAt")(function* (
    targetId: string,
    revision?: number,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const at = yield* rowsAt(targetId, revision);
        return {
          revision: at.revision,
          facts: at.rows.map((row) => givenOf(at.reach, row)),
        } satisfies ApprovedFacts;
      }),
    );
  });

  /**
   * The facts the goal agent is given at `revision` (now, when none is given): every one but
   * those on a host the target's scope rules out ({@link factsInScope}).
   */
  const factsForGoalAgent = Effect.fn("FactStore.factsForGoalAgent")(function* (
    targetId: string,
    revision?: number,
  ) {
    const all = yield* approvedFactsAt(targetId, revision);
    const scope = yield* deps
      .targetScope(targetId)
      .pipe(Effect.mapError(dbFailure("query")));
    return {
      revision: all.revision,
      facts: factsInScope(all.facts, scope),
    } satisfies ApprovedFacts;
  });

  const selectIntentNodes = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ node_id: Schema.String }),
    execute: (intentId) =>
      sql`SELECT node_id FROM intent_nodes WHERE intent_id = ${intentId}
           ORDER BY position`,
  });

  /**
   * What reaches one intent at `revision` (now, when none is given): the approved facts on
   * its nodes' chains and on the whole target, each once, and how many more sit below its
   * nodes. What a worker's system prompt is built from. One read transaction.
   */
  const factsForIntent = Effect.fn("FactStore.factsForIntent")(function* (
    targetId: string,
    intentId: string,
    revision?: number,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const at = yield* rowsAt(targetId, revision);
        const nodes = (yield* inTx(selectIntentNodes(intentId))).map(
          (row) => row.node_id,
        );
        return {
          revision: at.revision,
          given: at.rows
            .filter((row) => reaches(at.reach, row.node_id, nodes))
            .map((row) => givenOf(at.reach, row)),
          // One on a node the intent also names is given, not counted as below.
          below: at.rows.filter(
            (row) =>
              !reaches(at.reach, row.node_id, nodes) &&
              sitsBelow(at.reach, row.node_id, nodes),
          ).length,
        } satisfies IntentFacts;
      }),
    );
  });

  /**
   * `read_facts`: the approved facts on one node and above it, and those below it; with no
   * path, all of them. A path that names no node is refused with the nearest.
   */
  const readFacts = Effect.fn("FactStore.readFacts")(function* (
    targetId: string,
    path?: string,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const at = yield* rowsAt(targetId);
        if (path === undefined || path.trim() === "")
          return {
            node: null,
            applying: at.rows.map((row) => givenOf(at.reach, row)),
            below: [],
          } satisfies FactsRead;
        const named = yield* deps.surface.resolveSurfaceNodes(targetId, [path]);
        const nodes = named.map((node) => node.nodeId);
        return {
          node: named[0]?.path ?? null,
          applying: at.rows
            .filter((row) => reaches(at.reach, row.node_id, nodes))
            .map((row) => givenOf(at.reach, row)),
          below: at.rows
            .filter((row) => sitsBelow(at.reach, row.node_id, nodes))
            .map((row) => givenOf(at.reach, row)),
        } satisfies FactsRead;
      }),
    );
  });

  /** The approved facts, each with who saved it and any check that contradicted it. */
  const selectViews = SqlSchema.findAll({
    Request: Schema.String,
    Result: FactRow,
    execute: (targetId) =>
      sql`SELECT
            f.id AS id, f.status AS status, f.body AS body, f.node_id AS node_id,
            f.created_by AS created_by,
            f.agent_role AS agent_role, f.goal_id AS goal_id, g.title AS goal_title,
            f.goal_session_id AS goal_session_id, f.operator_words AS operator_words,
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
            f.decided_at AS decided_at, f.edited_at AS edited_at,
            f.contradicted_by AS contradicted_by,
            f.contradicted_reason AS contradicted_reason,
            f.contradicted_at AS contradicted_at,
            ca.intent_id AS contradicting_intent_id,
            ci.goal_id AS contradicting_goal_id, cg.title AS contradicting_goal_title
          FROM facts AS f
          LEFT JOIN goals AS g ON g.id = f.goal_id
          LEFT JOIN intents AS i ON i.id = f.intent_id
          LEFT JOIN attempts AS a ON a.id = f.attempt_id
          LEFT JOIN counted_observations AS o ON o.id = f.source_observation_id
          LEFT JOIN intents AS oi ON oi.id = o.intent_id
          LEFT JOIN attempts AS ca ON ca.id = f.contradicted_by
          LEFT JOIN intents AS ci ON ci.id = ca.intent_id
          LEFT JOIN goals AS cg ON cg.id = ci.goal_id
         WHERE f.target_id = ${targetId} AND f.status = 'approved'
         ORDER BY COALESCE(f.decided_at, f.created_at) DESC, f.id DESC`,
  });

  /**
   * What the Facts page lists: the approved set by node in tree order, the whole target
   * first, newest first within a node; and every node path, for the node field.
   */
  const factsForTarget = Effect.fn("FactStore.factsForTarget")(function* (
    targetId: string,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const revision = yield* factsRevision(targetId);
        const reach = yield* loadReach(targetId);
        const rows = [...(yield* inTx(selectViews(targetId)))];
        // Stable: within a node the query's newest-first order stands.
        rows.sort((a, b) => reach.rankOf(a.node_id) - reach.rankOf(b.node_id));
        const groups: { nodePath: string | null; facts: FactView[] }[] = [];
        for (const row of rows) {
          const view = viewOf(reach, row);
          const last = groups.at(-1);
          if (last !== undefined && last.nodePath === view.nodePath)
            last.facts.push(view);
          else groups.push({ nodePath: view.nodePath, facts: [view] });
        }
        return {
          targetId,
          revision,
          approved: groups as readonly FactGroup[],
          nodePaths: reach.order.map((node) => node.path),
        };
      }),
    );
  });

  const FactNow = Schema.Struct({
    status: Schema.String,
    body: Schema.String,
    created_by: Schema.String,
    node_id: Schema.NullOr(Schema.String),
    contradicted_by: Schema.NullOr(Schema.String),
    contradicted_reason: Schema.NullOr(Schema.String),
  });

  const selectFact = SqlSchema.findOneOption({
    Request: Schema.Struct({ targetId: Schema.String, id: Schema.String }),
    Result: FactNow,
    execute: ({ targetId, id }) =>
      sql`SELECT status, body, created_by, node_id, contradicted_by, contradicted_reason
            FROM facts WHERE id = ${id} AND target_id = ${targetId}`,
  });

  /** An approved fact, or the refusal that says why it is not one. */
  /**
   * A decision on a mark the operator has not read (ST4 fix 1, RV-L1): a check marked the fact
   * after the page they answered from was read. Refused with the newer mark's check named, so
   * the page re-reads and shows it.
   */
  const newerMark = (id: string, by: string, would: "saved" | "kept") =>
    Effect.fail(
      new FactWriteRefused({
        reason: "newer_mark",
        factId: id,
        detail: `a newer check (${by}) has marked fact ${id} since you read it: read its reason before deciding. Nothing was ${would}.`,
      }),
    );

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

  /** The node a path names, as an id; null for the whole target. In the caller's transaction. */
  const nodeOf = (targetId: string, factId: string, path: string | null) =>
    Effect.gen(function* () {
      if (path === null || path.trim() === "") return null;
      const named = yield* deps.surface
        .resolveSurfaceNodes(targetId, [path])
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SurfaceRefused"
              ? new FactWriteRefused({
                  reason: "unknown_path",
                  factId,
                  detail: `${error.detail} To put the fact on the whole target, leave the node out. Nothing was saved.`,
                  nearest: error.nearest,
                })
              : dbFailure("transaction")(error),
          ),
        );
      return named[0]?.nodeId ?? null;
    });

  /** What one fact says, where and with what mark: one `fact_history` row's columns. */
  interface FactState {
    readonly body: string | null;
    readonly nodeId: string | null;
    readonly contradictedBy: string | null;
    readonly contradictedReason: string | null;
  }

  /**
   * The one place the approved set changes: moves the target's revision by one and records
   * what the fact says from that revision on — its words, node and mark (`body` null:
   * retired). In the caller's transaction.
   */
  const changeApprovedSet = (
    targetId: string,
    factId: string,
    state: FactState,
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
      yield* inTx(sql`INSERT INTO fact_history (
            fact_id, revision, body, at, node_id, contradicted_by, contradicted_reason
          ) VALUES (
            ${factId}, ${revision}, ${state.body}, ${at}, ${state.nodeId},
            ${state.contradictedBy}, ${state.contradictedReason}
          )`);
      return revision;
    });

  const runningAttempts = (targetId: string) =>
    inTx(selectRunningAttemptRows(sql, targetId)).pipe(
      Effect.map(runningAttemptsOf),
    );

  /** Who to tell of one change ({@link noticesAmong}), among the target's running attempts. */
  const noticesFor = (
    targetId: string,
    reach: Reach,
    before: { readonly nodeId: string | null } | undefined,
    after: { readonly nodeId: string | null } | undefined,
    reworded: boolean,
  ) =>
    runningAttempts(targetId).pipe(
      Effect.map((running) =>
        noticesAmong(reach, running, before, after, reworded),
      ),
    );

  const givenNow = (
    reach: Reach,
    id: string,
    state: FactState & { readonly body: string },
  ): GivenFact => ({
    id,
    body: state.body,
    nodePath: reach.pathOf(state.nodeId),
    contradicted:
      state.contradictedBy === null
        ? null
        : {
            attemptId: state.contradictedBy,
            reason: state.contradictedReason ?? "",
          },
  });

  const operatorEvent = (
    targetId: string,
    kind: string,
    operation: string,
    factId: string,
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
        subjectId: factId,
        payload: { factId, ...payload },
        recordedAt: at,
      }),
    );

  /**
   * The operator writes a fact: approved on save, on a node or on the whole target. `from`:
   * the goal agent saves it on their word. One that an approved fact says there already, word
   * for word, is then not written again (a retried call, or a second chat), and the session
   * that saved it is not told of its own save.
   */
  const writeFact = Effect.fn("FactStore.writeFact")(function* (
    targetId: string,
    body: string,
    nodePath: string | null = null,
    from?: ChatSave,
  ) {
    const id = prefixed("fact");
    return yield* transaction(
      Effect.gen(function* () {
        const nodeId = yield* nodeOf(targetId, id, nodePath);
        if (from !== undefined) {
          const at = yield* rowsAt(targetId);
          const said = alreadySaid(
            at.reach,
            at.rows.map((row) => ({ ...row, text: row.body })),
            body,
            nodeId,
          );
          if (said !== undefined)
            return {
              id: said.id,
              revision: at.revision,
              fact: givenOf(at.reach, said),
              notices: [],
              written: false,
            } satisfies FactSaved;
        }
        const now = yield* Clock.currentTimeMillis;
        yield* inTx(sql`INSERT INTO facts (
              id, target_id, body, status, created_by, created_at, decided_at, node_id,
              goal_id, goal_session_id, operator_words
            ) VALUES (${id}, ${targetId}, ${body}, 'approved', 'operator', ${now}, ${now},
                      ${nodeId}, ${from?.goalId ?? null}, ${from?.goalSessionId ?? null},
                      ${from?.words ?? null})`);
        const state = {
          body,
          nodeId,
          contradictedBy: null,
          contradictedReason: null,
        };
        const revision = yield* changeApprovedSet(targetId, id, state, now);
        const reach = yield* loadReach(targetId);
        const fact = givenNow(reach, id, state);
        yield* operatorEvent(
          targetId,
          "fact.written",
          "write_fact",
          id,
          {
            body,
            nodePath: fact.nodePath,
            revision,
            ...(from === undefined ? {} : { words: from.words }),
          },
          now,
          from,
        );
        // What it saved it knows; an older change it was not told of still comes.
        if (from !== undefined)
          yield* inTx(sql`UPDATE goal_sessions SET facts_revision = ${revision}
                WHERE id = ${from.goalSessionId} AND facts_revision = ${revision - 1}`);
        return {
          id,
          revision,
          fact,
          notices: yield* noticesFor(
            targetId,
            reach,
            undefined,
            { nodeId },
            false,
          ),
          written: true,
        } satisfies FactSaved;
      }),
    );
  });

  /**
   * Changes an approved fact's text. It stays approved and where it is; a check's mark is
   * cleared — the operator has answered it. The old wording goes to the log.
   */
  const editFact = Effect.fn("FactStore.editFact")(function* (
    targetId: string,
    id: string,
    body: string,
    /** The mark the operator read (ST4 fix 1, RV-L1); absent: whatever mark it has. */
    answersMark?: string | null,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const fact = yield* approvedFact(targetId, id, "edit");
        const reach = yield* loadReach(targetId);
        const before = {
          body: fact.body,
          nodeId: fact.node_id,
          contradictedBy: fact.contradicted_by,
          contradictedReason: fact.contradicted_reason,
        };
        // The same text is not a change: no revision is spent on it.
        if (fact.body === body)
          return {
            id,
            revision: yield* factsRevision(targetId),
            fact: givenNow(reach, id, before),
            notices: [],
          } satisfies FactChange;
        if (
          answersMark !== undefined &&
          fact.contradicted_by !== null &&
          fact.contradicted_by !== answersMark
        )
          return yield* newerMark(id, fact.contradicted_by, "saved");
        const now = yield* Clock.currentTimeMillis;
        yield* inTx(
          sql`UPDATE facts SET body = ${body}, edited_at = ${now},
                 contradicted_by = NULL, contradicted_reason = NULL, contradicted_at = NULL
               WHERE id = ${id}`,
        );
        const state = {
          body,
          nodeId: fact.node_id,
          contradictedBy: null,
          contradictedReason: null,
        };
        const revision = yield* changeApprovedSet(targetId, id, state, now);
        const at = { nodeId: fact.node_id };
        yield* operatorEvent(
          targetId,
          "fact.edited",
          "edit_fact",
          id,
          {
            body,
            previousBody: fact.body,
            nodePath: reach.pathOf(fact.node_id),
            revision,
          },
          now,
        );
        return {
          id,
          revision,
          fact: givenNow(reach, id, state),
          notices: yield* noticesFor(targetId, reach, at, at, true),
        } satisfies FactChange;
      }),
    );
  });

  /**
   * Moves an approved fact to another node, or to the whole target. A new revision: the
   * workers it reaches now are told it applies, those it no longer reaches that it does not.
   * The node it left is released (pruned when nothing else holds it).
   */
  const moveFact = Effect.fn("FactStore.moveFact")(function* (
    targetId: string,
    id: string,
    nodePath: string | null,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const fact = yield* approvedFact(targetId, id, "move");
        const nodeId = yield* nodeOf(targetId, id, nodePath);
        const reach = yield* loadReach(targetId);
        const state = {
          body: fact.body,
          nodeId,
          contradictedBy: fact.contradicted_by,
          contradictedReason: fact.contradicted_reason,
        };
        if (nodeId === fact.node_id)
          return {
            id,
            revision: yield* factsRevision(targetId),
            fact: givenNow(reach, id, state),
            notices: [],
          } satisfies FactChange;
        const now = yield* Clock.currentTimeMillis;
        yield* inTx(
          sql`UPDATE facts SET node_id = ${nodeId}, edited_at = ${now} WHERE id = ${id}`,
        );
        const revision = yield* changeApprovedSet(targetId, id, state, now);
        const notices = yield* noticesFor(
          targetId,
          reach,
          { nodeId: fact.node_id },
          { nodeId },
          false,
        );
        const moved = givenNow(reach, id, state);
        yield* operatorEvent(
          targetId,
          "fact.moved",
          "move_fact",
          id,
          {
            body: fact.body,
            nodePath: moved.nodePath,
            from: reach.pathOf(fact.node_id),
            revision,
          },
          now,
        );
        yield* deps.surface.releaseNode(fact.node_id);
        return { id, revision, fact: moved, notices } satisfies FactChange;
      }),
    );
  });

  /**
   * Retires an approved fact: gone from the page and from every prompt built from now on,
   * and the workers running where it reached are told it no longer applies.
   */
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
        const revision = yield* changeApprovedSet(
          targetId,
          id,
          {
            body: null,
            nodeId: fact.node_id,
            contradictedBy: null,
            contradictedReason: null,
          },
          now,
        );
        // Who it reached is read on the tree as it stood; then only a live fact holds a node.
        const reach = yield* loadReach(targetId);
        const given = givenNow(reach, id, {
          body: fact.body,
          nodeId: fact.node_id,
          contradictedBy: fact.contradicted_by,
          contradictedReason: fact.contradicted_reason,
        });
        const notices = yield* noticesFor(
          targetId,
          reach,
          { nodeId: fact.node_id },
          undefined,
          false,
        );
        yield* operatorEvent(
          targetId,
          "fact.retired",
          "retire_fact",
          id,
          { body: fact.body, nodePath: given.nodePath, revision },
          now,
        );
        yield* deps.surface.releaseNode(fact.node_id);
        return { id, revision, fact: given, notices } satisfies FactChange;
      }),
    );
  });

  /**
   * The operator keeps a contradicted fact as it is: the mark goes, the words stay. A new
   * revision, told where it reaches as a change.
   */
  const keepFact = Effect.fn("FactStore.keepFact")(function* (
    targetId: string,
    id: string,
    /** The mark the operator read (ST4 fix 1, RV-L1); absent: whatever mark it has. */
    answersMark?: string,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const fact = yield* approvedFact(targetId, id, "keep");
        if (fact.contradicted_by === null)
          return yield* new FactWriteRefused({
            reason: "not_contradicted",
            factId: id,
            detail: `no check has contradicted fact ${id}, so there is no mark to clear. Nothing was changed.`,
          });
        if (answersMark !== undefined && fact.contradicted_by !== answersMark)
          return yield* newerMark(id, fact.contradicted_by, "kept");
        const now = yield* Clock.currentTimeMillis;
        yield* inTx(
          sql`UPDATE facts SET contradicted_by = NULL, contradicted_reason = NULL,
                 contradicted_at = NULL
               WHERE id = ${id}`,
        );
        const state = {
          body: fact.body,
          nodeId: fact.node_id,
          contradictedBy: null,
          contradictedReason: null,
        };
        const revision = yield* changeApprovedSet(targetId, id, state, now);
        const reach = yield* loadReach(targetId);
        const at = { nodeId: fact.node_id };
        yield* operatorEvent(
          targetId,
          "fact.kept",
          "keep_fact",
          id,
          {
            body: fact.body,
            nodePath: reach.pathOf(fact.node_id),
            contradictedBy: fact.contradicted_by,
            reason: fact.contradicted_reason,
            revision,
          },
          now,
        );
        return {
          id,
          revision,
          fact: givenNow(reach, id, state),
          notices: yield* noticesFor(targetId, reach, at, at, true),
        } satisfies FactChange;
      }),
    );
  });

  /**
   * A check disagreed with a fact (surface tree ST4): an attempt on a `fact_check` intent that
   * names it ended *not confirmed*. Marks it contradicted with that attempt and its reason,
   * in the caller's transaction — the one that records the end. A fact that is retired, or
   * no longer exists, is left alone; one already marked takes the newer check. A new
   * revision, and who to tell, as an edit.
   *
   * Only the words it checked (ST4 fix 1, RV-M2): `toldRevision` is the target's facts
   * revision the attempt was told (`attempts.facts_revision`), and the words it checked are
   * the fact's newest `fact_history` row at or below it (ST4b, RV2-L1). A Resume, a
   * continuation and a replacement keep the revision of the attempt they carry on, so they
   * check the words that attempt was told. When those words are not the fact's words now —
   * the operator edited it since — nothing is marked and the answer is `"outdated"`: the
   * end disagreed with an earlier version. A move, a mark or a *Keep as is* since changes
   * no word, so the fact is still marked. Null (an attempt told no revision), or a fact with
   * no row at or below it: marked as before.
   */
  const markContradictedWithin = Effect.fnUntraced(function* (input: {
    readonly targetId: string;
    readonly factId: string;
    readonly attemptId: string;
    readonly intentId: string;
    readonly reason: string;
    readonly at: number;
    readonly toldRevision: number | null;
  }) {
    const found = yield* inTx(
      selectFact({ targetId: input.targetId, id: input.factId }),
    );
    if (Option.isNone(found) || found.value.status !== "approved")
      return undefined;
    const fact = found.value;
    if (input.toldRevision !== null) {
      const checked = yield* inTx(
        sql<{ body: string | null }>`SELECT body FROM fact_history
            WHERE fact_id = ${input.factId} AND revision <= ${input.toldRevision}
            ORDER BY revision DESC LIMIT 1`,
      );
      const words = checked[0];
      if (words !== undefined && words.body !== fact.body)
        return "outdated" as const;
    }
    const reason = input.reason.replace(/\s+/gu, " ").trim();
    yield* inTx(
      sql`UPDATE facts SET contradicted_by = ${input.attemptId},
             contradicted_reason = ${reason}, contradicted_at = ${input.at}
           WHERE id = ${input.factId}`,
    );
    const state = {
      body: fact.body,
      nodeId: fact.node_id,
      contradictedBy: input.attemptId,
      contradictedReason: reason,
    };
    const revision = yield* changeApprovedSet(
      input.targetId,
      input.factId,
      state,
      input.at,
    );
    const reach = yield* loadReach(input.targetId);
    const at = { nodeId: fact.node_id };
    yield* inTx(
      deps.appendEvent({
        kind: "fact.contradicted",
        targetId: input.targetId,
        callerScope: null,
        intentId: null,
        attemptId: null,
        operation: "mark_fact_contradicted",
        operationId: null,
        subjectId: input.factId,
        payload: {
          factId: input.factId,
          body: fact.body,
          nodePath: reach.pathOf(fact.node_id),
          attemptId: input.attemptId,
          intentId: input.intentId,
          reason,
          revision,
        },
        recordedAt: input.at,
      }),
    );
    return {
      id: input.factId,
      revision,
      fact: givenNow(reach, input.factId, state),
      notices: (yield* noticesFor(input.targetId, reach, at, at, true)).filter(
        // The attempt that disagreed is ending: it is not told its own result.
        (notice) => notice.attemptId !== input.attemptId,
      ),
    } satisfies FactChange;
  });

  /**
   * The mark an attempt's end put on a fact (surface tree ST4), as a change to tell: the
   * fact it contradicts as it reads now, and the attempts running where it reaches but the
   * one that ended. Undefined when its end marked none, or the operator has decided since.
   * What the supervisor reads once an end is announced, after its commit.
   */
  const contradictionBy = Effect.fn("FactStore.contradictionBy")(function* (
    targetId: string,
    attemptId: string,
  ) {
    return yield* transaction(
      Effect.gen(function* () {
        const rows = yield* inTx(
          sql<{
            id: string;
            body: string;
            node_id: string | null;
            contradicted_reason: string | null;
          }>`SELECT id, body, node_id, contradicted_reason FROM facts
              WHERE target_id = ${targetId} AND status = 'approved'
                AND contradicted_by = ${attemptId}
              ORDER BY id LIMIT 1`,
        );
        const fact = rows[0];
        if (fact === undefined) return undefined;
        const reach = yield* loadReach(targetId);
        const at = { nodeId: fact.node_id };
        const state = {
          body: fact.body,
          nodeId: fact.node_id,
          contradictedBy: attemptId,
          contradictedReason: fact.contradicted_reason,
        };
        return {
          id: fact.id,
          revision: yield* factsRevision(targetId),
          fact: givenNow(reach, fact.id, state),
          notices: (yield* noticesFor(targetId, reach, at, at, true)).filter(
            (notice) => notice.attemptId !== attemptId,
          ),
        } satisfies FactChange;
      }),
    );
  });

  /**
   * Takes back the mark an attempt put on a fact (round workerfb1): its model refused, so its
   * *not confirmed* is no answer. Undefined when it marked none, or the operator or a later
   * check has decided since; so a second call changes nothing.
   */
  const withdrawContradiction = Effect.fn("FactStore.withdrawContradiction")(
    function* (targetId: string, attemptId: string) {
      return yield* transaction(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const fact = (yield* inTx(
            sql<{
              id: string;
              body: string;
              node_id: string | null;
            }>`UPDATE facts
                SET contradicted_by = NULL, contradicted_reason = NULL,
                    contradicted_at = NULL
                WHERE target_id = ${targetId} AND status = 'approved'
                  AND contradicted_by = ${attemptId}
                RETURNING id, body, node_id`,
          ))[0];
          if (fact === undefined) return undefined;
          const state = {
            body: fact.body,
            nodeId: fact.node_id,
            contradictedBy: null,
            contradictedReason: null,
          };
          const revision = yield* changeApprovedSet(
            targetId,
            fact.id,
            state,
            now,
          );
          const reach = yield* loadReach(targetId);
          const at = { nodeId: fact.node_id };
          yield* inTx(
            deps.appendEvent({
              kind: "fact.contradiction_withdrawn",
              targetId,
              callerScope: null,
              intentId: null,
              attemptId: null,
              operation: "withdraw_contradiction",
              operationId: null,
              subjectId: fact.id,
              payload: {
                factId: fact.id,
                body: fact.body,
                nodePath: reach.pathOf(fact.node_id),
                attemptId,
                revision,
              },
              recordedAt: now,
            }),
          );
          return {
            id: fact.id,
            revision,
            fact: givenNow(reach, fact.id, state),
            notices: yield* noticesFor(targetId, reach, at, at, true),
          } satisfies FactChange;
        }),
      );
    },
  );

  /** Whether a fact is an approved fact of the target: what a fact-check intent may name. */
  const isApprovedFact = (targetId: string, id: string) =>
    inTx(selectFact({ targetId, id })).pipe(
      Effect.map(
        (found) => Option.isSome(found) && found.value.status === "approved",
      ),
    );

  return {
    factsRevision,
    approvedFactsAt,
    factsForGoalAgent,
    factsForIntent,
    readFacts,
    factsForTarget,
    writeFact,
    editFact,
    moveFact,
    retireFact,
    keepFact,
    /** In the caller's transaction: the end of a `fact_check` attempt that disagreed. */
    markContradictedWithin,
    withdrawContradiction,
    /** In the caller's transaction. */
    isApprovedFact,
    contradictionBy,
  };
});

export type FactOperations = Effect.Success<
  ReturnType<typeof makeFactOperations>
>;
