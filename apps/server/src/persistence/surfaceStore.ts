/**
 * The surface tree (`surface_nodes`, `surface_node_assets`, `observation_nodes`,
 * `surface_segment_rules`; migration `0038`, surface tree ST1), as the store reads and writes
 * it. Spread into {@link ObservationStore} like the facts, on the target's one connection.
 * The path grammar and what each protocol's nodes are is in `contracts/surface.ts`.
 *
 * ## Writes
 *
 * Nodes appear from what agents record, in the transaction that records it:
 * {@link SurfaceOperations.placeAsset} is called by `recordAsset`, `importAsset` and each
 * asset link of `record_observation`, and `linkObservationNodes` writes the nodes an
 * observation is recorded on. Neither opens a transaction: both run inside their caller's.
 *
 * **An asset is placed once.** Its REST chain is built from its path the first time it is
 * seen — a rule the operator made, the parent's inferred template for an id-like segment,
 * or a literal node, in that order — and after that the asset stays where it hangs, which is
 * what lets a merge or split move it without the next write moving it back. The one move a
 * write makes is a gRPC declaration: an asset first recorded as a plain endpoint hangs on
 * its method node, and is re-hung on its gRPC method when one is declared. An endpoint is
 * a gRPC method or it carries operations of other protocols, never both: the declaration
 * that would make it both is refused ({@link SurfaceOperations.declarationConflict}).
 *
 * ## The operator's corrections
 *
 * {@link SurfaceOperations.mergeSurfaceNodes} folds sibling REST path nodes into one template
 * and {@link SurfaceOperations.splitSurfaceTemplate} takes raw segments back out. Both
 * re-parent nodes, and both leave a row in `surface_segment_rules` per segment, so what is
 * recorded later lands where the operator put it.
 *
 * A node nothing hangs on — no child, no asset, no observation — is deleted when a move
 * empties it.
 */
import {
  INFERRED_TEMPLATE_KEY,
  OperationProtocol,
  SurfaceLevel,
  isTemplateKey,
  isTemplateName,
  pathSegments,
  segmentKeyOf,
  surfaceHostKeyOf,
  surfaceNodePath,
  type AssetIdentity,
  type ObservationAssetRelation,
  type OperationIdentity,
  type SurfaceNodeView,
} from "@bit/contracts";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { prefixed } from "./identifier";
import { DatabaseError, asDatabaseError } from "./sql";

/**
 * A surface read or correction this store declined, in words the caller can act on.
 *
 * - `unknown_path` — no node of the target has that path; `nearest` names the closest that
 *   exist;
 * - `invalid` — a merge or split the tree cannot do as asked.
 */
export class SurfaceRefused extends Schema.TaggedError<SurfaceRefused>()(
  "SurfaceRefused",
  {
    reason: Schema.Literals(["unknown_path", "invalid"]),
    path: Schema.String,
    nearest: Schema.Array(Schema.String),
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

const dbFailure =
  (operation: "query" | "transaction") =>
  (error: unknown): DatabaseError =>
    error instanceof DatabaseError
      ? error
      : (error as { _tag?: string })._tag === "SqlError"
        ? asDatabaseError(operation)(error as never)
        : new DatabaseError({
            operation,
            reason: "the surface tree could not be read or written",
            cause: error,
          });

const NodeRow = Schema.Struct({
  id: Schema.String,
  target_id: Schema.String,
  parent_id: Schema.NullOr(Schema.String),
  level: SurfaceLevel,
  key: Schema.String,
  protocol: Schema.NullOr(OperationProtocol),
  inferred_template: Schema.Int,
  created_at: Schema.Finite,
});
type NodeRow = typeof NodeRow.Type;

/** How far up a level is: a node asked for at two levels keeps the higher. */
const LEVEL_RANK: Record<SurfaceLevel, number> = {
  namespace: 0,
  operation: 1,
  transport: 2,
  host: 3,
};
const higherLevel = (a: SurfaceLevel, b: SurfaceLevel): SurfaceLevel =>
  LEVEL_RANK[a] >= LEVEL_RANK[b] ? a : b;

/** Where one asset hangs, as the briefing shows it. */
export interface SurfacePlacement {
  /** The node the asset hangs on: what groups assets into one coverage entry. */
  readonly nodeId: string;
  /** The node's method (`GET`), or null for an asset that hangs on a gRPC method. */
  readonly method: string | null;
  /**
   * Where the node is under its host: its path with its templates (`/api/orders/{id}`), or
   * `grpc:/pkg.Service/Method`.
   */
  readonly location: string;
}

/** What the goal briefing reads from the tree: where assets hang, and declared operations. */
export interface SurfaceLinks {
  /** By asset id. An asset with no entry has no node (none should exist). */
  readonly assets: ReadonlyMap<string, SurfacePlacement>;
  /**
   * The operations each observation declared on each asset link, in the order sent, as
   * `protocol:key` — keyed by {@link surfaceLinkKey}. A link with none has no entry.
   */
  readonly operations: ReadonlyMap<string, readonly string[]>;
}

/** The key of one asset link of one observation in {@link SurfaceLinks.operations}. */
export const surfaceLinkKey = (
  observationId: string,
  assetId: string,
  relation: ObservationAssetRelation,
): string => `${observationId} ${assetId} ${relation}`;

/** A tree with nothing in it: what a caller with no tree to read passes. */
export const NO_SURFACE_LINKS: SurfaceLinks = {
  assets: new Map(),
  operations: new Map(),
};

/** One node as loaded, with its place in the tree. */
interface LoadedNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly level: SurfaceLevel;
  readonly key: string;
  readonly protocol: OperationProtocol | null;
  readonly inferred: boolean;
}

interface LoadedAsset {
  readonly assetId: string;
  readonly nodeId: string;
  /** The asset's URL path; null for a host asset. */
  readonly path: string | null;
}

interface LoadedTree {
  readonly nodes: ReadonlyMap<string, LoadedNode>;
  readonly children: ReadonlyMap<string, readonly LoadedNode[]>;
  readonly hosts: readonly LoadedNode[];
  readonly assets: readonly LoadedAsset[];
  /** From the host down to the node, the node included. */
  readonly chainOf: (nodeId: string) => readonly LoadedNode[];
  readonly pathOf: (nodeId: string) => string;
}

/**
 * The parts of a path a nearest match compares: its words, cut at spaces and separators,
 * case aside — a path is matched exactly, but `get …` is nearest to `GET …`.
 */
const pathTokens = (path: string): readonly string[] =>
  path
    .toLowerCase()
    .split(/[\s/.:]+/u)
    .filter((token) => token !== "");

const commonPrefix = (a: string, b: string): number => {
  let index = 0;
  while (index < a.length && index < b.length && a[index] === b[index])
    index += 1;
  return index;
};

/** How many paths a refusal names. */
export const NEAREST_PATHS = 3;

/**
 * The existing paths closest to one that does not exist: most shared words first, fewest
 * words the wanted path lacks, then the longest shared beginning.
 */
export const nearestPaths = (
  wanted: string,
  existing: readonly string[],
  limit: number = NEAREST_PATHS,
): readonly string[] => {
  const tokens = new Set(pathTokens(wanted));
  return existing
    .map((path) => {
      const own = new Set(pathTokens(path));
      let shared = 0;
      for (const token of own) if (tokens.has(token)) shared += 1;
      return {
        path,
        score: shared * 2 - (own.size - shared),
        prefix: commonPrefix(wanted, path),
      };
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.prefix - a.prefix ||
        a.path.length - b.path.length ||
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    )
    .slice(0, limit)
    .map((entry) => entry.path);
};

/** A path as it is matched: trimmed, runs of whitespace as one space. */
const normalisedPath = (path: string): string =>
  path.trim().replace(/\s+/gu, " ");

export const makeSurfaceOperations = Effect.fnUntraced(function* (deps: {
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

  /* ── Statements ────────────────────────────────────────────────────────── */

  /** One child by key. `IS` and not `=`: a host's parent is null. */
  const selectChild = SqlSchema.findOneOption({
    Request: Schema.Struct({
      targetId: Schema.String,
      parentId: Schema.NullOr(Schema.String),
      key: Schema.String,
    }),
    Result: NodeRow,
    execute: ({ targetId, parentId, key }) =>
      sql`SELECT id, target_id, parent_id, level, key, protocol, inferred_template,
                 created_at
            FROM surface_nodes
           WHERE target_id = ${targetId} AND parent_id IS ${parentId}
             AND key = ${key}`,
  });

  const selectNode = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: NodeRow,
    execute: (nodeId) =>
      sql`SELECT id, target_id, parent_id, level, key, protocol, inferred_template,
                 created_at
            FROM surface_nodes WHERE id = ${nodeId}`,
  });

  const selectChildren = SqlSchema.findAll({
    Request: Schema.String,
    Result: NodeRow,
    execute: (parentId) =>
      sql`SELECT id, target_id, parent_id, level, key, protocol, inferred_template,
                 created_at
            FROM surface_nodes WHERE parent_id = ${parentId}
           ORDER BY created_at, id`,
  });

  /** The parent's inferred template: where its next id-like segment goes. */
  const selectInferredChild = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: NodeRow,
    execute: (parentId) =>
      sql`SELECT id, target_id, parent_id, level, key, protocol, inferred_template,
                 created_at
            FROM surface_nodes
           WHERE parent_id = ${parentId} AND inferred_template = 1
           ORDER BY created_at, id LIMIT 1`,
  });

  const selectRule = SqlSchema.findOneOption({
    Request: Schema.Struct({ parentId: Schema.String, segment: Schema.String }),
    Result: Schema.Struct({ node_id: Schema.String }),
    execute: ({ parentId, segment }) =>
      sql`SELECT node_id FROM surface_segment_rules
           WHERE parent_id = ${parentId} AND segment = ${segment}`,
  });

  /** The node an asset hangs on, if it was placed. */
  const selectPlacement = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: NodeRow,
    execute: (assetId) =>
      sql`SELECT n.id AS id, n.target_id AS target_id, n.parent_id AS parent_id,
                 n.level AS level, n.key AS key, n.protocol AS protocol,
                 n.inferred_template AS inferred_template, n.created_at AS created_at
            FROM surface_node_assets a
            JOIN surface_nodes n ON n.id = a.node_id
           WHERE a.asset_id = ${assetId}`,
  });

  /** How much hangs on one node: a node with none of the three is empty. */
  const selectNodeLoad = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({
      children: Schema.Int,
      assets: Schema.Int,
      observations: Schema.Int,
    }),
    execute: (nodeId) =>
      sql`SELECT
            (SELECT COUNT(*) FROM surface_nodes WHERE parent_id = ${nodeId}) AS children,
            (SELECT COUNT(*) FROM surface_node_assets WHERE node_id = ${nodeId}) AS assets,
            (SELECT COUNT(*) FROM observation_nodes WHERE node_id = ${nodeId})
              AS observations`,
  });

  const selectTargetNodes = SqlSchema.findAll({
    Request: Schema.String,
    Result: NodeRow,
    execute: (targetId) =>
      sql`SELECT id, target_id, parent_id, level, key, protocol, inferred_template,
                 created_at
            FROM surface_nodes WHERE target_id = ${targetId}
           ORDER BY created_at, id`,
  });

  const selectTargetPlacements = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      asset_id: Schema.String,
      node_id: Schema.String,
      path: Schema.NullOr(Schema.String),
    }),
    execute: (targetId) =>
      sql`SELECT p.asset_id AS asset_id, p.node_id AS node_id, a.path AS path
            FROM surface_node_assets p
            JOIN assets a ON a.id = p.asset_id
           WHERE a.target_id = ${targetId}
           ORDER BY p.asset_id`,
  });

  /** Every (node, observation) pair of a target, dismissed observations left out. */
  const selectTargetObservationNodes = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      node_id: Schema.String,
      observation_id: Schema.String,
    }),
    execute: (targetId) =>
      sql`SELECT DISTINCT n.node_id AS node_id, n.observation_id AS observation_id
            FROM observation_nodes n
            JOIN counted_observations o ON o.id = n.observation_id
           WHERE o.target_id = ${targetId}`,
  });

  /** The nodes one asset's observation rows sit on. */
  const selectAssetObservationNodes = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ node_id: Schema.String }),
    execute: (assetId) =>
      sql`SELECT DISTINCT node_id FROM observation_nodes
           WHERE asset_id = ${assetId}`,
  });

  /** A goal's observation → node rows, in the order each observation's links were sent. */
  const selectGoalObservationNodes = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      observation_id: Schema.String,
      asset_id: Schema.String,
      node_id: Schema.String,
      relation: Schema.Literals(["tested", "used"]),
    }),
    execute: (goalId) =>
      sql`SELECT n.observation_id AS observation_id, n.asset_id AS asset_id,
                 n.node_id AS node_id, n.relation AS relation
            FROM observation_nodes n
            JOIN counted_observations o ON o.id = n.observation_id
           WHERE o.intent_id IN (SELECT id FROM intents WHERE goal_id = ${goalId})
           ORDER BY n.observation_id, n.position, n.node_id`,
  });

  const selectGoalTarget = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ target_id: Schema.String }),
    execute: (goalId) => sql`SELECT target_id FROM goals WHERE id = ${goalId}`,
  });

  /* ── Node writes (inside the caller's transaction) ─────────────────────── */

  /** One node under a parent, made if it is not there; a node kept at its higher level. */
  const ensureNode = Effect.fnUntraced(function* (input: {
    readonly targetId: string;
    readonly parentId: string | null;
    readonly level: SurfaceLevel;
    readonly key: string;
    readonly protocol: OperationProtocol | null;
    readonly inferred: boolean;
    readonly at: number;
  }) {
    const found = yield* inTx(
      selectChild({
        targetId: input.targetId,
        parentId: input.parentId,
        key: input.key,
      }),
    );
    if (Option.isSome(found)) {
      const level = higherLevel(found.value.level, input.level);
      if (level !== found.value.level) {
        yield* inTx(
          sql`UPDATE surface_nodes SET level = ${level} WHERE id = ${found.value.id}`,
        );
      }
      return found.value.id;
    }
    const id = prefixed("nod");
    yield* inTx(sql`INSERT INTO surface_nodes
        (id, target_id, parent_id, level, key, protocol, inferred_template, created_at)
      VALUES (${id}, ${input.targetId}, ${input.parentId}, ${input.level},
              ${input.key}, ${input.protocol}, ${input.inferred ? 1 : 0}, ${input.at})`);
    return id;
  });

  /**
   * The method node of one endpoint: its path's namespaces under the host, then its method.
   * Each segment goes to the node the operator's rule names, else — when it reads as an id
   * — to the parent's inferred template, else to its own literal node.
   */
  const ensureRestChain = Effect.fnUntraced(function* (input: {
    readonly targetId: string;
    readonly hostNodeId: string;
    readonly path: string;
    readonly method: string;
    readonly at: number;
  }) {
    let parentId = input.hostNodeId;
    for (const segment of pathSegments(input.path)) {
      const rule = yield* inTx(selectRule({ parentId, segment }));
      if (Option.isSome(rule)) {
        parentId = rule.value.node_id;
        continue;
      }
      const { key, inferred } = segmentKeyOf(segment);
      if (inferred) {
        const template = yield* inTx(selectInferredChild(parentId));
        if (Option.isSome(template)) {
          parentId = template.value.id;
          continue;
        }
      }
      parentId = yield* ensureNode({
        targetId: input.targetId,
        parentId,
        level: "namespace",
        key,
        protocol: "rest",
        inferred,
        at: input.at,
      });
      // The node an id-like segment lands in is the parent's inferred template, whoever
      // made it: the flag says where ids go, and it is never left saying otherwise.
      if (inferred) {
        yield* inTx(
          sql`UPDATE surface_nodes SET inferred_template = 1
               WHERE id = ${parentId} AND inferred_template = 0`,
        );
      }
    }
    return yield* ensureNode({
      targetId: input.targetId,
      parentId,
      level: "operation",
      key: input.method,
      protocol: "rest",
      inferred: false,
      at: input.at,
    });
  });

  /** A declared operation's nodes under what carries it; answers the operation's node. */
  const ensureOperationChain = Effect.fnUntraced(function* (input: {
    readonly targetId: string;
    readonly parentId: string;
    readonly operation: OperationIdentity;
    readonly at: number;
  }) {
    let parentId = input.parentId;
    for (const step of input.operation.steps) {
      parentId = yield* ensureNode({
        targetId: input.targetId,
        parentId,
        level: step.level,
        key: step.key,
        protocol: input.operation.protocol,
        inferred: false,
        at: input.at,
      });
    }
    return parentId;
  });

  /**
   * Deletes a node nothing hangs on, then its parent if that emptied it, and so on up. A
   * rule that named a deleted node goes with it.
   */
  const pruneUp = Effect.fnUntraced(function* (start: string | null) {
    let nodeId = start;
    while (nodeId !== null) {
      const node = yield* inTx(selectNode(nodeId));
      if (Option.isNone(node)) return;
      const load = yield* inTx(selectNodeLoad(nodeId));
      if (load.children + load.assets + load.observations > 0) return;
      yield* inTx(
        sql`DELETE FROM surface_segment_rules
             WHERE node_id = ${nodeId} OR parent_id = ${nodeId}`,
      );
      yield* inTx(sql`DELETE FROM surface_nodes WHERE id = ${nodeId}`);
      nodeId = node.value.parent_id;
    }
  });

  /** Moves one asset's observation rows from one node to another. */
  const moveObservationRows = Effect.fnUntraced(function* (
    assetId: string,
    from: string,
    to: string,
  ) {
    // `OR IGNORE`, then the leftovers: a row already on the new node stays one row.
    yield* inTx(
      sql`UPDATE OR IGNORE observation_nodes SET node_id = ${to}
           WHERE asset_id = ${assetId} AND node_id = ${from}`,
    );
    yield* inTx(
      sql`DELETE FROM observation_nodes
           WHERE asset_id = ${assetId} AND node_id = ${from}`,
    );
  });

  /** A node's path, read up its parents: for a write, which has no tree loaded. */
  const nodePath = Effect.fnUntraced(function* (nodeId: string) {
    const chain: NodeRow[] = [];
    let next: string | null = nodeId;
    while (next !== null) {
      const node: Option.Option<NodeRow> = yield* inTx(selectNode(next));
      if (Option.isNone(node)) break;
      chain.unshift(node.value);
      next = node.value.parent_id;
    }
    return surfaceNodePath(chain);
  });

  /**
   * Why one declared operation contradicts where its asset already hangs, or undefined.
   *
   * gRPC is the one protocol that moves an asset: a gRPC method **is** the endpoint, and the
   * asset hangs on it under the host. So an endpoint is a gRPC method or it carries
   * operations of other protocols, never both (ST1 review 1, L1) — re-hanging an asset that
   * carries `graphql` operations would leave the observation rows on them off its chain,
   * and a `graphql` operation below a gRPC method has no path the grammar describes.
   * `graphql` beside `jsonrpc` or `mcp` on one endpoint is no contradiction: a gateway
   * carries both, under one transport.
   */
  const contradictionOf = Effect.fnUntraced(function* (
    placed: NodeRow,
    operation: OperationIdentity,
  ) {
    if (operation.steps.length === 0) return undefined;
    if (operation.protocol === "grpc") {
      if (placed.protocol !== "rest") return undefined;
      const carried = [
        ...new Set(
          (yield* inTx(selectChildren(placed.id)))
            .map((child) => child.protocol)
            .filter((protocol) => protocol !== null && protocol !== "rest"),
        ),
      ];
      return carried.length === 0
        ? undefined
        : `this endpoint already carries ${carried.join(" and ")} operations, so it cannot also be the gRPC method ${operation.key}: a gRPC method is the whole endpoint and carries nothing else. Declare what it carries as ${carried.join(" or ")}, or leave operation out`;
    }
    if (placed.protocol !== "grpc") return undefined;
    const path = yield* nodePath(placed.id);
    const method = path.slice(path.indexOf(" grpc:") + " grpc:".length);
    return `this endpoint is recorded as the gRPC method ${method}, which is the whole endpoint: it carries no ${operation.protocol} operation. Send protocol grpc with key ${method}, or leave operation out`;
  });

  /**
   * Why declaring one operation on an asset would contradict what is recorded of it (see
   * {@link contradictionOf}), or undefined — an asset not placed yet contradicts nothing.
   * Read by `record_asset` and `record_observation` before they write, so the call is
   * refused with the sentence and nothing is written.
   */
  const declarationConflict = Effect.fnUntraced(function* (input: {
    readonly assetId: string;
    readonly operation: OperationIdentity;
  }) {
    const placed = yield* inTx(selectPlacement(input.assetId));
    return Option.isNone(placed)
      ? undefined
      : yield* contradictionOf(placed.value, input.operation);
  });

  /**
   * Places one asset in the tree, in the caller's transaction, and answers the node an
   * observation link to it is recorded on: the declared operation's node, or — with none
   * declared, or `rest` — the node the asset hangs on.
   *
   * - A host asset hangs on its host node.
   * - An endpoint hangs on its method node ({@link ensureRestChain}), placed the first time
   *   it is seen and left there afterwards.
   * - A declared `graphql`, `jsonrpc` or `mcp` operation is added below that node, which is
   *   then a transport.
   * - A declared `grpc` operation is the host's own (`grpc:/…`), and the asset hangs on it:
   *   one first recorded as a plain endpoint is re-hung, with the observation rows it had.
   *
   * Nothing here refuses: a key's grammar was checked by `operationIdentityOf` and a
   * contradicting declaration by {@link declarationConflict}, both before anything was
   * written. A contradiction that still arrives — an observation whose triage outlasted
   * another worker's declaration on the same endpoint — is recorded on the asset's own
   * node, where it hangs, and adds nothing.
   */
  const placeAsset = Effect.fnUntraced(function* (input: {
    readonly targetId: string;
    readonly assetId: string;
    readonly identity: AssetIdentity;
    readonly operation?: OperationIdentity | undefined;
    readonly at: number;
  }) {
    const { targetId, assetId, identity, at } = input;
    const hostNodeId = yield* ensureNode({
      targetId,
      parentId: null,
      level: "host",
      key: surfaceHostKeyOf(identity),
      protocol: null,
      inferred: false,
      at,
    });
    const placed = yield* inTx(selectPlacement(assetId));
    let own: { readonly id: string; readonly level: SurfaceLevel };
    let protocol: OperationProtocol | null;
    let contradicted = false;
    if (Option.isSome(placed)) {
      own = placed.value;
      protocol = placed.value.protocol;
      contradicted =
        input.operation !== undefined &&
        (yield* contradictionOf(placed.value, input.operation)) !== undefined;
    } else {
      const nodeId =
        identity.kind === "host" ||
        identity.path === null ||
        identity.method === null
          ? hostNodeId
          : yield* ensureRestChain({
              targetId,
              hostNodeId,
              path: identity.path,
              method: identity.method,
              at,
            });
      yield* inTx(
        sql`INSERT INTO surface_node_assets (asset_id, node_id)
            VALUES (${assetId}, ${nodeId})`,
      );
      own = {
        id: nodeId,
        level: nodeId === hostNodeId ? "host" : "operation",
      };
      protocol = nodeId === hostNodeId ? null : "rest";
    }

    const operation = input.operation;
    if (
      operation === undefined ||
      operation.steps.length === 0 ||
      identity.kind === "host" ||
      contradicted
    ) {
      return { nodeId: own.id, recordedOn: own.id };
    }
    if (operation.protocol === "grpc") {
      const methodNodeId = yield* ensureOperationChain({
        targetId,
        parentId: hostNodeId,
        operation,
        at,
      });
      if (methodNodeId !== own.id) {
        yield* inTx(
          sql`UPDATE surface_node_assets SET node_id = ${methodNodeId}
               WHERE asset_id = ${assetId}`,
        );
        yield* moveObservationRows(assetId, own.id, methodNodeId);
        yield* pruneUp(own.id);
      }
      return { nodeId: methodNodeId, recordedOn: methodNodeId };
    }
    // The endpoint carries operations the URL does not show: it is their transport.
    if (protocol === "rest" && own.level === "operation") {
      yield* inTx(
        sql`UPDATE surface_nodes SET level = 'transport' WHERE id = ${own.id}`,
      );
    }
    const operationNodeId = yield* ensureOperationChain({
      targetId,
      parentId: own.id,
      operation,
      at,
    });
    return { nodeId: own.id, recordedOn: operationNodeId };
  });

  /**
   * Writes the nodes one observation is recorded on, in its transaction: for each asset
   * link, the node of each operation it declared, or the asset's own node when it declared
   * none. `position` is the order they were sent in.
   */
  const linkObservationNodes = Effect.fnUntraced(function* (input: {
    readonly targetId: string;
    readonly observationId: string;
    readonly links: readonly {
      readonly assetId: string;
      readonly identity: AssetIdentity;
      readonly relation: ObservationAssetRelation;
      readonly operations: readonly OperationIdentity[];
    }[];
    readonly at: number;
  }) {
    let position = 0;
    for (const link of input.links) {
      const declared: readonly (OperationIdentity | undefined)[] =
        link.operations.length === 0 ? [undefined] : link.operations;
      for (const operation of declared) {
        const placed = yield* placeAsset({
          targetId: input.targetId,
          assetId: link.assetId,
          identity: link.identity,
          operation,
          at: input.at,
        });
        yield* inTx(sql`INSERT OR IGNORE INTO observation_nodes
            (observation_id, node_id, relation, position, asset_id)
          VALUES (${input.observationId}, ${placed.recordedOn}, ${link.relation},
                  ${position}, ${link.assetId})`);
        position += 1;
      }
    }
  });

  /* ── Reads ─────────────────────────────────────────────────────────────── */

  const loadTree = Effect.fnUntraced(function* (targetId: string) {
    const rows = yield* query(selectTargetNodes(targetId));
    const placements = yield* query(selectTargetPlacements(targetId));
    const nodes = new Map<string, LoadedNode>();
    const children = new Map<string, LoadedNode[]>();
    const hosts: LoadedNode[] = [];
    for (const row of rows) {
      const node: LoadedNode = {
        id: row.id,
        parentId: row.parent_id,
        level: row.level,
        key: row.key,
        protocol: row.protocol,
        inferred: row.inferred_template === 1,
      };
      nodes.set(node.id, node);
      if (node.parentId === null) hosts.push(node);
      else {
        const list = children.get(node.parentId) ?? [];
        list.push(node);
        children.set(node.parentId, list);
      }
    }
    const chains = new Map<string, readonly LoadedNode[]>();
    const chainOf = (nodeId: string): readonly LoadedNode[] => {
      const known = chains.get(nodeId);
      if (known !== undefined) return known;
      const node = nodes.get(nodeId);
      if (node === undefined) return [];
      const chain =
        node.parentId === null ? [node] : [...chainOf(node.parentId), node];
      chains.set(nodeId, chain);
      return chain;
    };
    const tree: LoadedTree = {
      nodes,
      children,
      hosts,
      assets: placements.map((row) => ({
        assetId: row.asset_id,
        nodeId: row.node_id,
        path: row.path,
      })),
      chainOf,
      pathOf: (nodeId) => surfaceNodePath(chainOf(nodeId)),
    };
    return tree;
  });

  /**
   * The raw path segment an asset has at one REST namespace node above it: its path's
   * segments line up with the namespaces of its chain. Undefined for an asset whose chain
   * is not its URL's (a gRPC method's) or that does not pass through the node.
   */
  const segmentAt = (
    tree: LoadedTree,
    asset: LoadedAsset,
    nodeId: string,
  ): string | undefined => {
    if (asset.path === null) return undefined;
    const namespaces = tree
      .chainOf(asset.nodeId)
      .filter((node) => node.level === "namespace" && node.protocol === "rest");
    const index = namespaces.findIndex((node) => node.id === nodeId);
    if (index === -1) return undefined;
    const segments = pathSegments(asset.path);
    return segments.length === namespaces.length ? segments[index] : undefined;
  };

  const viewsOf = Effect.fnUntraced(function* (
    targetId: string,
    tree: LoadedTree,
  ) {
    const observed = yield* query(selectTargetObservationNodes(targetId));
    const assetsOn = new Map<string, number>();
    const members = new Map<string, Map<string, number>>();
    for (const asset of tree.assets) {
      assetsOn.set(asset.nodeId, (assetsOn.get(asset.nodeId) ?? 0) + 1);
      for (const node of tree.chainOf(asset.nodeId)) {
        if (node.protocol !== "rest" || !isTemplateKey(node.key)) continue;
        const segment = segmentAt(tree, asset, node.id);
        if (segment === undefined) continue;
        const counts = members.get(node.id) ?? new Map<string, number>();
        counts.set(segment, (counts.get(segment) ?? 0) + 1);
        members.set(node.id, counts);
      }
    }
    const observationsOn = new Map<string, Set<string>>();
    for (const row of observed) {
      const set = observationsOn.get(row.node_id) ?? new Set<string>();
      set.add(row.observation_id);
      observationsOn.set(row.node_id, set);
    }
    const byPath = (a: LoadedNode, b: LoadedNode): number => {
      const left = tree.pathOf(a.id);
      const right = tree.pathOf(b.id);
      return left < right ? -1 : left > right ? 1 : 0;
    };
    const views: SurfaceNodeView[] = [];
    // Parents before children; the totals below a node are known once its children are.
    const visit = (
      node: LoadedNode,
      depth: number,
    ): { readonly assets: number; readonly observations: Set<string> } => {
      const index = views.length;
      const own = observationsOn.get(node.id) ?? new Set<string>();
      const below = new Set(own);
      let assetsBelow = assetsOn.get(node.id) ?? 0;
      views.push({
        nodeId: node.id,
        parentId: node.parentId,
        level: node.level,
        protocol: node.protocol,
        key: node.key,
        path: tree.pathOf(node.id),
        depth,
        template: node.protocol === "rest" && isTemplateKey(node.key),
        inferredTemplate: node.inferred,
        members: [...(members.get(node.id) ?? new Map<string, number>())]
          .map(([segment, assets]) => ({ segment, assets }))
          .sort((a, b) =>
            a.segment < b.segment ? -1 : a.segment > b.segment ? 1 : 0,
          ),
        assets: assetsOn.get(node.id) ?? 0,
        observations: own.size,
        assetsBelow: 0,
        observationsBelow: 0,
      });
      for (const child of [...(tree.children.get(node.id) ?? [])].sort(
        byPath,
      )) {
        const under = visit(child, depth + 1);
        assetsBelow += under.assets;
        for (const id of under.observations) below.add(id);
      }
      const view = views[index];
      if (view !== undefined) {
        views[index] = {
          ...view,
          assetsBelow,
          observationsBelow: below.size,
        };
      }
      return { assets: assetsBelow, observations: below };
    };
    for (const host of [...tree.hosts].sort(byPath)) visit(host, 0);
    return views;
  });

  /**
   * A target's surface tree: every node with its path and its counts, parents before their
   * children and siblings by path.
   */
  const surfaceTree = Effect.fn("SurfaceStore.surfaceTree")(function* (
    targetId: string,
  ) {
    const tree = yield* loadTree(targetId);
    return yield* viewsOf(targetId, tree);
  });

  /** The node a path names in a loaded tree, or the refusal that names the nearest paths. */
  const nodeAt = (
    tree: LoadedTree,
    path: string,
  ): Effect.Effect<LoadedNode, SurfaceRefused> => {
    const wanted = normalisedPath(path);
    const paths: string[] = [];
    for (const node of tree.nodes.values()) {
      const own = tree.pathOf(node.id);
      if (own === wanted) return Effect.succeed(node);
      paths.push(own);
    }
    const nearest = nearestPaths(wanted, paths);
    return Effect.fail(
      new SurfaceRefused({
        reason: "unknown_path",
        path,
        nearest,
        detail:
          nearest.length === 0
            ? `No node has the path '${wanted}': this target's tree has no node yet. Nodes appear when an asset or an observation is recorded.`
            : `No node has the path '${wanted}'. The nearest that exist: ${nearest.join("; ")}. Pass a path exactly as bit printed it.`,
      }),
    );
  };

  /**
   * The node one path names, by exact match, or a refusal naming the nearest paths that
   * exist.
   */
  const resolveSurfacePath = Effect.fn("SurfaceStore.resolveSurfacePath")(
    function* (targetId: string, path: string) {
      const tree = yield* loadTree(targetId);
      const node = yield* nodeAt(tree, path);
      const views = yield* viewsOf(targetId, tree);
      const view = views.find((each) => each.nodeId === node.id);
      if (view === undefined) {
        return yield* new DatabaseError({
          operation: "query",
          reason: `surface node ${node.id} was resolved and is not in its tree`,
          cause: node,
        });
      }
      return view;
    },
  );

  /**
   * What the goal briefing reads from the tree (see {@link SurfaceLinks}): where every asset
   * of the goal's target hangs, and the operations the goal's observations declared.
   */
  const surfaceLinksForGoal = Effect.fn("SurfaceStore.surfaceLinksForGoal")(
    function* (goalId: string) {
      const goal = yield* query(selectGoalTarget(goalId));
      if (Option.isNone(goal)) return NO_SURFACE_LINKS;
      const tree = yield* loadTree(goal.value.target_id);
      const labels = new Map<string, SurfacePlacement>();
      /** The node an asset hangs on, without its host. */
      const placementOf = (nodeId: string): SurfacePlacement => {
        const known = labels.get(nodeId);
        if (known !== undefined) return known;
        const chain = tree.chainOf(nodeId);
        const host = chain[0];
        const method = chain.find(
          (node) => node.protocol === "rest" && node.level !== "namespace",
        );
        const placement: SurfacePlacement =
          method === undefined
            ? {
                // A gRPC method: everything after the host and the space.
                nodeId,
                method: null,
                location: surfaceNodePath(chain).slice(
                  (host?.key.length ?? 0) + 1,
                ),
              }
            : {
                nodeId,
                method: method.key,
                location: chain
                  .filter(
                    (node) =>
                      node.level === "namespace" && node.protocol === "rest",
                  )
                  .map((node) => node.key)
                  .join(""),
              };
        labels.set(nodeId, placement);
        return placement;
      };
      const assets = new Map<string, SurfacePlacement>();
      const ownNode = new Map<string, string>();
      for (const asset of tree.assets) {
        if (asset.path === null) continue;
        assets.set(asset.assetId, placementOf(asset.nodeId));
        ownNode.set(asset.assetId, asset.nodeId);
      }
      const rows = yield* query(selectGoalObservationNodes(goalId));
      const operations = new Map<string, string[]>();
      for (const row of rows) {
        const own = ownNode.get(row.asset_id);
        // A row on the asset's own node declared nothing.
        if (own === undefined || own === row.node_id) continue;
        const ownPath = tree.pathOf(own);
        const path = tree.pathOf(row.node_id);
        if (!path.startsWith(`${ownPath} `)) continue;
        const key = surfaceLinkKey(
          row.observation_id,
          row.asset_id,
          row.relation,
        );
        const list = operations.get(key) ?? [];
        list.push(path.slice(ownPath.length + 1));
        operations.set(key, list);
      }
      const links: SurfaceLinks = { assets, operations };
      return links;
    },
  );

  /* ── The operator's corrections ────────────────────────────────────────── */

  const refuse = (path: string, detail: string) =>
    new SurfaceRefused({ reason: "invalid", path, nearest: [], detail });

  /**
   * Folds one node into another: its children (a child the other already has is folded
   * into that one, the rest re-parented), its assets, its observation rows and its rules.
   * Then deletes it.
   *
   * The other "already has" a child by its key — and, for the inferred template, by what it
   * is: a parent has one template its id-like segments land in, so two parents' inferred
   * templates are one after the merge whatever each is named (the other's name stands), and
   * the flag is on the node that results.
   */
  const mergeInto = (
    targetId: string,
    from: string,
    into: string,
  ): Effect.Effect<void, DatabaseError> =>
    Effect.gen(function* () {
      for (const child of yield* inTx(selectChildren(from))) {
        const inferredTwin =
          child.inferred_template === 1
            ? yield* inTx(selectInferredChild(into))
            : Option.none<NodeRow>();
        const twin = Option.isSome(inferredTwin)
          ? inferredTwin
          : yield* inTx(
              selectChild({ targetId, parentId: into, key: child.key }),
            );
        if (Option.isNone(twin)) {
          yield* inTx(
            sql`UPDATE surface_nodes SET parent_id = ${into} WHERE id = ${child.id}`,
          );
          continue;
        }
        const level = higherLevel(twin.value.level, child.level);
        const inferred =
          twin.value.inferred_template === 1 || child.inferred_template === 1;
        yield* inTx(
          sql`UPDATE surface_nodes
                 SET level = ${level}, inferred_template = ${inferred ? 1 : 0}
               WHERE id = ${twin.value.id}`,
        );
        yield* mergeInto(targetId, child.id, twin.value.id);
      }
      yield* inTx(
        sql`UPDATE surface_node_assets SET node_id = ${into} WHERE node_id = ${from}`,
      );
      yield* inTx(
        sql`UPDATE OR IGNORE observation_nodes SET node_id = ${into}
             WHERE node_id = ${from}`,
      );
      yield* inTx(sql`DELETE FROM observation_nodes WHERE node_id = ${from}`);
      // The rules under it move with it; where the other has its own, that one stands.
      yield* inTx(
        sql`UPDATE OR IGNORE surface_segment_rules SET parent_id = ${into}
             WHERE parent_id = ${from}`,
      );
      yield* inTx(
        sql`DELETE FROM surface_segment_rules WHERE parent_id = ${from}`,
      );
      yield* inTx(
        sql`UPDATE surface_segment_rules SET node_id = ${into}
             WHERE node_id = ${from}`,
      );
      yield* inTx(sql`DELETE FROM surface_nodes WHERE id = ${from}`);
    });

  const upsertRule = (
    parentId: string,
    segment: string,
    nodeId: string,
    at: number,
  ) =>
    inTx(sql`INSERT INTO surface_segment_rules (parent_id, segment, node_id, created_at)
      VALUES (${parentId}, ${segment}, ${nodeId}, ${at})
      ON CONFLICT (parent_id, segment) DO UPDATE SET node_id = excluded.node_id`);

  const operatorEvent = (
    targetId: string,
    kind: string,
    operation: string,
    nodeId: string,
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
        subjectId: nodeId,
        payload: { nodeId, ...payload },
        recordedAt: at,
      }),
    );

  /** A REST path node an operator may merge or split: a namespace made from a URL. */
  const isRestNamespace = (node: LoadedNode): boolean =>
    node.level === "namespace" && node.protocol === "rest";

  /**
   * A parent with no inferred template and a template named `{id}`: that one is it. An
   * id-like segment recorded next would land there by its name, so the flag says so now —
   * whether the operator made `{id}` out of literals, renamed a template to it, or split
   * the inferred one away beside it. Where another template already takes the ids, a
   * template named `{id}` stays the operator's own and takes only what was merged into it.
   */
  const adoptInference = (parentId: string) =>
    inTx(sql`UPDATE surface_nodes SET inferred_template = 1
        WHERE parent_id = ${parentId} AND key = ${INFERRED_TEMPLATE_KEY}
          AND level = 'namespace' AND protocol = 'rest'
          AND NOT EXISTS (SELECT 1 FROM surface_nodes other
                           WHERE other.parent_id = ${parentId}
                             AND other.inferred_template = 1)`);

  /** By template node: the raw segments the assets under it have at its place. */
  const templateMembers = (
    tree: LoadedTree,
  ): ReadonlyMap<string, ReadonlySet<string>> => {
    const members = new Map<string, Set<string>>();
    for (const asset of tree.assets) {
      for (const node of tree.chainOf(asset.nodeId)) {
        if (!isRestNamespace(node) || !isTemplateKey(node.key)) continue;
        const segment = segmentAt(tree, asset, node.id);
        if (segment === undefined) continue;
        const set = members.get(node.id) ?? new Set<string>();
        set.add(segment);
        members.set(node.id, set);
      }
    }
    return members;
  };

  /**
   * The corrections two merged subtrees disagree on (ST1 review 1, L3): a raw segment that
   * is its own literal node under one of the nodes becoming one, and a member of a template
   * under another. Merging them would leave that segment both — literal for one's assets, in
   * the template for the other's — so the merge is refused and the operator makes them
   * agree first. `group` are nodes that become one node; what is below them is paired the
   * way {@link mergeInto} pairs it, by key and the inferred templates together.
   */
  const mergeConflict = (
    tree: LoadedTree,
    members: ReadonlyMap<string, ReadonlySet<string>>,
    group: readonly LoadedNode[],
  ):
    | {
        readonly segment: string;
        readonly literal: LoadedNode;
        readonly template: LoadedNode;
      }
    | undefined => {
    if (group.length < 2) return undefined;
    const children = group
      .flatMap((node) => tree.children.get(node.id) ?? [])
      .filter(isRestNamespace);
    for (const literal of children) {
      if (isTemplateKey(literal.key)) continue;
      const segment = literal.key.slice(1);
      const template = children.find(
        (node) =>
          isTemplateKey(node.key) &&
          node.parentId !== literal.parentId &&
          members.get(node.id)?.has(segment) === true,
      );
      if (template !== undefined) return { segment, literal, template };
    }
    // The inferred templates are one node, with whatever shares a name with one of them.
    const inferredKeys = new Set(
      children.filter((node) => node.inferred).map((node) => node.key),
    );
    const paired = new Map<string, LoadedNode[]>();
    for (const child of children) {
      const key = inferredKeys.has(child.key) ? "{inferred}" : child.key;
      paired.set(key, [...(paired.get(key) ?? []), child]);
    }
    for (const nodes of paired.values()) {
      const found = mergeConflict(tree, members, nodes);
      if (found !== undefined) return found;
    }
    return undefined;
  };

  /**
   * Merges REST path nodes under one parent into one template (the operator's correction).
   *
   * The template is the sibling already named as asked, else a template among the merged
   * (renamed when a name was given), else a new node `{name}` — `{id}` when no name was
   * given. Every other merged node is folded into it ({@link mergeInto}), and each literal
   * segment gets a rule, so an asset recorded later under that segment lands in the
   * template. Answers the template's path.
   *
   * **Where id-like segments land** (`inferred_template`) follows the merge: the template is
   * the parent's inferred one when any merged node was, in whatever order the paths were
   * given, and a template named `{id}` is it when the parent has no other
   * ({@link adoptInference}). So no merge makes a second template for ids to go to.
   *
   * Subtrees that disagree about a segment are not merged ({@link mergeConflict}).
   */
  const mergeSurfaceNodes = Effect.fn("SurfaceStore.mergeSurfaceNodes")(
    function* (
      targetId: string,
      input: { readonly paths: readonly string[]; readonly name?: string },
    ) {
      return yield* transaction(
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis;
          const tree = yield* loadTree(targetId);
          const first = input.paths[0];
          if (first === undefined) {
            return yield* refuse(
              "",
              "A merge needs at least one node path: the path segments that are one template. Nothing was changed.",
            );
          }
          const merged: LoadedNode[] = [];
          for (const path of input.paths) {
            const node = yield* nodeAt(tree, path);
            if (merged.some((each) => each.id === node.id)) continue;
            if (!isRestNamespace(node) || node.key === "/") {
              return yield* refuse(
                path,
                `${tree.pathOf(node.id)} is not a path segment: only the segments of a URL path are merged into a template, like 127.0.0.1:8080/users/alice and 127.0.0.1:8080/users/bob. Nothing was changed.`,
              );
            }
            merged.push(node);
          }
          const parentId = merged[0]?.parentId ?? null;
          const stray = merged.find((node) => node.parentId !== parentId);
          if (parentId === null || stray !== undefined) {
            return yield* refuse(
              stray === undefined ? first : tree.pathOf(stray.id),
              `Only segments at the same place of a path are one template: ${merged.map((node) => tree.pathOf(node.id)).join(" and ")} are not under the same node. Nothing was changed.`,
            );
          }
          const name = input.name?.trim();
          if (name !== undefined && !isTemplateName(name)) {
            return yield* refuse(
              first,
              `'${name}' cannot name a template: use letters, digits and underscores, like id or order_id. Nothing was changed.`,
            );
          }
          const templates = merged.filter((node) => isTemplateKey(node.key));
          const key =
            name === undefined
              ? (templates[0]?.key ?? INFERRED_TEMPLATE_KEY)
              : `/{${name}}`;
          const sibling = (tree.children.get(parentId) ?? []).find(
            (node) => node.key === key,
          );
          const conflict = mergeConflict(tree, templateMembers(tree), [
            ...merged,
            ...(sibling === undefined ||
            merged.some((node) => node.id === sibling.id)
              ? []
              : [sibling]),
          ]);
          if (conflict !== undefined) {
            const literal = tree.pathOf(conflict.literal.id);
            const template = tree.pathOf(conflict.template.id);
            return yield* refuse(
              first,
              `These disagree about the segment '${conflict.segment}': it is its own node at ${literal} and inside the template ${template}. Merged, it would be both. Make them agree first — split '${conflict.segment}' out of ${template}, or merge ${literal} into the template beside it — then merge again. Nothing was changed.`,
            );
          }
          let templateId: string;
          if (sibling !== undefined) {
            templateId = sibling.id;
            if (merged.length === 1 && merged[0]?.id === sibling.id) {
              return yield* refuse(
                first,
                `${tree.pathOf(sibling.id)} is already that template: name the segments to merge into it, or give it another name. Nothing was changed.`,
              );
            }
          } else if (templates[0] !== undefined) {
            templateId = templates[0].id;
            yield* inTx(
              sql`UPDATE surface_nodes SET key = ${key} WHERE id = ${templateId}`,
            );
          } else {
            templateId = yield* ensureNode({
              targetId,
              parentId,
              level: "namespace",
              key,
              protocol: "rest",
              inferred: false,
              at,
            });
          }
          for (const node of merged) {
            if (node.id === templateId) continue;
            if (!isTemplateKey(node.key)) {
              yield* upsertRule(parentId, node.key.slice(1), templateId, at);
            }
            yield* mergeInto(targetId, node.id, templateId);
          }
          // Where ids land is the template's now if it was any merged node's: the flag
          // follows the segments, in whatever order the paths were given.
          if (merged.some((node) => node.inferred)) {
            yield* inTx(
              sql`UPDATE surface_nodes SET inferred_template = 1
                   WHERE id = ${templateId}`,
            );
          }
          yield* adoptInference(parentId);
          const after = yield* loadTree(targetId);
          const path = after.pathOf(templateId);
          yield* operatorEvent(
            targetId,
            "surface.merged",
            "merge_surface_nodes",
            templateId,
            { merged: merged.map((node) => tree.pathOf(node.id)), into: path },
            at,
          );
          return path;
        }),
      );
    },
  );

  /**
   * Splits raw path segments out of a template (the operator's correction).
   *
   * Each segment becomes a literal node beside the template. The assets recorded under that
   * segment move below it, onto a copy of the nodes they hung on, with their observation
   * rows; a node that loses its last asset is folded into its copy, and what is left empty
   * is deleted. Each segment gets a rule, so it stays literal for what is recorded later.
   * Answers the literal nodes' paths.
   */
  const splitSurfaceTemplate = Effect.fn("SurfaceStore.splitSurfaceTemplate")(
    function* (
      targetId: string,
      input: { readonly path: string; readonly segments: readonly string[] },
    ) {
      return yield* transaction(
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis;
          const tree = yield* loadTree(targetId);
          const template = yield* nodeAt(tree, input.path);
          const templatePath = tree.pathOf(template.id);
          const parentId = template.parentId;
          if (
            !isRestNamespace(template) ||
            !isTemplateKey(template.key) ||
            parentId === null
          ) {
            return yield* refuse(
              input.path,
              `${templatePath} is not a template: a split takes raw segments out of a node like 127.0.0.1:8080/orders/{id}. Nothing was changed.`,
            );
          }
          // The assets under the template, by the raw segment each has at its place.
          const bySegment = new Map<string, LoadedAsset[]>();
          for (const asset of tree.assets) {
            const segment = segmentAt(tree, asset, template.id);
            if (segment === undefined) continue;
            const list = bySegment.get(segment) ?? [];
            list.push(asset);
            bySegment.set(segment, list);
          }
          const segments = [...new Set(input.segments)];
          const known = [...bySegment.keys()].sort();
          const missing = segments.find((segment) => !bySegment.has(segment));
          if (segments.length === 0 || missing !== undefined) {
            return yield* refuse(
              input.path,
              `${
                missing === undefined
                  ? "A split names the raw segments to take out"
                  : `No asset under ${templatePath} has the segment '${missing}'`
              }. Its segments: ${known.length === 0 ? "none" : known.join(", ")}. Nothing was changed.`,
            );
          }
          /** The copy of a chain of nodes under another parent, made where missing. */
          const mirror = Effect.fnUntraced(function* (
            chain: readonly LoadedNode[],
            under: string,
          ) {
            let mirrorParent = under;
            for (const node of chain) {
              // An inferred template's copy is the inferred template there, if one is.
              const inferredCopy = node.inferred
                ? yield* inTx(selectInferredChild(mirrorParent))
                : Option.none<NodeRow>();
              const copy = Option.isSome(inferredCopy)
                ? inferredCopy.value.id
                : yield* ensureNode({
                    targetId,
                    parentId: mirrorParent,
                    level: node.level,
                    key: node.key,
                    protocol: node.protocol,
                    inferred: node.inferred,
                    at,
                  });
              // The operator's rules that name this node hold for its copy too.
              if (node.parentId !== null) {
                yield* inTx(sql`INSERT OR IGNORE INTO surface_segment_rules
                    (parent_id, segment, node_id, created_at)
                  SELECT ${mirrorParent}, segment, ${copy}, created_at
                    FROM surface_segment_rules
                   WHERE parent_id = ${node.parentId} AND node_id = ${node.id}`);
              }
              mirrorParent = copy;
            }
            return mirrorParent;
          });
          /** The nodes strictly below one node, down to another below it. */
          const below = (from: string, to: string): readonly LoadedNode[] => {
            const chain = tree.chainOf(to);
            const index = chain.findIndex((node) => node.id === from);
            return index === -1 ? [] : chain.slice(index + 1);
          };
          const literals: string[] = [];
          for (const segment of segments) {
            const literalId = yield* ensureNode({
              targetId,
              parentId,
              level: "namespace",
              key: `/${segment}`,
              protocol: "rest",
              inferred: false,
              at,
            });
            yield* upsertRule(parentId, segment, literalId, at);
            /** The copy of each node an asset of this segment hung on. */
            const copies = new Map<string, string>();
            for (const asset of bySegment.get(segment) ?? []) {
              const copy = yield* mirror(
                below(template.id, asset.nodeId),
                literalId,
              );
              copies.set(asset.nodeId, copy);
              yield* inTx(
                sql`UPDATE surface_node_assets SET node_id = ${copy}
                     WHERE asset_id = ${asset.assetId}`,
              );
              for (const row of yield* inTx(
                selectAssetObservationNodes(asset.assetId),
              )) {
                // On the asset's node, or on an operation declared below it.
                const declared = below(asset.nodeId, row.node_id);
                if (row.node_id !== asset.nodeId && declared.length === 0)
                  continue;
                yield* moveObservationRows(
                  asset.assetId,
                  row.node_id,
                  yield* mirror(declared, copy),
                );
              }
            }
            for (const [nodeId, copy] of copies) {
              const load = yield* inTx(selectNodeLoad(nodeId));
              if (load.assets > 0) continue;
              // Its last asset left: what was declared below it goes with that asset.
              const parent = tree.nodes.get(nodeId)?.parentId ?? null;
              yield* mergeInto(targetId, nodeId, copy);
              yield* pruneUp(parent);
            }
            literals.push(literalId);
          }
          yield* adoptInference(parentId);
          const after = yield* loadTree(targetId);
          const paths = literals.map((id) => after.pathOf(id));
          yield* operatorEvent(
            targetId,
            "surface.split",
            "split_surface_template",
            template.id,
            { template: templatePath, segments, into: paths },
            at,
          );
          return paths;
        }),
      );
    },
  );

  return {
    /** Places one asset in the tree; inside the caller's transaction. */
    placeAsset,
    /** Why a declared operation contradicts its asset's place; inside the caller's. */
    declarationConflict,
    /** One node's path; inside the caller's transaction. */
    nodePath,
    /** Writes the nodes one observation is recorded on; inside the caller's transaction. */
    linkObservationNodes,
    surfaceTree,
    resolveSurfacePath,
    surfaceLinksForGoal,
    mergeSurfaceNodes,
    splitSurfaceTemplate,
  };
});

/** What {@link makeSurfaceOperations} yields: the surface tree's reads and writes. */
export type SurfaceOperations = Effect.Success<
  ReturnType<typeof makeSurfaceOperations>
>;
