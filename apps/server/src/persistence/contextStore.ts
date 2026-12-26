/**
 * Execution contexts (`execution_contexts`, `context_relationships`,
 * `relationship_evidence`; migration `0064`, round contexts1): the services and file servers
 * reached through an in-scope asset, as the store reads and writes them. What the words mean
 * is in `contracts/executionContext.ts`; the design is
 * `docs/superpowers/specs/2026-12-25-execution-contexts-design.md`.
 *
 * `observationConnections.ts` calls {@link ContextOperations.checkConnection} when an
 * observation is submitted and {@link ContextOperations.writeConnection} in the transaction
 * that writes it. Neither opens a transaction: both run inside their caller's, and both
 * refuse before anything is written, so a caller may catch the refusal and keep the rest of
 * its transaction.
 *
 * ## Which context a connection means
 *
 * The six identity rules, all in `resolve`:
 *
 * 1. With an address, a context is its vantage and that address.
 * 2. Without one, it is its way in: the first record through a node makes it.
 * 3. Where a way in already reaches a context and the call gives neither an id nor an address
 *    known there, the call is refused with the list; the caller names one or says `"new"`.
 * 4. An address learned later joins the context named by id. It is refused when another
 *    context at that vantage has it, or this one has a different one.
 * 5. The same address from another vantage is another context.
 * 6. A way in belongs to the context's own vantage.
 *
 * ## An address goes when its proof does
 *
 * A learned address counts only while some counted evidence gives it; the one a context was
 * created with always stays. That is worked out by every read here ({@link heldAddress}) and
 * never stored, so a dismissal needs no write. The column may therefore still hold an address
 * nothing gives any more, and a write that needs it takes it (`releaseAddress`).
 *
 * How a merge, a split, a gRPC declaration and a prune treat these rows is in
 * `surfaceStore.ts`, with everything else a node carries.
 */
import {
  ConnectionShows,
  ContextRelationshipKind,
  ExecutionContextKind,
  TriageDecider,
  contextAddressOf,
} from "@bit/contracts";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { newContextId, newRelationshipId } from "./identifier";
import { DatabaseError, asDatabaseError } from "./sql";

/** A connection that names no context bit can tell, in one sentence saying what to send. */
export class ConnectionRefused extends Schema.TaggedError<ConnectionRefused>()(
  "ConnectionRefused",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

/** What the caller says of the context a connection leads to. */
export interface ConnectionContext {
  /** A known context's id, `"new"`, or null when the caller names none. */
  readonly context: string | null;
  /** Needed for a new context; for a known one, null or the kind it has. */
  readonly kind: ExecutionContextKind | null;
  /** Needed for a new context; a known one keeps the name it has. */
  readonly name: string | null;
  /** As it was given: a URL or `host:port`. Null when it is not known. */
  readonly address: string | null;
}

/** The way in of a connection being written: its node and the asset link it came from. */
export type ConnectionWayIn =
  | {
      readonly from: "node";
      readonly nodeId: string;
      readonly assetId: string;
    }
  | { readonly from: "context"; readonly contextId: string };

/**
 * The way in of a connection being checked, before the observation that carries it is
 * written: its node may not exist yet, nor its host (`hostNodeId` null).
 */
export type CheckedWayIn =
  | { readonly from: "node"; readonly nodeId: string }
  | { readonly from: "new_node"; readonly hostNodeId: string | null }
  | { readonly from: "context"; readonly contextId: string };

export interface CheckConnectionInput extends ConnectionContext {
  readonly targetId: string;
  readonly via: CheckedWayIn;
}

export interface WriteConnectionInput extends ConnectionContext {
  readonly targetId: string;
  readonly observationId: string;
  /** Its place among the observation's connections. */
  readonly position: number;
  readonly via: ConnectionWayIn;
  readonly shows: ConnectionShows;
  readonly resource: string | null;
  readonly at: number;
  /**
   * True when `checkConnection` passed for this very call, in an earlier transaction (a
   * positive whose triage settles now) or in this one. Rule 3 is then not asked again: of
   * two calls that both saw no context behind a way in, each keeps its own.
   */
  readonly checked: boolean;
  /**
   * Set for a positive whose triage settles now: its worker's session, and when it was
   * checked. Of two positives of one worker in triage at once, the second could not have
   * named the context the first was about to make. So where it named none, the one context
   * of its kind that this session has recorded behind this way in since then is joined.
   */
  readonly settling?: {
    readonly harnessSessionId: string;
    readonly since: number;
  };
}

/** A context as `resolve` found it. */
export interface FoundContext {
  readonly id: string;
  readonly kind: ExecutionContextKind;
  readonly name: string;
  readonly address: string | null;
}

export interface WrittenConnection {
  readonly contextId: string;
  readonly relationshipId: string;
  /** False when it joined a context that was already there. */
  readonly created: boolean;
  readonly kind: ExecutionContextKind;
  readonly name: string;
  /**
   * Set when it joined one the caller had not named, because the same worker recorded it
   * while this observation was being checked ({@link WriteConnectionInput.settling}): the
   * observation that made it.
   */
  readonly joinedFrom: string | null;
}

/** Where something is seen from, or reached from: a node or a context. */
export type ContextOrigin =
  { readonly nodeId: string } | { readonly contextId: string };

/** One observation's part in a relationship, as stored. */
export interface RelationshipEvidence {
  readonly observationId: string;
  /** The goal its observation is of: what a goal's reader may see is decided by it. */
  readonly goalId: string | null;
  readonly position: number;
  readonly shows: ConnectionShows;
  readonly resource: string | null;
  /** The address this observation gave, `host:port`. */
  readonly address: string | null;
  readonly assetId: string | null;
  /** False once its observation was dismissed. Withdrawal is told apart, below. */
  readonly counted: boolean;
  /** True while a positive waits for its check; it counts meanwhile. */
  readonly waiting: boolean;
  readonly withdrawnAt: number | null;
  readonly withdrawnReason: string | null;
}

/** One way in to a context, with everything it rests on, oldest first. */
export interface ContextRelationship {
  readonly relationshipId: string;
  readonly kind: ContextRelationshipKind;
  readonly from: ContextOrigin;
  readonly createdAt: number;
  readonly evidence: readonly RelationshipEvidence[];
}

/** One context of a target with its ways in. */
export interface StoredContext {
  readonly contextId: string;
  readonly kind: ExecutionContextKind;
  readonly vantage: ContextOrigin;
  readonly name: string;
  /** The address it has now, or null: a learned one counts only while evidence gives it. */
  readonly address: string | null;
  readonly createdByObservationId: string;
  readonly createdAt: number;
  readonly waysIn: readonly ContextRelationship[];
}

/** One observation that speaks of a target's contexts, as the pages name it. */
export interface ConnectionObservation {
  readonly observationId: string;
  readonly sequence: number;
  readonly claim: string;
  readonly goalId: string | null;
  readonly goalTitle: string | null;
  readonly recordedAt: number;
  /** Set once its triage dismissed it. */
  readonly dismissed: {
    readonly decidedBy: TriageDecider | null;
    readonly reason: string | null;
  } | null;
}

/** Appends one event inside the transaction in progress; the store's own. */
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

/** A way in or a vantage as the two nullable columns hold it. */
interface OriginColumns {
  readonly node: string | null;
  readonly context: string | null;
}
const Origin = Schema.Struct({
  node: Schema.NullOr(Schema.String),
  context: Schema.NullOr(Schema.String),
});
const originOf = (row: OriginColumns): ContextOrigin =>
  row.node === null ? { contextId: row.context ?? "" } : { nodeId: row.node };

const KnownContext = Schema.Struct({
  id: Schema.String,
  kind: ExecutionContextKind,
  name: Schema.String,
  address: Schema.NullOr(Schema.String),
});
type KnownContext = typeof KnownContext.Type;

/** How many contexts a refusal lists; it says how many more there are. */
export const CONTEXTS_IN_REFUSAL = 10;

/** A context as a refusal names it. */
const label = (context: KnownContext): string =>
  `${context.id} (${context.name}, ${context.kind}, ${context.address ?? "address unknown"})`;

/** Whether two calls gave a context the same name, whatever the case and spacing. */
export const sameContextName = (one: string, other: string): boolean => {
  const plain = (name: string) =>
    name.trim().replace(/\s+/gu, " ").toLowerCase();
  return plain(one) === plain(other);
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
            reason: "the execution contexts could not be read or written",
            cause: error,
          });

export const makeContextOperations = Effect.fnUntraced(function* (deps: {
  readonly appendEvent: AppendEvent;
}) {
  const sql = yield* SqlClient.SqlClient;

  const inTx = <A>(
    effect: Effect.Effect<A, unknown>,
  ): Effect.Effect<A, DatabaseError> =>
    effect.pipe(Effect.mapError(dbFailure("transaction")));

  const refuse = (detail: string) => new ConnectionRefused({ detail });

  /**
   * The address a context `c` holds now: the one it was created with, or a learned one that
   * some counted evidence still gives. Null otherwise.
   */
  const heldAddress = sql.literal(`CASE WHEN EXISTS (
      SELECT 1 FROM relationship_evidence e
        JOIN context_relationships r ON r.id = e.relationship_id
       WHERE r.to_context_id = c.id AND e.address = c.address
         AND (e.observation_id = c.created_by_observation_id
              OR (e.withdrawn_at IS NULL AND EXISTS (
                    SELECT 1 FROM counted_observations o
                     WHERE o.id = e.observation_id))))
    THEN c.address END`);

  /** The contexts seen from one vantage. `IS` and not `=`: one of the two is null. */
  const selectSeenFrom = SqlSchema.findAll({
    Request: Origin,
    Result: KnownContext,
    execute: ({ node, context }) =>
      sql`SELECT c.id AS id, c.kind AS kind, c.name AS name,
                 ${heldAddress} AS address
            FROM execution_contexts c
           WHERE c.vantage_node_id IS ${node} AND c.vantage_context_id IS ${context}
           ORDER BY c.created_at, c.id`,
  });

  const selectContextTarget = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ target_id: Schema.String }),
    execute: (contextId) =>
      sql`SELECT target_id FROM execution_contexts WHERE id = ${contextId}`,
  });

  /** The host a node is under, and the target both are of. */
  const selectHostOf = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ id: Schema.String, target_id: Schema.String }),
    execute: (nodeId) =>
      sql`WITH RECURSIVE above(id, parent_id, target_id) AS (
            SELECT id, parent_id, target_id FROM surface_nodes WHERE id = ${nodeId}
            UNION ALL
            SELECT up.id, up.parent_id, up.target_id FROM surface_nodes up
              JOIN above ON up.id = above.parent_id
          )
          SELECT id, target_id FROM above WHERE parent_id IS NULL`,
  });

  /** The relationships from one way in: what it reaches already. */
  const selectReached = SqlSchema.findAll({
    Request: Origin,
    Result: Schema.Struct({
      id: Schema.String,
      kind: ContextRelationshipKind,
      to_context_id: Schema.String,
    }),
    execute: ({ node, context }) =>
      sql`SELECT id, kind, to_context_id FROM context_relationships
           WHERE from_node_id IS ${node} AND from_context_id IS ${context}`,
  });

  /**
   * The contexts one worker's session made behind a way in since a moment, of one kind, that
   * another observation than this one made ({@link WriteConnectionInput.settling}).
   */
  const selectMadeSince = SqlSchema.findAll({
    Request: Schema.Struct({
      ...Origin.fields,
      kind: ExecutionContextKind,
      harnessSessionId: Schema.String,
      since: Schema.Finite,
      observationId: Schema.String,
    }),
    Result: Schema.Struct({ id: Schema.String, madeBy: Schema.String }),
    execute: (input) =>
      sql`SELECT c.id AS id, c.created_by_observation_id AS "madeBy"
            FROM execution_contexts c
            JOIN context_relationships r ON r.to_context_id = c.id
            JOIN counted_observations o ON o.id = c.created_by_observation_id
           WHERE r.from_node_id IS ${input.node}
             AND r.from_context_id IS ${input.context}
             AND c.kind = ${input.kind} AND c.created_at >= ${input.since}
             AND o.harness_session_id = ${input.harnessSessionId}
             AND o.id <> ${input.observationId}`,
  });

  /** What a way in is seen from; undefined for a host nothing has recorded yet. */
  const vantageOf = Effect.fnUntraced(function* (
    targetId: string,
    via: CheckedWayIn,
  ) {
    if (via.from === "context") {
      const found = yield* inTx(selectContextTarget(via.contextId));
      if (Option.isNone(found) || found.value.target_id !== targetId)
        return yield* refuse(
          `'${via.contextId}' is no context of this target, so nothing is reached through it: name a surface node this observation lists, or the ctx_… id of a recorded context`,
        );
      return { node: null, context: via.contextId };
    }
    const nodeId = via.from === "node" ? via.nodeId : via.hostNodeId;
    if (nodeId === null) return undefined;
    const host = yield* inTx(selectHostOf(nodeId));
    if (Option.isNone(host) || host.value.target_id !== targetId)
      return yield* refuse(
        `the way in is no surface node of this target any more: name a node this observation's assets are on`,
      );
    return { node: host.value.id, context: null };
  });

  /** Which context a connection means, or the sentence that refuses it. Reads only. */
  const resolve = Effect.fnUntraced(function* (
    input: CheckConnectionInput,
    checked: boolean,
  ) {
    const read =
      input.address === null ? null : contextAddressOf(input.address);
    if (read !== null && "refused" in read) return yield* refuse(read.refused);
    const address = read === null ? null : read.address;
    if (address !== null && input.kind === "file_server")
      return yield* refuse(
        "a file_server has no address, because it is the way in's own host: leave address out, or send kind internal_service when something else answered",
      );
    const vantage = yield* vantageOf(input.targetId, input.via);
    const seen =
      vantage === undefined ? [] : yield* inTx(selectSeenFrom(vantage));
    const holder =
      address === null
        ? undefined
        : seen.find((each) => each.address === address);
    let chosen = holder;
    if (input.context !== null && input.context !== "new") {
      const wanted = input.context;
      chosen = seen.find((each) => each.id === wanted);
      if (chosen === undefined) {
        const found = yield* inTx(selectContextTarget(wanted));
        return yield* refuse(
          Option.isNone(found) || found.value.target_id !== input.targetId
            ? `'${wanted}' is no context of this target: send the ctx_… id of a recorded one, or context: "new" with its kind and name`
            : `${wanted} was reached from somewhere else than this way in, and a service seen from two places is two contexts: send context: "new" with its kind and name`,
        );
      }
      if (address !== null) {
        if (chosen.kind === "file_server")
          return yield* refuse(
            `${label(chosen)} is a file server and has no address: leave address out, or send context: "new" when something else answered`,
          );
        if (chosen.address !== null && chosen.address !== address)
          return yield* refuse(
            holder === undefined
              ? `${label(chosen)} is not at ${address}: leave address out if you mean that context, or send context: "new" for the one at ${address}`
              : `${label(chosen)} is not at ${address}, which is ${label(holder)}: send the id of the one you reached`,
          );
        if (holder !== undefined && holder.id !== chosen.id)
          return yield* refuse(
            `${address} is already ${label(holder)}, so ${label(chosen)} cannot take it: send ${holder.id} if that is what you reached, or leave address out`,
          );
      }
    } else if (
      chosen === undefined &&
      input.context === null &&
      !checked &&
      input.via.from !== "new_node"
    ) {
      const ids = new Set(
        (yield* inTx(
          selectReached({
            node: input.via.from === "node" ? input.via.nodeId : null,
            context: input.via.from === "context" ? input.via.contextId : null,
          }),
        )).map((row) => row.to_context_id),
      );
      const reached = seen.filter((each) => ids.has(each.id));
      if (reached.length > 0)
        return yield* refuse(
          `this way in already reaches ${reached.slice(0, CONTEXTS_IN_REFUSAL).map(label).join(" and ")}${reached.length > CONTEXTS_IN_REFUSAL ? ` and ${String(reached.length - CONTEXTS_IN_REFUSAL)} more` : ""}: send that context's id as context if it is what you reached, or context: "new" if it is another one`,
        );
    }
    if (chosen !== undefined) {
      if (input.kind !== null && input.kind !== chosen.kind)
        return yield* refuse(
          `${label(chosen)} cannot become ${input.kind}, because a context's kind never changes: leave kind out, or send context: "new" for another one`,
        );
      return {
        vantage,
        address,
        found: chosen,
        /** The address is news about a context that had none. */
        learns: address !== null && chosen.address === null,
      } as const;
    }
    const name = input.name?.trim() ?? "";
    if (input.kind === null || name === "")
      return yield* refuse(
        "a context bit does not know yet needs a kind (internal_service or file_server) and a name: send both, or the ctx_… id of a recorded one",
      );
    return {
      vantage,
      address,
      found: undefined,
      kind: input.kind,
      name,
    } as const;
  });

  /**
   * Whether a connection could be written as things stand, by all six rules: refused with
   * {@link ConnectionRefused}, or the recorded context it means, undefined for a new one.
   * Reads only.
   */
  const checkConnection = Effect.fn("ContextStore.checkConnection")(function* (
    input: CheckConnectionInput,
  ) {
    const { found, address } = yield* resolve(input, false);
    const context: FoundContext | undefined = found;
    return { found: context, address };
  });

  /**
   * The context a settling positive joins although it named none, or undefined: the only one
   * its worker recorded behind this way in while it was being checked. With an address, one
   * that has none yet and the same name, which this address then belongs to.
   */
  const madeMeanwhile = Effect.fnUntraced(function* (
    input: WriteConnectionInput,
    from: OriginColumns,
    given: { readonly vantage: OriginColumns; readonly address: string | null },
  ) {
    if (
      input.settling === undefined ||
      input.context !== null ||
      input.kind === null
    )
      return undefined;
    const made = yield* inTx(
      selectMadeSince({
        ...from,
        ...input.settling,
        kind: input.kind,
        observationId: input.observationId,
      }),
    );
    const only = made[0];
    if (only === undefined || made.length > 1) return undefined;
    const found = (yield* inTx(selectSeenFrom(given.vantage))).find(
      (each) => each.id === only.id,
    );
    if (found === undefined) return undefined;
    if (
      given.address !== null &&
      (found.address !== null || !sameContextName(found.name, input.name ?? ""))
    )
      return undefined;
    return { found, madeBy: only.madeBy };
  });

  /** Frees an address at a vantage from a context that no longer holds it (rule 4). */
  const releaseAddress = (vantage: OriginColumns, address: string) =>
    inTx(sql`UPDATE execution_contexts SET address = NULL
        WHERE vantage_node_id IS ${vantage.node}
          AND vantage_context_id IS ${vantage.context} AND address = ${address}`);

  /** Refuses evidence whose observation is not the target's, or did not link its asset. */
  const refuseStrayEvidence = Effect.fnUntraced(function* (
    input: WriteConnectionInput,
  ) {
    const assetId = input.via.from === "node" ? input.via.assetId : null;
    const rows = yield* inTx(
      sql`SELECT 1 FROM counted_observations o
           WHERE o.id = ${input.observationId} AND o.target_id = ${input.targetId}
             AND (${assetId} IS NULL OR EXISTS (
                   SELECT 1 FROM observation_assets a
                    WHERE a.observation_id = o.id AND a.asset_id = ${assetId}))`,
    );
    if (rows.length === 0)
      return yield* refuse(
        `the way in is on no asset that observation ${input.observationId} lists: name a node its assets are on`,
      );
  });

  /**
   * Writes one connection of one stored observation: the context (found, or made), the
   * relationship its way in has to it, and this observation's evidence. Everything is
   * checked first, so a refusal leaves nothing behind.
   */
  const writeConnection = Effect.fn("ContextStore.writeConnection")(function* (
    input: WriteConnectionInput,
  ) {
    yield* refuseStrayEvidence(input);
    const from: OriginColumns =
      input.via.from === "node"
        ? { node: input.via.nodeId, context: null }
        : { node: null, context: input.via.contextId };
    const asked = yield* resolve(input, input.checked);
    const { vantage, address } = asked;
    if (vantage === undefined)
      return yield* Effect.die(
        new Error("a connection was written with no vantage"),
      );
    const meanwhile =
      asked.found === undefined
        ? yield* madeMeanwhile(input, from, { vantage, address })
        : undefined;
    const plan =
      meanwhile === undefined
        ? asked
        : { found: meanwhile.found, learns: address !== null };
    // Whoever still has this address in its row lost it: a holder would have been found.
    if (address !== null && (plan.found === undefined || plan.learns))
      yield* releaseAddress(vantage, address);
    let contextId: string;
    if (plan.found === undefined) {
      contextId = newContextId();
      yield* inTx(sql`INSERT INTO execution_contexts (
          id, target_id, kind, vantage_node_id, vantage_context_id, name, address,
          created_by_observation_id, created_at
        ) VALUES (
          ${contextId}, ${input.targetId}, ${plan.kind}, ${vantage.node},
          ${vantage.context}, ${plan.name}, ${address}, ${input.observationId},
          ${input.at}
        )`);
    } else {
      contextId = plan.found.id;
      if (plan.learns)
        yield* inTx(
          sql`UPDATE execution_contexts SET address = ${address}
               WHERE id = ${contextId}`,
        );
    }
    const known = (yield* inTx(selectReached(from))).find(
      (row) => row.to_context_id === contextId && row.kind === "reaches",
    );
    const relationshipId = known?.id ?? newRelationshipId();
    if (known === undefined)
      yield* inTx(sql`INSERT INTO context_relationships (
          id, target_id, kind, from_node_id, from_context_id, to_context_id, created_at
        ) VALUES (
          ${relationshipId}, ${input.targetId}, 'reaches', ${from.node},
          ${from.context}, ${contextId}, ${input.at}
        )`);
    const resource = input.resource?.trim() ?? "";
    yield* inTx(sql`INSERT INTO relationship_evidence (
        relationship_id, observation_id, position, shows, resource, address, asset_id
      ) VALUES (
        ${relationshipId}, ${input.observationId}, ${input.position}, ${input.shows},
        ${resource === "" ? null : resource}, ${address},
        ${input.via.from === "node" ? input.via.assetId : null}
      )`);
    const written: WrittenConnection = {
      contextId,
      relationshipId,
      created: plan.found === undefined,
      kind: plan.found === undefined ? plan.kind : plan.found.kind,
      name: plan.found === undefined ? plan.name : plan.found.name,
      joinedFrom: meanwhile?.madeBy ?? null,
    };
    return written;
  });

  const selectTargetContexts = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      ...KnownContext.fields,
      ...Origin.fields,
      created_by_observation_id: Schema.String,
      created_at: Schema.Finite,
    }),
    execute: (targetId) =>
      sql`SELECT c.id AS id, c.kind AS kind, c.name AS name, ${heldAddress} AS address,
                 c.vantage_node_id AS node, c.vantage_context_id AS context,
                 c.created_by_observation_id AS created_by_observation_id,
                 c.created_at AS created_at
            FROM execution_contexts c WHERE c.target_id = ${targetId}
           ORDER BY c.created_at, c.id`,
  });

  const selectTargetRelationships = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      id: Schema.String,
      kind: ContextRelationshipKind,
      ...Origin.fields,
      to_context_id: Schema.String,
      created_at: Schema.Finite,
    }),
    execute: (targetId) =>
      sql`SELECT id, kind, from_node_id AS node, from_context_id AS context,
                 to_context_id, created_at
            FROM context_relationships WHERE target_id = ${targetId}
           ORDER BY created_at, id`,
  });

  const selectTargetEvidence = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      relationship_id: Schema.String,
      observation_id: Schema.String,
      position: Schema.Int,
      shows: ConnectionShows,
      resource: Schema.NullOr(Schema.String),
      address: Schema.NullOr(Schema.String),
      asset_id: Schema.NullOr(Schema.String),
      withdrawn_at: Schema.NullOr(Schema.Finite),
      withdrawn_reason: Schema.NullOr(Schema.String),
      goal_id: Schema.NullOr(Schema.String),
      counted: Schema.Int,
      waiting: Schema.Int,
    }),
    execute: (targetId) =>
      sql`SELECT e.relationship_id AS relationship_id, e.observation_id AS observation_id,
                 e.position AS position, e.shows AS shows, e.resource AS resource,
                 e.address AS address, e.asset_id AS asset_id,
                 e.withdrawn_at AS withdrawn_at, e.withdrawn_reason AS withdrawn_reason,
                 (SELECT i.goal_id FROM observations o
                    JOIN intents i ON i.id = o.intent_id
                   WHERE o.id = e.observation_id) AS goal_id,
                 EXISTS (SELECT 1 FROM observation_triage t
                          WHERE t.observation_id = e.observation_id
                            AND t.status = 'pending') AS waiting,
                 EXISTS (SELECT 1 FROM counted_observations o
                          WHERE o.id = e.observation_id) AS counted
            FROM relationship_evidence e
            JOIN context_relationships r ON r.id = e.relationship_id
           WHERE r.target_id = ${targetId}
           ORDER BY e.observation_id, e.position`,
  });

  /**
   * A target's contexts, oldest first, each with its ways in and every piece of evidence,
   * the dismissed and withdrawn ones included: what counts is the reader's to work out.
   */
  const targetContexts = Effect.fn("ContextStore.targetContexts")(
    function* (targetId: string) {
      const contexts = yield* selectTargetContexts(targetId);
      const relationships = yield* selectTargetRelationships(targetId);
      const evidence = yield* selectTargetEvidence(targetId);
      return contexts.map((context): StoredContext => ({
        contextId: context.id,
        kind: context.kind,
        vantage: originOf(context),
        name: context.name,
        address: context.address,
        createdByObservationId: context.created_by_observation_id,
        createdAt: context.created_at,
        waysIn: relationships
          .filter((each) => each.to_context_id === context.id)
          .map((each) => ({
            relationshipId: each.id,
            kind: each.kind,
            from: originOf(each),
            createdAt: each.created_at,
            evidence: evidence
              .filter((row) => row.relationship_id === each.id)
              .map((row) => ({
                observationId: row.observation_id,
                goalId: row.goal_id,
                position: row.position,
                shows: row.shows,
                resource: row.resource,
                address: row.address,
                assetId: row.asset_id,
                counted: row.counted === 1,
                waiting: row.waiting === 1,
                withdrawnAt: row.withdrawn_at,
                withdrawnReason: row.withdrawn_reason,
              })),
          })),
      }));
    },
    Effect.mapError(dbFailure("query")),
  );

  const selectConnectionObservations = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      id: Schema.String,
      sequence: Schema.Int,
      claim: Schema.String,
      recorded_at: Schema.Finite,
      goal_id: Schema.NullOr(Schema.String),
      goal_title: Schema.NullOr(Schema.String),
      dismissed: Schema.Int,
      decided_by: Schema.NullOr(TriageDecider),
      reason: Schema.NullOr(Schema.String),
    }),
    execute: (targetId) =>
      sql`SELECT o.id AS id, o.sequence AS sequence, o.tested_claim AS claim,
                 o.recorded_at AS recorded_at, i.goal_id AS goal_id,
                 g.title AS goal_title, COALESCE(t.status = 'dismissed', 0) AS dismissed,
                 t.decided_by AS decided_by, t.verdict_reason AS reason
            FROM observations /* operator read: dismissed included */ AS o
            LEFT JOIN intents AS i ON i.id = o.intent_id
            LEFT JOIN goals AS g ON g.id = i.goal_id
            LEFT JOIN observation_triage AS t
              ON t.observation_id = o.id AND t.subject = 'observation'
           WHERE o.id IN (SELECT e.observation_id FROM relationship_evidence e
                            JOIN context_relationships r ON r.id = e.relationship_id
                           WHERE r.target_id = ${targetId})
           ORDER BY o.sequence`,
  });

  /** Every observation that speaks of a target's contexts, dismissed ones included. */
  const connectionObservations = Effect.fn(
    "ContextStore.connectionObservations",
  )(
    function* (targetId: string) {
      const rows = yield* selectConnectionObservations(targetId);
      return rows.map((row): ConnectionObservation => ({
        observationId: row.id,
        sequence: row.sequence,
        claim: row.claim,
        goalId: row.goal_id,
        goalTitle: row.goal_title,
        recordedAt: row.recorded_at,
        dismissed:
          row.dismissed === 1
            ? { decidedBy: row.decided_by, reason: row.reason }
            : null,
      }));
    },
    Effect.mapError(dbFailure("query")),
  );

  /** One observation's part in one relationship of a target, and what that leads to. */
  const selectPart = SqlSchema.findAll({
    Request: Schema.Struct({
      targetId: Schema.String,
      relationshipId: Schema.String,
      observationId: Schema.String,
    }),
    Result: Schema.Struct({
      context_id: Schema.String,
      name: Schema.String,
      withdrawn_at: Schema.NullOr(Schema.Finite),
      withdrawn_reason: Schema.NullOr(Schema.String),
    }),
    execute: (input) =>
      sql`SELECT c.id AS context_id, c.name AS name, e.withdrawn_at AS withdrawn_at,
                 e.withdrawn_reason AS withdrawn_reason
            FROM relationship_evidence e
            JOIN context_relationships r ON r.id = e.relationship_id
            JOIN execution_contexts c ON c.id = r.to_context_id
           WHERE e.relationship_id = ${input.relationshipId}
             AND e.observation_id = ${input.observationId}
             AND r.target_id = ${input.targetId}
           ORDER BY e.withdrawn_at IS NOT NULL
           LIMIT 1`,
  });

  /**
   * Takes one observation's part in a relationship back, as the operator: every connection
   * it recorded there stops counting, and stays in the history with the reason. The
   * observation itself is not touched, and what the relationship, its context and an address
   * it gave come to is worked out by the next read. No agent has a way here.
   *
   * Each refusal is a sentence the operator reads as it is, under what was typed. The event
   * (`connection.withdrawn`) goes with the change, so every open page follows it.
   */
  const withdrawConnection = Effect.fn("ContextStore.withdrawConnection")(
    function* (
      host: { readonly targetId: string },
      input: {
        readonly relationshipId: string;
        readonly observationId: string;
        readonly reason: string;
      },
    ) {
      const reason = input.reason.trim();
      if (reason === "")
        return yield* refuse(
          "Not withdrawn: it needs a reason, which stays with the observation.",
        );
      const at = yield* Clock.currentTimeMillis;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [part] = yield* inTx(
              selectPart({
                targetId: host.targetId,
                relationshipId: input.relationshipId,
                observationId: input.observationId,
              }),
            );
            if (part === undefined)
              return yield* refuse(
                "Not withdrawn: this observation has no part in this connection on this target.",
              );
            if (part.withdrawn_at !== null)
              return yield* refuse(
                `Not withdrawn: it was taken back already, with the reason “${part.withdrawn_reason ?? ""}”.`,
              );
            yield* inTx(sql`UPDATE relationship_evidence
                 SET withdrawn_at = ${at}, withdrawn_reason = ${reason}
               WHERE relationship_id = ${input.relationshipId}
                 AND observation_id = ${input.observationId}
                 AND withdrawn_at IS NULL`);
            yield* inTx(
              deps.appendEvent({
                kind: "connection.withdrawn",
                targetId: host.targetId,
                callerScope: `${host.targetId}/operator`,
                intentId: null,
                attemptId: null,
                operation: "withdraw_connection",
                operationId: null,
                subjectId: input.observationId,
                payload: {
                  observationId: input.observationId,
                  reached: part.name,
                  reachedId: part.context_id,
                  wayIn: input.relationshipId,
                  reason,
                },
                recordedAt: at,
              }),
            );
            return { contextId: part.context_id, withdrawnAt: at };
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ConnectionRefused"
              ? error
              : dbFailure("transaction")(error),
          ),
        );
    },
  );

  return {
    /** Checks one connection; inside the caller's transaction. */
    checkConnection,
    /** Writes one connection of one observation; inside the caller's transaction. */
    writeConnection,
    withdrawConnection,
    targetContexts,
    connectionObservations,
  };
});

/** What {@link makeContextOperations} yields. */
export type ContextOperations = Effect.Success<
  ReturnType<typeof makeContextOperations>
>;
