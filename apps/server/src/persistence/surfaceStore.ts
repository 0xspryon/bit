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
 * its method node, and is re-hung on its gRPC method when one is declared — under the REST
 * namespace of the prefix its path has before `/package.Service/Method`, or under the host
 * when it has none (surface tree ST3a). Once it hangs on a gRPC method it stays there too.
 * An endpoint is a gRPC method or it carries operations of other protocols, never both: the
 * declaration that would make it both is refused
 * ({@link SurfaceOperations.declarationConflict}).
 *
 * ## The operator's corrections
 *
 * {@link SurfaceOperations.mergeSurfaceNodes} folds sibling REST path nodes into one template
 * and {@link SurfaceOperations.splitSurfaceTemplate} takes raw segments back out. Both
 * re-parent nodes, and both leave a row in `surface_segment_rules` per segment, so what is
 * recorded later lands where the operator put it.
 *
 * A node made from a URL that nothing hangs on — no child, no asset, no observation — is
 * deleted when a move empties it; an intent that named it then names its parent (a host an
 * intent names is kept). A declared operation node is never deleted for being
 * empty: one declared with `record_asset` has no row on it from the start, so "nothing on
 * it" does not mean "nothing declared it". After a split, the operations declared under the
 * template's endpoint therefore stay there, also those that only the moved asset's
 * observations named; they go with the asset only when it was the endpoint's last.
 *
 * ## Intents and the reads (surface tree ST2)
 *
 * An intent names the nodes it is about (`intent_nodes`, migration `0039`):
 * {@link SurfaceOperations.writeIntentNodes} resolves the paths and writes the rows in the
 * transaction that creates the intent, and every move of a node above moves its rows. An
 * intent made while the tree was empty names none, and is given a host by the write that
 * makes the target's first one, in its transaction (`nameFirstHosts`): the hosts an
 * observation tested, else every host the write made.
 * {@link SurfaceOperations.nodeObservations} is what the two read tools answer from — the
 * goal's observations recorded on one node, or on its ancestors — and
 * {@link SurfaceOperations.surfaceStructure} is the tree as one goal sees it. All three read
 * the tree: an `asset.recorded` event's `node` is a record of what a write did, not of where
 * anything is now.
 *
 * ## Ways in to execution contexts (round contexts1)
 *
 * A node may be the way in to a context, and a host the place one is seen from
 * (`contextStore.ts`). Both hold the node against a prune. A merge moves the ways in to the
 * surviving node (`relationshipsFollow`); a split and a gRPC declaration move the evidence
 * that came through the asset they move (`moveEvidence`).
 */
import {
  INFERRED_TEMPLATE_KEY,
  OperationProtocol,
  SurfaceLevel,
  isMemberRefusal,
  isTemplateKey,
  isTemplateName,
  memberHangsOnHost,
  memberKeyOf,
  pathSegments,
  segmentKeyOf,
  surfaceHostKeyOf,
  surfaceNodePath,
  type AssetIdentity,
  type MemberIdentity,
  type ObservationAssetRelation,
  type OperationIdentity,
  type SurfaceNodeStep,
  type SurfaceNodeCounts,
  type SurfaceNodeView,
  type SurfaceStructureNode,
} from "@bit/contracts";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import type { ConstraintChange, ConstraintNotice } from "./constraintStore";
import type { FactChange } from "./factStore";
import { newRelationshipId, prefixed } from "./identifier";
import { REFUSED_OBSERVATION_SQL } from "./refused";
import { DatabaseError, asDatabaseError } from "./sql";

/**
 * What a write that moved a node's rules or facts with it (a gRPC re-declaration) hands its
 * caller to tell running workers after its commit: a constraint's change or a fact's
 * (surface tree ST4). Told apart by `constraint` / `fact`.
 */
export type TreeChange = ConstraintChange | FactChange;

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

/** A node's questions, all and open ({@link SurfaceStructureNode.openQuestions}). */
const NodeQuestionsRow = Schema.Struct({
  node_id: Schema.String,
  questions: Schema.Int,
  open_questions: Schema.Int,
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
  member: -1,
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
   * `grpc:/pkg.Service/Method` — after the prefix a gateway serves it under, when it has
   * one: `/api/grpc grpc:/pkg.Service/Method`.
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
  /**
   * The asset by its own raw path, in the two forms an agent has seen it: the tree's
   * (`GET 127.0.0.1:8080/api/orders/101`) and its identity's, with the scheme. Empty for a
   * host asset, whose raw path is its node's.
   */
  readonly raw: readonly string[];
}

/** One node in tree order ({@link SurfaceOperations.surfaceNodeOrder}). */
export interface OrderedNode {
  readonly nodeId: string;
  readonly parentId: string | null;
  readonly path: string;
}

/** One node a read or an intent names: its id and its path as the tree stands. */
export interface NamedNode {
  readonly nodeId: string;
  readonly path: string;
}

/** What {@link SurfaceOperations.nodeObservations} answers. */
export interface NodeObservations {
  /** The node the path named. */
  readonly node: NamedNode;
  /**
   * The nodes that were read, nearest first: the node itself, or its ancestors from its
   * parent up — as many as `depth` asked for, to the host when it asked for none.
   */
  readonly read: readonly NamedNode[];
  /** The goal's observations recorded on those nodes, each once per node, by sequence. */
  readonly rows: readonly {
    readonly observationId: string;
    readonly sequence: number;
    readonly nodeId: string;
  }[];
  /**
   * For a read of the node itself: its children that have observations of the goal on or
   * below them, with how many, by path. Empty for an ancestor read.
   */
  readonly below: readonly {
    readonly path: string;
    readonly observations: number;
  }[];
}

/** One place of the tree whose segments a butler judges ({@link SurfaceOperations.mergePlaces}). */
export interface MergePlace {
  /** The path of the node the segments are under. */
  readonly parent: string;
  /** Its literal segments, as a request sent them. */
  readonly segments: readonly string[];
  /** The templates already there, `{id}`. */
  readonly templates: readonly string[];
  /** When the newest of the segments was made a node. */
  readonly newest: number;
}

interface LoadedTree {
  readonly nodes: ReadonlyMap<string, LoadedNode>;
  readonly children: ReadonlyMap<string, readonly LoadedNode[]>;
  readonly hosts: readonly LoadedNode[];
  readonly assets: readonly LoadedAsset[];
  /** The segment rules: by parent, the node each raw path segment falls to there. */
  readonly rules: ReadonlyMap<string, ReadonlyMap<string, string>>;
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

/** The REST namespaces under a parent. */
const namespacesUnder = (
  tree: LoadedTree,
  parentId: string,
): readonly LoadedNode[] =>
  (tree.children.get(parentId) ?? []).filter(
    (child) => child.level === "namespace" && child.protocol === "rest",
  );

/**
 * The child one raw path segment falls to under a parent, or undefined when none holds it:
 * what `ensureRestNamespaces` writes by, read from a loaded tree — the child of exactly that
 * segment, its rule, else the parent's id template for an id-like one. Saving and every
 * lookup of a path read a segment by this one order (round graphids).
 */
const segmentChild = (
  tree: LoadedTree,
  parentId: string,
  segment: string,
): LoadedNode | undefined => {
  const { key, inferred } = segmentKeyOf(segment);
  const children = namespacesUnder(tree, parentId);
  return (
    children.find((child) => child.key === `/${segment}`) ??
    tree.nodes.get(tree.rules.get(parentId)?.get(segment) ?? "") ??
    (inferred ? children.find((child) => child.inferred) : undefined) ??
    children.find((child) => child.key === key)
  );
};

/** `METHOD host:port/path …`, cut into its method, host, REST path and what follows. */
const PATH_PARTS = /^([A-Z][A-Z-]* )?([^\s/]+)(\/\S*)?( .*)?$/u;

/**
 * A path as the tree spells it now (round graphids): its REST segments walked from the host
 * as {@link segmentChild} saves them, so an id as a request sent it, and a path from before
 * a merge, name the node that holds them today. A `{name}` no child has names the one
 * template at its place; with several there, `several` lists them, since the name does not
 * say which. From the first segment nothing holds, the rest is spelled as it would be saved.
 */
const pathAsKept = (
  tree: LoadedTree,
  wanted: string,
): { readonly path: string; readonly several?: readonly string[] } => {
  const parts = PATH_PARTS.exec(wanted);
  const [, method = "", hostKey = "", path, after = ""] = parts ?? [];
  const host = tree.hosts.find((each) => each.key === hostKey);
  if (host === undefined || path === undefined) return { path: wanted };
  const keys: string[] = [];
  let at: string | undefined = host.id;
  for (const segment of pathSegments(path)) {
    let child: LoadedNode | undefined =
      at === undefined ? undefined : segmentChild(tree, at, segment);
    if (
      at !== undefined &&
      child === undefined &&
      isTemplateKey(`/${segment}`)
    ) {
      const templates: readonly LoadedNode[] = namespacesUnder(tree, at).filter(
        (each) => isTemplateKey(each.key),
      );
      if (templates.length > 1)
        return {
          path: wanted,
          several: templates.map((each) => tree.pathOf(each.id)).sort(),
        };
      child = templates[0];
    }
    at = child?.id;
    keys.push(child?.key ?? segmentKeyOf(segment).key);
  }
  return { path: `${method}${hostKey}${keys.join("")}${after}` };
};

/**
 * A path as it is matched: trimmed, runs of whitespace as one space, and a host written as a
 * URL (`GET https://shop.test/cart`) as the tree spells it, `GET shop.test:443/cart`. An
 * agent that copies the URL it has just sent names the same node.
 */
export const normalisedPath = (path: string): string =>
  path
    .trim()
    .replace(/\s+/gu, " ")
    .replace(
      /^([A-Z]+ )?(https?):\/\/([^/ ]+)/u,
      (_, method: string | undefined, scheme: string, host: string) =>
        `${method ?? ""}${host.toLowerCase()}${/:\d+$/u.test(host) ? "" : scheme === "https" ? ":443" : ":80"}`,
    );

export const makeSurfaceOperations = Effect.fnUntraced(function* (deps: {
  readonly appendEvent: AppendEvent;
  /**
   * The goals whose observations a goal reads (surface tree ST4): itself, then the goals it
   * is linked to read — `goalReadsStore.ts`'s one query (ST4 fix 1, RV-N1).
   */
  readonly readableGoals: (
    goalId: string,
  ) => Effect.Effect<readonly string[], DatabaseError>;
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

  /**
   * How much hangs on one node: a node with none of the first four is empty, and one an
   * untested dimension is about (`dimensions`, encv) is not empty either. `constraints`
   * counts the live constraints on it — pending, waiting for the operator or approved
   * (surface tree ST3b-2; ST3c, L5): a rule is about a place, and the place stays while the
   * rule can still bind someone. A retired or rejected one does not hold it. `facts`
   * counts the approved facts on it (surface tree ST4), which hold it the same way. `intents`
   * is how many intents name it, which does not keep a node — see {@link pruneUp}.
   * `contexts` counts the ways in from it and the contexts seen from it (round contexts1),
   * whatever became of their evidence: both name the node, and neither has another place.
   */
  const selectNodeLoad = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({
      children: Schema.Int,
      assets: Schema.Int,
      observations: Schema.Int,
      constraints: Schema.Int,
      facts: Schema.Int,
      intents: Schema.Int,
      dimensions: Schema.Int,
      contexts: Schema.Int,
    }),
    execute: (nodeId) =>
      sql`SELECT
            (SELECT COUNT(*) FROM surface_nodes WHERE parent_id = ${nodeId}) AS children,
            (SELECT COUNT(*) FROM surface_node_assets WHERE node_id = ${nodeId}) AS assets,
            (SELECT COUNT(*) FROM observation_nodes WHERE node_id = ${nodeId})
              + (SELECT COUNT(*) FROM observation_placements WHERE node_id = ${nodeId})
              AS observations,
            (SELECT COUNT(*) FROM constraints WHERE node_id = ${nodeId}
                AND status IN ('pending', 'operator_review', 'approved')) AS constraints,
            (SELECT COUNT(*) FROM facts WHERE node_id = ${nodeId}
                AND status = 'approved') AS facts,
            (SELECT COUNT(*) FROM intent_nodes WHERE node_id = ${nodeId}) AS intents,
            (SELECT COUNT(*) FROM observation_dimensions WHERE node_id = ${nodeId})
              AS dimensions,
            (SELECT COUNT(*) FROM context_relationships WHERE from_node_id = ${nodeId})
              + (SELECT COUNT(*) FROM execution_contexts
                  WHERE vantage_node_id = ${nodeId}) AS contexts`,
  });

  /**
   * How many live constraints and approved facts (surface tree ST4) sit on one node or
   * anywhere below it.
   */
  const rulesUnder = (nodeId: string) =>
    inTx(
      sql<{ count: number }>`WITH RECURSIVE below(id) AS (
            SELECT ${nodeId}
            UNION ALL
            SELECT child.id FROM surface_nodes child
              JOIN below ON child.parent_id = below.id
          )
          SELECT (SELECT COUNT(*) FROM constraints
                   WHERE node_id IN (SELECT id FROM below)
                     AND status IN ('pending', 'operator_review', 'approved'))
               + (SELECT COUNT(*) FROM facts
                   WHERE node_id IN (SELECT id FROM below) AND status = 'approved')
                 AS count`,
    ).pipe(Effect.map((rows) => Number(rows[0]?.count ?? 0)));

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
      method: Schema.NullOr(Schema.String),
      host: Schema.String,
      port: Schema.Int,
      identity: Schema.String,
    }),
    execute: (targetId) =>
      sql`SELECT p.asset_id AS asset_id, p.node_id AS node_id, a.path AS path,
                 a.method AS method, a.host AS host, a.port AS port,
                 a.identity AS identity
            FROM surface_node_assets p
            JOIN assets a ON a.id = p.asset_id
           WHERE a.target_id = ${targetId}
           ORDER BY p.asset_id`,
  });

  const selectTargetRules = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      parent_id: Schema.String,
      segment: Schema.String,
      node_id: Schema.String,
    }),
    execute: (targetId) =>
      sql`SELECT r.parent_id AS parent_id, r.segment AS segment, r.node_id AS node_id
            FROM surface_segment_rules r
            JOIN surface_nodes n ON n.id = r.parent_id
           WHERE n.target_id = ${targetId}`,
  });

  const readableGoalIds = deps.readableGoals;

  /**
   * What an observation is **on**, for every read of observations by node: the nodes its
   * tested links landed on, and the node its worker placed it on (round ptree) — a
   * namespace no asset hangs on among them, which is how a claim about `/api/admin` is read
   * on `/api/admin` and, by the ancestor read, from every node below it.
   */
  const testedOrPlaced = sql`(SELECT observation_id, node_id FROM observation_nodes
                               WHERE relation = 'tested'
                              UNION
                              SELECT observation_id, node_id FROM observation_placements)`;

  /**
   * The observations of some goals (a goal and those it reads) on some nodes: one row per
   * (observation, node), by sequence. An observation is on the nodes it **tested**. One that
   * only passed through a node — every observation logs in — is not on it, or the login node
   * would hold the whole goal.
   */
  const selectGoalObservationsOnNodes = (
    goalIds: readonly string[],
    nodeIds: readonly string[],
  ) =>
    sql<{
      readonly observation_id: string;
      readonly sequence: number;
      readonly node_id: string;
    }>`SELECT DISTINCT o.id AS observation_id, o.sequence AS sequence,
              n.node_id AS node_id
         FROM ${testedOrPlaced} n
         JOIN counted_observations o ON o.id = n.observation_id
         JOIN intents i ON i.id = o.intent_id
        WHERE i.goal_id IN ${sql.in(goalIds)}
          AND n.node_id IN ${sql.in(nodeIds)}
        ORDER BY o.sequence, n.node_id`;

  /**
   * Every (node, observation) pair of some goals (a goal and those it reads, ST4): tested
   * links, dismissed observations left out.
   */
  const selectGoalNodeObservations = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: Schema.Struct({
      node_id: Schema.String,
      observation_id: Schema.String,
    }),
    execute: (goalIds) =>
      sql`SELECT DISTINCT n.node_id AS node_id, n.observation_id AS observation_id
            FROM ${testedOrPlaced} n
            JOIN counted_observations o ON o.id = n.observation_id
            JOIN intents i ON i.id = o.intent_id
           WHERE i.goal_id IN ${sql.in(goalIds)}`,
  });

  /**
   * How many untested dimensions of some goals' observations are about each node, and how
   * many of them are open: no observation has addressed one with evidence (fun fix 1, n2;
   * the briefing's `addressedWithEvidence`).
   */
  const selectGoalNodeQuestions = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: NodeQuestionsRow,
    execute: (goalIds) =>
      sql`SELECT d.node_id AS node_id, COUNT(*) AS questions,
                 SUM(CASE WHEN EXISTS (
                   SELECT 1 FROM observation_dimension_links l
                     JOIN counted_observations a ON a.id = l.observation_id
                    WHERE l.dimension_id = d.id AND a.outcome <> 'inconclusive'
                      AND NOT ${sql.literal(REFUSED_OBSERVATION_SQL("a"))})
                 THEN 0 ELSE 1 END) AS open_questions
            FROM observation_dimensions d
            JOIN counted_observations o ON o.id = d.observation_id
            JOIN intents i ON i.id = o.intent_id
           WHERE i.goal_id IN ${sql.in(goalIds)} AND d.node_id IS NOT NULL
           GROUP BY d.node_id`,
  });

  /** The positives of some goals that still count, each with the node it was placed on. */
  const selectPositives = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: Schema.Struct({
      observation_id: Schema.String,
      node_id: Schema.NullOr(Schema.String),
    }),
    execute: (goalIds) =>
      sql`SELECT o.id AS observation_id, p.node_id AS node_id
            FROM counted_observations o
            JOIN intents i ON i.id = o.intent_id
            LEFT JOIN observation_placements p ON p.observation_id = o.id
           WHERE i.goal_id IN ${sql.in(goalIds)} AND o.outcome = 'positive'`,
  });

  /** What each unplaced positive of some goals tested: one row per (observation, node). */
  const selectUnplacedPositiveNodes = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: Schema.Struct({
      observation_id: Schema.String,
      node_id: Schema.String,
    }),
    execute: (goalIds) =>
      sql`SELECT DISTINCT n.observation_id AS observation_id, n.node_id AS node_id
            FROM observation_nodes n
            JOIN counted_observations o ON o.id = n.observation_id
            JOIN intents i ON i.id = o.intent_id
           WHERE i.goal_id IN ${sql.in(goalIds)} AND o.outcome = 'positive'
             AND n.relation = 'tested'
             AND NOT EXISTS (SELECT 1 FROM observation_placements p
                              WHERE p.observation_id = o.id)`,
  });

  const selectTargetGoalIds = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ id: Schema.String }),
    execute: (targetId) =>
      sql`SELECT id FROM goals WHERE target_id = ${targetId}`,
  });

  /** The nodes a goal's intents name, with each intent's status, in each intent's order. */
  const selectGoalIntentNodes = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      intent_id: Schema.String,
      node_id: Schema.String,
      status: Schema.String,
    }),
    execute: (goalId) =>
      sql`SELECT n.intent_id AS intent_id, n.node_id AS node_id, i.status AS status
            FROM intent_nodes n
            JOIN intents i ON i.id = n.intent_id
           WHERE i.goal_id = ${goalId}
           ORDER BY n.intent_id, n.position, n.node_id`,
  });

  const selectIntentNodeRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ node_id: Schema.String }),
    execute: (intentId) =>
      sql`SELECT node_id FROM intent_nodes WHERE intent_id = ${intentId}
           ORDER BY position, node_id`,
  });

  const selectIntentTarget = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ target_id: Schema.String }),
    execute: (intentId) =>
      sql`SELECT target_id FROM intents WHERE id = ${intentId}`,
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
            FROM (SELECT observation_id, node_id FROM observation_nodes
                  UNION SELECT observation_id, node_id FROM observation_placements) n
            JOIN counted_observations o ON o.id = n.observation_id
           WHERE o.target_id = ${targetId}`,
  });

  /** The nodes one asset's observation rows sit on, its placements' (ptree) among them. */
  const selectAssetObservationNodes = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ node_id: Schema.String }),
    execute: (assetId) =>
      sql`SELECT node_id FROM observation_nodes WHERE asset_id = ${assetId}
          UNION
          SELECT node_id FROM observation_placements WHERE asset_id = ${assetId}`,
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

  const selectHasHost = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ id: Schema.String }),
    execute: (targetId) =>
      sql`SELECT id FROM surface_nodes
           WHERE target_id = ${targetId} AND parent_id IS NULL LIMIT 1`,
  });

  const selectNodelessIntents = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ id: Schema.String }),
    execute: (targetId) =>
      sql`SELECT intents.id AS id FROM intents
           WHERE intents.target_id = ${targetId}
             AND NOT EXISTS (SELECT 1 FROM intent_nodes named
                              WHERE named.intent_id = intents.id)
           ORDER BY intents.id`,
  });

  /** Whether the target's tree has a node yet: a host is the first node of any tree. */
  const hasHost = (targetId: string) =>
    inTx(selectHasHost(targetId)).pipe(Effect.map(Option.isSome));

  /**
   * The hosts the write that made a target's first node gives to every intent of the target
   * that names none (ST2 review 1, M1; which hosts: review 2, F1) — in that write's
   * transaction, since the two writes that can make a host call this before they return.
   *
   * An intent names no node only because there was none to name: a target's first intents
   * are made while its tree is empty and take the empty list. They are about the target as
   * a whole, which from here on is its host. Without this such an intent stayed nodeless
   * for good, and whatever hangs on an intent's nodes — its worker's reads, later its
   * constraints — never reached it.
   *
   * **Which hosts** is the caller's to say, because it depends on what the write was: an
   * observation gives the hosts of its `tested` links ({@link linkObservationNodes}), so a
   * login host it only `used` on the way is not what the target's first intents are about;
   * a write with no tested link gives every host it made. Each intent gets them in that
   * order, from position 0. Every status: a settled intent is about the target too, and
   * the structure counts only the unfinished ones.
   *
   * **Only the write that makes the first host.** Once the tree has a node an intent cannot
   * be made without one (`resolveSurfaceNodes`), so a host that appears later finds no
   * nodeless intent an agent or the operator made, and is given to none: whether a later
   * host should join the intents that are about the whole target is surface tree ST3's to
   * decide.
   */
  const nameFirstHosts = Effect.fnUntraced(function* (
    targetId: string,
    hostIds: readonly string[],
  ) {
    const hosts = [...new Set(hostIds)];
    if (hosts.length === 0) return;
    for (const intent of yield* inTx(selectNodelessIntents(targetId))) {
      for (const [position, hostId] of hosts.entries()) {
        yield* inTx(sql`INSERT INTO intent_nodes (intent_id, node_id, position)
          VALUES (${intent.id}, ${hostId}, ${position})`);
      }
    }
  });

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
   * The namespace node of one URL path under its host, each segment's node made where it
   * is missing. A segment goes to the node the operator's rule names, else — when it reads
   * as an id — to the parent's inferred template, else to its own literal node.
   */
  const ensureRestNamespaces = Effect.fnUntraced(function* (input: {
    readonly targetId: string;
    readonly hostNodeId: string;
    readonly path: string;
    readonly at: number;
  }) {
    let parentId = input.hostNodeId;
    for (const segment of pathSegments(input.path)) {
      const exact = yield* inTx(
        selectChild({
          targetId: input.targetId,
          parentId,
          key: `/${segment}`,
        }),
      );
      if (Option.isSome(exact)) {
        parentId = exact.value.id;
        continue;
      }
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
    }
    return parentId;
  });

  /** The method node of one endpoint: its path's namespaces under the host, then its method. */
  const ensureRestChain = Effect.fnUntraced(function* (input: {
    readonly targetId: string;
    readonly hostNodeId: string;
    readonly path: string;
    readonly method: string;
    readonly at: number;
  }) {
    const parentId = yield* ensureRestNamespaces(input);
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
   * A parent with no inferred template and a template named `{id}`: that one is it. An
   * id-like segment recorded next would land there by its name, so the flag says so now —
   * whether the operator made `{id}` out of literals, renamed a template to it, or the
   * inferred one beside it was emptied and deleted. Where another template already takes
   * the ids, a template named `{id}` stays the operator's own and takes only what was
   * merged into it.
   */
  const adoptInference = (parentId: string) =>
    inTx(sql`UPDATE surface_nodes SET inferred_template = 1
        WHERE parent_id = ${parentId} AND key = ${INFERRED_TEMPLATE_KEY}
          AND level = 'namespace' AND protocol = 'rest'
          AND NOT EXISTS (SELECT 1 FROM surface_nodes other
                           WHERE other.parent_id = ${parentId}
                             AND other.inferred_template = 1)`);

  /** Moves the intents that name one node onto another; one already there stays one row. */
  const moveIntentRows = Effect.fnUntraced(function* (
    from: string,
    to: string,
  ) {
    yield* inTx(
      sql`UPDATE OR IGNORE intent_nodes SET node_id = ${to} WHERE node_id = ${from}`,
    );
    yield* inTx(sql`DELETE FROM intent_nodes WHERE node_id = ${from}`);
  });

  /**
   * Gives the intents that name one node another node as well, after the ones each already
   * names; an intent that names both already is left as it is.
   */
  const addIntentRows = (beside: string, added: string) =>
    inTx(sql`INSERT OR IGNORE INTO intent_nodes (intent_id, node_id, position)
      SELECT named.intent_id, ${added},
             (SELECT MAX(own.position) + 1 FROM intent_nodes own
               WHERE own.intent_id = named.intent_id)
        FROM intent_nodes named WHERE named.node_id = ${beside}`);

  /**
   * Deletes a node nothing hangs on, then its parent if that emptied it, and so on up. A
   * rule that named a deleted node goes with it, and where the deleted node was its
   * parent's inferred template, a template named `{id}` beside it takes that over.
   *
   * An intent that named a deleted node names its parent from then on (surface tree ST2):
   * the nearest node that still exists, and one whose reads its worker was told to make
   * anyway. A host has no parent, so a host an intent names is kept.
   *
   * A node that holds a live constraint is never deleted (surface tree ST3b-2), nor is
   * anything above it: the rule is given to every agent on that node and below, and it must
   * still be there when the next asset lands under it. A retired or rejected one on a node
   * that goes keeps the node's path and loses the reference (ST3c, L5). An approved fact
   * holds its node the same way (surface tree ST4); a retired one loses the reference.
   * So does a way in to an execution context, and a host one is seen from (contexts1).
   */
  const pruneUp = Effect.fnUntraced(function* (start: string | null) {
    let nodeId = start;
    while (nodeId !== null) {
      const node = yield* inTx(selectNode(nodeId));
      if (Option.isNone(node)) return;
      const load = yield* inTx(selectNodeLoad(nodeId));
      if (
        load.children +
          load.assets +
          load.observations +
          load.constraints +
          load.facts +
          load.dimensions +
          load.contexts >
        0
      )
        return;
      if (load.intents > 0) {
        if (node.value.parent_id === null) return;
        yield* moveIntentRows(nodeId, node.value.parent_id);
      }
      yield* inTx(
        sql`DELETE FROM surface_segment_rules
             WHERE node_id = ${nodeId} OR parent_id = ${nodeId}`,
      );
      const path = yield* nodePath(nodeId);
      yield* inTx(
        sql`UPDATE constraints SET node_path = ${path}, node_id = NULL
             WHERE node_id = ${nodeId}`,
      );
      // A retired fact on it loses the reference (surface tree ST4): it is on no list.
      yield* inTx(
        sql`UPDATE facts SET node_id = NULL WHERE node_id = ${nodeId}`,
      );
      yield* inTx(sql`DELETE FROM surface_nodes WHERE id = ${nodeId}`);
      nodeId = node.value.parent_id;
      if (nodeId !== null && node.value.inferred_template === 1)
        yield* adoptInference(nodeId);
    }
  });

  /**
   * A node a constraint stopped holding — retired, rejected or deleted (ST3c, L5) — goes if
   * nothing else holds it, in the caller's transaction. A declared operation node (one of a
   * protocol other than REST and gRPC) is never deleted for being empty; see the header.
   */
  const releaseNode = Effect.fnUntraced(function* (nodeId: string | null) {
    if (nodeId === null) return;
    const node = yield* inTx(selectNode(nodeId));
    if (Option.isNone(node)) return;
    const protocol = node.value.protocol;
    if (protocol !== null && protocol !== "rest" && protocol !== "grpc") return;
    yield* pruneUp(nodeId);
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
    // A placement made through that asset goes with it (round ptree): one per observation.
    yield* inTx(
      sql`UPDATE observation_placements SET node_id = ${to}
           WHERE asset_id = ${assetId} AND node_id = ${from}`,
    );
  });

  /** The relationships from one node (round contexts1): what a way in there reaches. */
  const selectRelationshipsFrom = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
      to_context_id: Schema.String,
    }),
    execute: (nodeId) =>
      sql`SELECT id, kind, to_context_id FROM context_relationships
           WHERE from_node_id = ${nodeId} ORDER BY created_at, id`,
  });

  /**
   * Moves the ways in from a folded node to the one that survives (round contexts1). Where
   * that one already reaches the same context, the evidence joins its relationship and the
   * empty one goes. The contexts themselves are never merged by this.
   */
  const relationshipsFollow = Effect.fnUntraced(function* (
    from: string,
    to: string,
  ) {
    const there = yield* inTx(selectRelationshipsFrom(to));
    for (const own of yield* inTx(selectRelationshipsFrom(from))) {
      const twin = there.find(
        (each) =>
          each.to_context_id === own.to_context_id && each.kind === own.kind,
      );
      if (twin === undefined) {
        yield* inTx(
          sql`UPDATE context_relationships SET from_node_id = ${to} WHERE id = ${own.id}`,
        );
        continue;
      }
      yield* inTx(
        sql`UPDATE relationship_evidence SET relationship_id = ${twin.id}
             WHERE relationship_id = ${own.id}`,
      );
      yield* inTx(sql`DELETE FROM context_relationships WHERE id = ${own.id}`);
    }
  });

  /**
   * Moves what one asset's evidence says of one node to another (round contexts1): the ways
   * in from `from` that rest on this asset link now start at `to`. A relationship that rests
   * on this asset alone moves whole and keeps its id; one that rests on others too is
   * divided, and `to` gets its own. Either joins the one `to` already has to that context.
   */
  const moveEvidence = Effect.fnUntraced(function* (
    assetId: string,
    from: string,
    to: string,
  ) {
    if (from === to) return;
    for (const own of yield* inTx(selectRelationshipsFrom(from))) {
      const parts = yield* inTx(
        sql<{ moving: number; staying: number }>`SELECT
              COALESCE(SUM(asset_id IS ${assetId}), 0) AS moving,
              COALESCE(SUM(asset_id IS NOT ${assetId}), 0) AS staying
            FROM relationship_evidence WHERE relationship_id = ${own.id}`,
      );
      if (Number(parts[0]?.moving ?? 0) === 0) continue;
      const whole = Number(parts[0]?.staying ?? 0) === 0;
      const twin = (yield* inTx(selectRelationshipsFrom(to))).find(
        (each) =>
          each.to_context_id === own.to_context_id && each.kind === own.kind,
      );
      if (twin === undefined && whole) {
        yield* inTx(
          sql`UPDATE context_relationships SET from_node_id = ${to} WHERE id = ${own.id}`,
        );
        continue;
      }
      const relationshipId = twin?.id ?? newRelationshipId();
      if (twin === undefined)
        yield* inTx(sql`INSERT INTO context_relationships
            (id, target_id, kind, from_node_id, to_context_id, created_at)
          SELECT ${relationshipId}, target_id, kind, ${to}, to_context_id, created_at
            FROM context_relationships WHERE id = ${own.id}`);
      yield* inTx(
        sql`UPDATE relationship_evidence SET relationship_id = ${relationshipId}
             WHERE relationship_id = ${own.id} AND asset_id = ${assetId}`,
      );
      if (whole)
        yield* inTx(
          sql`DELETE FROM context_relationships WHERE id = ${own.id}`,
        );
    }
  });

  /** The nodes one asset's evidence has a way in from (round contexts1). */
  const selectEvidenceNodes = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ node_id: Schema.String }),
    execute: (assetId) =>
      sql`SELECT DISTINCT r.from_node_id AS node_id
            FROM relationship_evidence e
            JOIN context_relationships r ON r.id = e.relationship_id
           WHERE e.asset_id = ${assetId} AND r.from_node_id IS NOT NULL`,
  });

  /** From the host down to a node, the node included: for a write, with no tree loaded. */
  const nodeChain = Effect.fnUntraced(function* (nodeId: string) {
    const chain: NodeRow[] = [];
    let next: string | null = nodeId;
    while (next !== null) {
      const node: Option.Option<NodeRow> = yield* inTx(selectNode(next));
      if (Option.isNone(node)) break;
      chain.unshift(node.value);
      next = node.value.parent_id;
    }
    return chain;
  });

  /**
   * Takes one asset's evidence with it to the gRPC method it turned out to be (round
   * contexts1), in the caller's transaction. A way in still above the method stays: the
   * host, the gateway's prefix, a cookie on the host. One on the endpoint, or on a path
   * segment that was really the service's or the method's name, is the method now; one on a
   * member of the endpoint is that member of the method.
   */
  const evidenceFollowsDeclared = Effect.fnUntraced(function* (input: {
    readonly targetId: string;
    readonly assetId: string;
    readonly from: string;
    readonly to: string;
    readonly at: number;
  }) {
    const old = (yield* nodeChain(input.from)).map((node) => node.id);
    const kept = new Set((yield* nodeChain(input.to)).map((node) => node.id));
    for (const { node_id } of yield* inTx(selectEvidenceNodes(input.assetId))) {
      if (kept.has(node_id)) continue;
      const chain = yield* nodeChain(node_id);
      const at = chain.findIndex((node) => node.id === input.from);
      if (at === -1 && !old.includes(node_id)) continue;
      let to = input.to;
      for (const member of at === -1 ? [] : chain.slice(at + 1))
        to = yield* ensureNode({
          targetId: input.targetId,
          parentId: to,
          level: member.level,
          key: member.key,
          protocol: "grpc",
          inferred: false,
          at: input.at,
        });
      yield* moveEvidence(input.assetId, node_id, to);
    }
  });

  /** The running attempts of a target whose intent names one node or a node below it. */
  const runningUnder = (targetId: string, nodeId: string) =>
    inTx(
      sql<{
        attempt_id: string;
        intent_id: string;
      }>`WITH RECURSIVE below(id) AS (
            SELECT ${nodeId}
            UNION ALL
            SELECT child.id FROM surface_nodes child
              JOIN below ON child.parent_id = below.id
          )
          SELECT DISTINCT a.id AS attempt_id, a.intent_id AS intent_id
            FROM attempts AS a
            JOIN intent_nodes AS n ON n.intent_id = a.intent_id
           WHERE a.target_id = ${targetId} AND a.status = 'running'
             AND n.node_id IN (SELECT id FROM below)
           ORDER BY a.started_at, a.id`,
    );

  /**
   * Moves a merged node's facts to the node that survives, in the caller's transaction
   * (surface tree ST4): an approved one sits on `to` from now on, and every revision that put
   * a fact on `from` reads `to` — the place was renamed, not the fact — so a revision's set
   * is rebuilt on the tree as it stands. No revision and no notice: the intents that named
   * `from` name `to` now, so the fact reaches the same workers. A retired fact keeps neither
   * and loses the reference.
   */
  const factsFollow = Effect.fnUntraced(function* (from: string, to: string) {
    yield* inTx(
      sql`UPDATE facts SET node_id = ${to}
           WHERE node_id = ${from} AND status = 'approved'`,
    );
    yield* inTx(sql`UPDATE facts SET node_id = NULL WHERE node_id = ${from}`);
    yield* inTx(
      sql`UPDATE fact_history SET node_id = ${to} WHERE node_id = ${from}`,
    );
  });

  /**
   * Moves a node's facts to the gRPC method its endpoint turned out to be, in the caller's
   * transaction (surface tree ST4), as {@link constraintsFollow} moves its rules: every fact
   * goes (a retired one loses the reference), and an approved one is a new revision of the
   * target, on the method from that revision on, told to the running attempts it reaches
   * now and did not before ("applies") or no longer reaches ("lifted"). Unlike a merge the
   * history is not renamed: the method is another place, and a revision before this one put
   * the fact where it was then. Call it **before** the intents move, and run the answer once
   * they have.
   */
  const factsFollowDeclared = Effect.fnUntraced(function* (
    targetId: string,
    from: string,
  ) {
    const approved = yield* inTx(
      sql<{
        id: string;
        body: string;
        contradicted_by: string | null;
        contradicted_reason: string | null;
      }>`SELECT id, body, contradicted_by, contradicted_reason
            FROM facts WHERE node_id = ${from} AND status = 'approved'
           ORDER BY decided_at, id`,
    );
    const before =
      approved.length === 0 ? [] : yield* runningUnder(targetId, from);
    return Effect.fnUntraced(function* (to: string, at: number) {
      yield* inTx(
        sql`UPDATE facts SET node_id = ${to}
             WHERE node_id = ${from} AND status = 'approved'`,
      );
      yield* inTx(sql`UPDATE facts SET node_id = NULL WHERE node_id = ${from}`);
      if (approved.length === 0) return [] as readonly FactChange[];
      const after = yield* runningUnder(targetId, to);
      const was = new Set(before.map((row) => row.attempt_id));
      const is = new Set(after.map((row) => row.attempt_id));
      const notices: ConstraintNotice[] = [
        ...after
          .filter((row) => !was.has(row.attempt_id))
          .map((row) => ({
            attemptId: row.attempt_id,
            intentId: row.intent_id,
            what: "applies" as const,
          })),
        ...before
          .filter((row) => !is.has(row.attempt_id))
          .map((row) => ({
            attemptId: row.attempt_id,
            intentId: row.intent_id,
            what: "lifted" as const,
          })),
      ];
      // One revision for the move, as `factStore`'s `changeApprovedSet` keeps it.
      const bumped = yield* inTx(
        sql<{
          revision: number;
        }>`INSERT INTO fact_revisions (target_id, revision)
            VALUES (${targetId}, 1)
            ON CONFLICT (target_id) DO UPDATE SET revision = revision + 1
            RETURNING revision`,
      );
      const revision = Number(bumped[0]?.revision ?? 1);
      for (const row of approved)
        yield* inTx(sql`INSERT INTO fact_history (
              fact_id, revision, body, at, node_id, contradicted_by, contradicted_reason
            ) VALUES (
              ${row.id}, ${revision}, ${row.body}, ${at}, ${to},
              ${row.contradicted_by}, ${row.contradicted_reason}
            )`);
      const path = yield* nodePath(to);
      return approved.map((row): FactChange => ({
        id: row.id,
        revision,
        fact: {
          id: row.id,
          body: row.body,
          nodePath: path,
          contradicted:
            row.contradicted_by === null
              ? null
              : {
                  attemptId: row.contradicted_by,
                  reason: row.contradicted_reason ?? "",
                },
        },
        notices,
      }));
    });
  });

  /**
   * Moves a node's constraints to the node its asset and intents moved to, in the caller's
   * transaction, as `constraintStore`'s move does it (ST3b-2 review 1, M1): every live row
   * goes (a retired or rejected one stays to be detached when the node is pruned, ST3c
   * L5), and an approved one is a new revision of the target and tells the running
   * attempts it reaches now and did not before ("applies") or no longer reaches
   * ("lifted"). Call it **before** the intents move — what it answers reads where they
   * stood — and run the answer once they have.
   */
  const constraintsFollow = Effect.fnUntraced(function* (
    targetId: string,
    from: string,
  ) {
    const approved = yield* inTx(
      sql<{ id: string; kind: string; rule: string }>`SELECT id, kind, rule
            FROM constraints WHERE node_id = ${from} AND status = 'approved'
           ORDER BY decided_at, id`,
    );
    const before =
      approved.length === 0 ? [] : yield* runningUnder(targetId, from);
    return Effect.fnUntraced(function* (to: string) {
      yield* inTx(
        sql`UPDATE constraints SET node_id = ${to}
             WHERE node_id = ${from}
               AND status IN ('pending', 'operator_review', 'approved')`,
      );
      if (approved.length === 0) return [] as readonly ConstraintChange[];
      const after = yield* runningUnder(targetId, to);
      const was = new Set(before.map((row) => row.attempt_id));
      const is = new Set(after.map((row) => row.attempt_id));
      const notices: ConstraintNotice[] = [
        ...after
          .filter((row) => !was.has(row.attempt_id))
          .map((row) => ({
            attemptId: row.attempt_id,
            intentId: row.intent_id,
            what: "applies" as const,
          })),
        ...before
          .filter((row) => !is.has(row.attempt_id))
          .map((row) => ({
            attemptId: row.attempt_id,
            intentId: row.intent_id,
            what: "lifted" as const,
          })),
      ];
      // The revision moves as `constraintStore`'s `bumpRevision` moves it: one per write.
      const bumped = yield* inTx(
        sql<{
          revision: number;
        }>`INSERT INTO constraint_revisions (target_id, revision)
            VALUES (${targetId}, 1)
            ON CONFLICT (target_id) DO UPDATE SET revision = revision + 1
            RETURNING revision`,
      );
      const revision = Number(bumped[0]?.revision ?? 1);
      const nodePath_ = yield* nodePath(to);
      return approved.map((row): ConstraintChange => ({
        id: row.id,
        revision,
        constraint: {
          id: row.id,
          kind: row.kind === "policy" ? "policy" : "behavioural",
          rule: row.rule,
          nodePath: nodePath_,
        },
        notices,
      }));
    });
  });

  /** A node's path, read up its parents: for a write, which has no tree loaded. */
  const nodePath = (nodeId: string) =>
    Effect.map(nodeChain(nodeId), surfaceNodePath);

  /**
   * Why one declared operation contradicts where its asset already hangs, or undefined.
   *
   * gRPC is the one protocol that moves an asset: a gRPC method **is** the endpoint, and the
   * asset hangs on it, under the host or its prefix. So an endpoint is a gRPC method or it carries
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
   * - A declared `grpc` operation hangs under the REST namespace of its path's prefix
   *   (`/api/grpc` of `/api/grpc/acme.Orders/Get`), or under the host when its path is the
   *   method's alone, and the asset hangs on it: one first recorded as a plain endpoint is
   *   re-hung, with the observation rows it had. An asset already on a gRPC method stays
   *   where it hangs, like any placed asset: an operator's merge or split of a prefix
   *   segment may have moved it, and its path names one method only.
   *
   * Nothing here refuses: a key's grammar was checked by `operationIdentityOf` and a
   * contradicting declaration by {@link declarationConflict}, both before anything was
   * written. A contradiction that still arrives — an observation whose triage outlasted
   * another worker's declaration on the same endpoint — is recorded on the asset's own
   * node, where it hangs, and adds nothing.
   */
  const placeOne = Effect.fnUntraced(function* (input: {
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
      const contradiction =
        input.operation === undefined
          ? undefined
          : yield* contradictionOf(placed.value, input.operation);
      contradicted = contradiction !== undefined;
      // Refused before any write wherever it can be (`declarationConflict`); what reaches
      // here raced another worker's declaration through a triage. The observation is
      // recorded on the asset's own node, and this line is the only trace of the
      // declaration that was dropped (ST1 review 2, R2-3).
      if (contradiction !== undefined && input.operation !== undefined) {
        yield* Effect.logWarning(
          "a declared operation contradicted where its asset already hangs and was dropped; the observation is recorded on the asset's own node",
          {
            targetId,
            assetId,
            node: yield* nodePath(placed.value.id),
            declared: `${input.operation.protocol}:${input.operation.key}`,
            why: contradiction,
          },
        );
      }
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
      return { nodeId: own.id, recordedOn: own.id, hostNodeId };
    }
    if (operation.protocol === "grpc") {
      // An asset already on its method's node goes through this too: its key is the tail
      // of its own path, so the chain below is the one it hangs on and nothing moves.
      // Under the path a gateway serves it at: the same namespaces a plain endpoint there
      // hangs below, so what holds for `/api` holds for the method (surface tree ST3a).
      const carrierId =
        operation.prefix === ""
          ? hostNodeId
          : yield* ensureRestNamespaces({
              targetId,
              hostNodeId,
              path: operation.prefix,
              at,
            });
      const methodNodeId = yield* ensureOperationChain({
        targetId,
        parentId: carrierId,
        operation,
        at,
      });
      if (methodNodeId !== own.id) {
        yield* inTx(
          sql`UPDATE surface_node_assets SET node_id = ${methodNodeId}
               WHERE asset_id = ${assetId}`,
        );
        yield* moveObservationRows(assetId, own.id, methodNodeId);
        yield* evidenceFollowsDeclared({
          targetId,
          assetId,
          from: own.id,
          to: methodNodeId,
          at,
        });
        // An intent on the endpoint follows it to the method it turned out to be. Where
        // the endpoint's node still holds another asset — a template two orders hang
        // on, one of them now a gRPC method — the intent is about that one too: it
        // keeps the node and gains the method's (ST2 review 1, L6).
        // Its constraints go where its intents go (ST3b-2 review 1, M1): a rule left on a
        // node nothing hangs on any more would reach no worker on the method.
        const left = yield* inTx(selectNodeLoad(own.id));
        let changes: readonly TreeChange[] = [];
        if (left.assets === 0) {
          const follow = yield* constraintsFollow(targetId, own.id);
          // Its facts go with its intents too, as its rules do (surface tree ST4).
          const followFacts = yield* factsFollowDeclared(targetId, own.id);
          yield* moveIntentRows(own.id, methodNodeId);
          changes = [
            ...(yield* follow(methodNodeId)),
            ...(yield* followFacts(methodNodeId, at)),
          ];
        } else yield* addIntentRows(own.id, methodNodeId);
        yield* pruneUp(own.id);
        return {
          nodeId: methodNodeId,
          recordedOn: methodNodeId,
          hostNodeId,
          changes,
        };
      }
      return { nodeId: methodNodeId, recordedOn: methodNodeId, hostNodeId };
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
    return { nodeId: own.id, recordedOn: operationNodeId, hostNodeId };
  });

  /**
   * One asset's place in the tree ({@link placeOne}), as `recordAsset` and `importAsset`
   * write it: a write of one asset, with no observation. When it makes the target's first
   * host, that host is what the target's nodeless intents name from here on
   * ({@link nameFirstHosts}).
   */
  const placeAsset = Effect.fnUntraced(function* (input: {
    readonly targetId: string;
    readonly assetId: string;
    readonly identity: AssetIdentity;
    readonly operation?: OperationIdentity | undefined;
    readonly at: number;
  }) {
    const first = !(yield* hasHost(input.targetId));
    const placed = yield* placeOne(input);
    if (first) yield* nameFirstHosts(input.targetId, [placed.hostNodeId]);
    return {
      nodeId: placed.nodeId,
      recordedOn: placed.recordedOn,
      /** Constraints and facts that followed a gRPC re-declaration: the caller tells them after its commit. */
      treeChanges: placed.changes ?? [],
    };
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
      /**
       * The members its entries named (encv), each with the operation of the entry that
       * named it (`<protocol>:<key>`), or none: a cookie or a header hangs under the host,
       * anything else under that operation's node, or the asset's own.
       */
      readonly members?:
        | readonly {
            readonly member: MemberIdentity;
            readonly operation: string | undefined;
          }[]
        | undefined;
    }[];
    readonly at: number;
  }) {
    /** The member nodes this observation named, in the order sent: what an `about` names. */
    const members: { readonly key: string; readonly nodeId: string }[] = [];
    const first = !(yield* hasHost(input.targetId));
    /** The hosts of this observation's links, in the order sent: all, and the tested ones. */
    const hosts: string[] = [];
    const tested: string[] = [];
    const treeChanges: TreeChange[] = [];
    let position = 0;
    for (const link of input.links) {
      const declared: readonly (OperationIdentity | undefined)[] =
        link.operations.length === 0 ? [undefined] : link.operations;
      for (const operation of declared) {
        const placed = yield* placeOne({
          targetId: input.targetId,
          assetId: link.assetId,
          identity: link.identity,
          operation,
          at: input.at,
        });
        hosts.push(placed.hostNodeId);
        treeChanges.push(...(placed.changes ?? []));
        if (link.relation === "tested") tested.push(placed.hostNodeId);
        yield* inTx(sql`INSERT OR IGNORE INTO observation_nodes
            (observation_id, node_id, relation, position, asset_id)
          VALUES (${input.observationId}, ${placed.recordedOn}, ${link.relation},
                  ${position}, ${link.assetId})`);
        position += 1;
        // Its members (encv): made where missing, and the observation recorded on each.
        const declaredAs =
          operation === undefined
            ? undefined
            : `${operation.protocol}:${operation.key}`;
        for (const named of link.members ?? []) {
          // One named on an entry of this asset that declared no operation hangs on the
          // asset's own node, made once, with the first operation's placement.
          const ownNode =
            named.operation === undefined &&
            declaredAs !== undefined &&
            operation === declared[0];
          if (named.operation !== declaredAs && !ownNode) continue;
          const onHost = memberHangsOnHost(named.member.kind);
          const parent = onHost
            ? placed.hostNodeId
            : ownNode
              ? placed.nodeId
              : placed.recordedOn;
          const parentProtocol = onHost
            ? null
            : (yield* inTx(selectNode(parent))).pipe(
                Option.map((node) => node.protocol),
                Option.getOrNull,
              );
          const memberId = yield* ensureNode({
            targetId: input.targetId,
            parentId: parent,
            level: "member",
            key: named.member.key,
            protocol: parentProtocol ?? "rest",
            inferred: false,
            at: input.at,
          });
          yield* inTx(sql`INSERT OR IGNORE INTO observation_nodes
              (observation_id, node_id, relation, position, asset_id)
            VALUES (${input.observationId}, ${memberId}, ${link.relation},
                    ${position}, ${link.assetId})`);
          position += 1;
          if (!members.some((each) => each.nodeId === memberId))
            members.push({ key: named.member.key, nodeId: memberId });
        }
      }
    }
    // The observation that makes the target's first node says which hosts the target's
    // first intents are about: the ones it tested. A login host it only used to get there
    // is not one of them, whichever link came first (ST2 review 2, F1).
    if (first)
      yield* nameFirstHosts(input.targetId, tested.length > 0 ? tested : hosts);
    // Constraints and facts that followed a gRPC re-declaration (ST3b-2 review 1, M1;
    // ST4): the caller tells them after its commit.
    return {
      treeChanges: treeChanges as readonly TreeChange[],
      members: members as readonly {
        readonly key: string;
        readonly nodeId: string;
      }[],
    };
  });

  /**
   * The node an untested dimension's `about` names (encv), in the caller's transaction: a
   * member the observation's own links named, by its spelling (`cookie: session` — the
   * first such node, in the order sent, when two operations carried one of that name), or
   * else any node of the target, by its path. A refusal says what it may name.
   */
  const dimensionNode = Effect.fnUntraced(function* (input: {
    readonly targetId: string;
    readonly about: string;
    readonly members: readonly {
      readonly key: string;
      readonly nodeId: string;
    }[];
  }) {
    const spelled = memberKeyOf(input.about);
    if (!isMemberRefusal(spelled)) {
      const named = input.members.find((each) => each.key === spelled.key);
      if (named !== undefined) return { nodeId: named.nodeId };
    }
    const tree = yield* loadTree(input.targetId);
    const found = yield* Effect.result(nodeAt(tree, input.about));
    if (found._tag === "Success") return { nodeId: found.success.id };
    const keys = [...new Set(input.members.map((each) => each.key))];
    return {
      refused: `about '${input.about}' names neither a member this observation's assets name${keys.length === 0 ? " (they name none: list it in that asset entry's members)" : ` (they name ${keys.join(", ")})`} nor a node of the surface tree${found.failure.nearest.length === 0 ? "" : ` (the nearest: ${found.failure.nearest.join("; ")})`}`,
    };
  });

  /* ── Where an observation's claim sits (round ptree) ───────────────────── */

  const selectAssetId = SqlSchema.findOneOption({
    Request: Schema.Struct({
      targetId: Schema.String,
      kind: Schema.String,
      identity: Schema.String,
    }),
    Result: Schema.Struct({ id: Schema.String }),
    execute: ({ targetId, kind, identity }) =>
      sql`SELECT id FROM assets
           WHERE target_id = ${targetId} AND kind = ${kind}
             AND identity = ${identity}`,
  });

  const stepOf = (node: LoadedNode): SurfaceNodeStep => ({
    level: node.level,
    protocol: node.protocol,
    key: node.key,
  });

  /**
   * The REST namespaces one URL path is, or will be, under a host — read, never written:
   * the steps {@link ensureRestNamespaces} would take, by the same rules in the same order
   * (an operator's rule, the parent's inferred template for an id-like segment, a child by
   * key), with a new literal or template from the first segment nothing holds yet.
   */
  const namespaceStepsOf = (
    tree: LoadedTree,
    hostId: string | undefined,
    path: string,
  ): readonly SurfaceNodeStep[] => {
    let at = hostId;
    return pathSegments(path).map((segment) => {
      const existing =
        at === undefined ? undefined : segmentChild(tree, at, segment);
      at = existing?.id;
      return existing === undefined
        ? {
            level: "namespace",
            protocol: "rest",
            key: segmentKeyOf(segment).key,
          }
        : stepOf(existing);
    });
  };

  /**
   * The paths of every node on the way to what one observation's asset links are recorded
   * on (round ptree), host first, each once, in the order sent — read before anything is
   * written: the host, each namespace on the way down, the operation (an endpoint's method,
   * or a declared operation and the nodes above it) and each member an entry names. What
   * `record_observation`'s `node` may name. An asset already placed is read where it hangs;
   * one not yet recorded, where its write will put it — and one that declares a gRPC method
   * on that method, where the write hangs it whether or not it was placed before.
   */
  const placementCandidates = Effect.fnUntraced(function* (input: {
    readonly targetId: string;
    readonly links: readonly {
      readonly identity: AssetIdentity;
      readonly operations: readonly OperationIdentity[];
      readonly members: readonly {
        readonly member: MemberIdentity;
        readonly operation: string | undefined;
      }[];
    }[];
  }) {
    const tree = yield* loadTree(input.targetId);
    const chains: SurfaceNodeStep[][] = [];
    for (const link of input.links) {
      const hostKey = surfaceHostKeyOf(link.identity);
      const hostId = tree.hosts.find((host) => host.key === hostKey)?.id;
      const hostStep: SurfaceNodeStep = {
        level: "host",
        protocol: null,
        key: hostKey,
      };
      const stored = yield* inTx(
        selectAssetId({
          targetId: input.targetId,
          kind: link.identity.kind,
          identity: link.identity.identity,
        }),
      );
      const placed = Option.isSome(stored)
        ? yield* inTx(selectPlacement(stored.value.id))
        : Option.none<NodeRow>();
      const grpcChainOf = (operation: OperationIdentity): SurfaceNodeStep[] => {
        return [
          hostStep,
          ...(operation.prefix === ""
            ? []
            : namespaceStepsOf(tree, hostId, operation.prefix)),
          ...operation.steps.map((step): SurfaceNodeStep => ({
            level: step.level,
            protocol: operation.protocol,
            key: step.key,
          })),
        ];
      };
      // A declared gRPC method is the whole endpoint: the write hangs the asset on it
      // (`placeOne`), re-hanging one that hung on its plain REST chain, so that REST chain
      // is no node the call can name (ptree measurement 2). One already on a gRPC method
      // stays where it hangs.
      const grpc =
        link.identity.kind === "host"
          ? undefined
          : link.operations.find(
              (operation) =>
                operation.protocol === "grpc" && operation.steps.length > 0,
            );
      const own: SurfaceNodeStep[] =
        Option.isSome(placed) &&
        (grpc === undefined || placed.value.protocol === "grpc")
          ? tree.chainOf(placed.value.id).map(stepOf)
          : grpc !== undefined
            ? grpcChainOf(grpc)
            : link.identity.kind === "host" ||
                link.identity.path === null ||
                link.identity.method === null
              ? [hostStep]
              : [
                  hostStep,
                  ...namespaceStepsOf(tree, hostId, link.identity.path),
                  {
                    level: "operation",
                    protocol: "rest",
                    key: link.identity.method,
                  },
                ];
      chains.push(own);
      const declared = new Map<string, SurfaceNodeStep[]>();
      for (const operation of link.operations) {
        if (operation.steps.length === 0 || link.identity.kind === "host")
          continue;
        const chain =
          operation.protocol === "grpc"
            ? operation === grpc
              ? own
              : grpcChainOf(operation)
            : [
                ...own,
                ...operation.steps.map((step): SurfaceNodeStep => ({
                  level: step.level,
                  protocol: operation.protocol,
                  key: step.key,
                })),
              ];
        chains.push(chain);
        declared.set(`${operation.protocol}:${operation.key}`, chain);
      }
      for (const named of link.members) {
        const parent = memberHangsOnHost(named.member.kind)
          ? [hostStep]
          : named.operation === undefined
            ? own
            : (declared.get(named.operation) ?? own);
        chains.push([
          ...parent,
          { level: "member", protocol: "rest", key: named.member.key },
        ]);
      }
    }
    const paths: string[] = [];
    for (const chain of chains)
      for (let end = 1; end <= chain.length; end += 1) {
        const path = surfaceNodePath(chain.slice(0, end));
        if (!paths.includes(path)) paths.push(path);
      }
    return paths as readonly string[];
  });

  /** A path as the target's tree spells it now ({@link pathAsKept}), whether it exists or not. */
  const keptPath = Effect.fnUntraced(function* (
    targetId: string,
    path: string,
  ) {
    return pathAsKept(yield* loadTree(targetId), normalisedPath(path)).path;
  });

  const selectObservationPlacement = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ node_id: Schema.String }),
    execute: (observationId) =>
      sql`SELECT node_id FROM observation_placements
           WHERE observation_id = ${observationId}`,
  });

  const selectObservationLinkRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      node_id: Schema.String,
      asset_id: Schema.String,
      relation: Schema.Literals(["tested", "used"]),
    }),
    execute: (observationId) =>
      sql`SELECT node_id, asset_id, relation FROM observation_nodes
           WHERE observation_id = ${observationId}
           ORDER BY position, node_id`,
  });

  /**
   * Every node one stored observation speaks from: those on the way to what its asset links
   * are recorded on, host first, each with the asset it came through. Read from its rows, so
   * after its links are written.
   */
  const acceptedNodes = Effect.fnUntraced(function* (
    tree: LoadedTree,
    observationId: string,
  ) {
    const rows = yield* inTx(selectObservationLinkRows(observationId));
    const accepted: {
      readonly path: string;
      readonly nodeId: string;
      readonly assetId: string;
    }[] = [];
    // A tested link first: the asset a split takes the placement with is one it tested.
    for (const row of [
      ...rows.filter((each) => each.relation === "tested"),
      ...rows.filter((each) => each.relation === "used"),
    ])
      for (const node of tree.chainOf(row.node_id))
        if (!accepted.some((each) => each.nodeId === node.id))
          accepted.push({
            path: tree.pathOf(node.id),
            nodeId: node.id,
            assetId: row.asset_id,
          });
    return accepted;
  });

  /**
   * The node of {@link acceptedNodes} a path names, in any spelling every read takes
   * (`nodeAt`): an asset's raw path, a path from before a merge, a `{name}` of the one
   * template there. Undefined when it names none of them.
   */
  const acceptedNode = Effect.fnUntraced(function* (
    tree: LoadedTree,
    observationId: string,
    path: string,
  ) {
    const accepted = yield* acceptedNodes(tree, observationId);
    const named = yield* Effect.option(nodeAt(tree, path));
    return {
      accepted,
      hit: Option.isNone(named)
        ? undefined
        : accepted.find((each) => each.nodeId === named.value.id),
    };
  });

  /**
   * The way in of a connection of a stored observation (execution contexts): the node its
   * `via` names and the asset it came through, by the rule {@link placeObservation} follows.
   */
  const observationWayIn = Effect.fnUntraced(function* (input: {
    readonly targetId: string;
    readonly observationId: string;
    readonly path: string;
  }) {
    const tree = yield* loadTree(input.targetId);
    return (yield* acceptedNode(tree, input.observationId, input.path)).hit;
  });

  /**
   * A node path before anything on it need be recorded: the node it names now, or null, and
   * its host's node, or null for a host nothing has recorded yet.
   */
  const recordedNode = Effect.fnUntraced(function* (
    targetId: string,
    path: string,
    hostKey: string,
  ) {
    const tree = yield* loadTree(targetId);
    const named = yield* Effect.option(nodeAt(tree, path));
    return {
      nodeId: Option.isNone(named) ? null : named.value.id,
      hostNodeId: tree.hosts.find((host) => host.key === hostKey)?.id ?? null,
    };
  });

  /**
   * Places one observation on the node a path names (round ptree), in the caller's
   * transaction: the observation's own placement, written or replaced. Only a node on the
   * way to what its asset links are recorded on is taken — the host, a namespace on the way
   * down, the operation, a member an entry named — read from its stored rows, so it holds
   * for `record_observation` after its links are written and for `move_observation` alike.
   * Otherwise `refused`, with the paths it takes. Nothing about the observation but its
   * placement changes; a node the old placement alone held goes if nothing else does.
   */
  const placeObservation = Effect.fnUntraced(function* (input: {
    readonly targetId: string;
    readonly observationId: string;
    readonly path: string;
    readonly at: number;
  }) {
    const tree = yield* loadTree(input.targetId);
    const wanted = normalisedPath(input.path);
    const { accepted, hit } = yield* acceptedNode(
      tree,
      input.observationId,
      wanted,
    );
    const ordered = [...accepted].sort(
      (a, b) =>
        tree.chainOf(a.nodeId).length - tree.chainOf(b.nodeId).length ||
        a.path.localeCompare(b.path),
    );
    if (hit === undefined) {
      const refusal: {
        readonly refused: string;
        readonly accepted: readonly string[];
      } = { refused: wanted, accepted: ordered.map((each) => each.path) };
      return refusal;
    }
    const before = yield* inTx(selectObservationPlacement(input.observationId));
    const from = Option.isSome(before)
      ? tree.pathOf(before.value.node_id)
      : null;
    yield* inTx(sql`INSERT INTO observation_placements
        (observation_id, node_id, asset_id, placed_at)
      VALUES (${input.observationId}, ${hit.nodeId}, ${hit.assetId}, ${input.at})
      ON CONFLICT (observation_id) DO UPDATE SET
        node_id = excluded.node_id, asset_id = excluded.asset_id,
        placed_at = excluded.placed_at`);
    if (Option.isSome(before) && before.value.node_id !== hit.nodeId)
      yield* pruneUp(before.value.node_id);
    const moved: { readonly from: string | null; readonly to: string } = {
      from,
      to: hit.path,
    };
    return moved;
  });

  /**
   * What a placement covers (round ptree): the operations under the node it is on, and how
   * many of them the observation's tested links landed on. A member covers what its parent
   * covers: a cookie the host's operations, a query parameter its operation. A tested link
   * on a member counts its operation; one on a host counts none.
   */
  const placementReceipt = Effect.fnUntraced(function* (input: {
    readonly targetId: string;
    readonly observationId: string;
  }) {
    const placed = yield* inTx(selectObservationPlacement(input.observationId));
    if (Option.isNone(placed)) return undefined;
    const tree = yield* loadTree(input.targetId);
    const chain = tree.chainOf(placed.value.node_id);
    const base = [...chain].reverse().find((node) => node.level !== "member");
    const under = new Set<string>();
    const stack = base === undefined ? [] : [base.id];
    while (stack.length > 0) {
      const id = stack.pop() ?? "";
      under.add(id);
      for (const child of tree.children.get(id) ?? []) stack.push(child.id);
    }
    const covers = [...under].filter(
      (id) => tree.nodes.get(id)?.level === "operation",
    ).length;
    const tested = new Set<string>();
    for (const row of yield* inTx(
      selectObservationLinkRows(input.observationId),
    )) {
      if (row.relation !== "tested") continue;
      const operation = [...tree.chainOf(row.node_id)]
        .reverse()
        .find((node) => node.level === "operation");
      if (operation !== undefined && under.has(operation.id))
        tested.add(operation.id);
    }
    return {
      path: tree.pathOf(placed.value.node_id),
      covers,
      tested: tested.size,
    };
  });

  /** The path of the node one observation is placed on, or null (round ptree). */
  const observationPlacement = Effect.fn("SurfaceStore.observationPlacement")(
    function* (observationId: string) {
      const placed = yield* query(selectObservationPlacement(observationId));
      return Option.isNone(placed)
        ? null
        : yield* nodePath(placed.value.node_id);
    },
  );

  /* ── Reads ─────────────────────────────────────────────────────────────── */

  const loadTree = Effect.fnUntraced(function* (targetId: string) {
    const rows = yield* query(selectTargetNodes(targetId));
    const placements = yield* query(selectTargetPlacements(targetId));
    const rules = new Map<string, Map<string, string>>();
    for (const rule of yield* query(selectTargetRules(targetId))) {
      const under = rules.get(rule.parent_id) ?? new Map<string, string>();
      under.set(rule.segment, rule.node_id);
      rules.set(rule.parent_id, under);
    }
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
      rules,
      assets: placements.map((row) => ({
        assetId: row.asset_id,
        nodeId: row.node_id,
        path: row.path,
        raw:
          row.path === null || row.method === null
            ? []
            : [
                `${row.method} ${surfaceHostKeyOf({ host: row.host, port: row.port })}${row.path}`,
                row.identity,
              ],
      })),
      chainOf,
      pathOf: (nodeId) => surfaceNodePath(chainOf(nodeId)),
    };
    return tree;
  });

  /**
   * The raw path segment an asset has at one REST namespace node above it: its path's
   * segments line up with the namespaces of its chain — all of them for a plain endpoint,
   * the first of them for a gRPC method, whose chain holds the namespaces of its prefix and
   * then its package and service. Undefined for an asset that does not pass through the
   * node.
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
    return segments.length === namespaces.length ||
      tree.nodes.get(asset.nodeId)?.protocol === "grpc"
      ? segments[index]
      : undefined;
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

  /** Every node of a target by its path, without the counts a view carries. */
  const surfaceNodePaths = Effect.fn("SurfaceStore.surfaceNodePaths")(
    function* (targetId: string) {
      const tree = yield* loadTree(targetId);
      return new Map(
        [...tree.nodes.keys()].map((nodeId) => [nodeId, tree.pathOf(nodeId)]),
      );
    },
  );

  /**
   * The node each asset of a target hangs on, by asset id (round estate): what lets the
   * Surface graph put an asset's scope and provenance on its node's row.
   */
  const assetNodes = Effect.fn("SurfaceStore.assetNodes")(function* (
    targetId: string,
  ) {
    const tree = yield* loadTree(targetId);
    return new Map(tree.assets.map((asset) => [asset.assetId, asset.nodeId]));
  });

  /**
   * The node a path names in a loaded tree — by its own path, by the raw path of an asset
   * that hangs on it, or by a spelling the tree keeps under another one now
   * ({@link pathAsKept}) — or the refusal that names the nearest paths.
   */
  const nodeAt = (
    tree: LoadedTree,
    path: string,
  ): Effect.Effect<LoadedNode, SurfaceRefused> => {
    const wanted = normalisedPath(path);
    const paths = new Map<string, LoadedNode>();
    for (const node of tree.nodes.values()) {
      const own = tree.pathOf(node.id);
      if (own === wanted) return Effect.succeed(node);
      if (!paths.has(own)) paths.set(own, node);
    }
    // An asset's own raw path names the node the asset hangs on (ST1 review 1, N4): an
    // agent that has only seen `GET …/api/orders/101` means the node that holds it.
    const holder = tree.assets.find((asset) => asset.raw.includes(wanted));
    const held =
      holder === undefined ? undefined : tree.nodes.get(holder.nodeId);
    if (held !== undefined) return Effect.succeed(held);
    const kept = pathAsKept(tree, wanted);
    if (kept.several !== undefined)
      return Effect.fail(
        new SurfaceRefused({
          reason: "unknown_path",
          path,
          nearest: kept.several,
          detail: `'${wanted}' does not say which template it means: several are at that place: ${kept.several.join("; ")}. Name one of them.`,
        }),
      );
    const now = paths.get(kept.path);
    if (now !== undefined) return Effect.succeed(now);
    const nearest = nearestPaths(kept.path, [...paths.keys()]);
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
   * The node one path names ({@link nodeAt}), or a refusal naming the nearest paths that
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
                // A gRPC method: everything after the host — the prefix it is served
                // under, if any, then `grpc:<key>`.
                nodeId,
                method: null,
                location: surfaceNodePath(chain)
                  .slice(host?.key.length ?? 0)
                  .trimStart(),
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
      // Only the goal's own: `briefing/readable.ts` merges a linked goal's links in.
      for (const row of rows) {
        const own = ownNode.get(row.asset_id);
        // A row on the asset's own node declared nothing.
        if (own === undefined || own === row.node_id) continue;
        // A member the request carried is not an operation it declared (encv): the flow
        // shows the request, and the member is its own node in the structure.
        if (tree.nodes.get(row.node_id)?.level === "member") continue;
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

  /* ── Intents and the reads (surface tree ST2) ──────────────────────────── */

  /**
   * The nodes a new intent names, in the order given and each once. The first path that
   * names no node refuses the lot, with the nearest paths that exist ({@link nodeAt}).
   *
   * An intent names at least one node, with one exception that is not a choice: a target
   * whose tree has no node yet. Nothing can be named there, so the list must be empty —
   * the first intents of a new target are about the target as a whole, and name its first
   * host from the moment a worker's record makes it a node (`nameFirstHosts`). Once the tree
   * has a node an empty list is refused, with the hosts, which are nodes too.
   */
  const resolveSurfaceNodes = Effect.fn("SurfaceStore.resolveSurfaceNodes")(
    function* (targetId: string, paths: readonly string[]) {
      const tree = yield* loadTree(targetId);
      if (tree.nodes.size === 0) {
        if (paths.length === 0) return [];
        return yield* new SurfaceRefused({
          reason: "unknown_path",
          path: paths[0] ?? "",
          nearest: [],
          detail: `This target's tree has no node yet, so there is nothing to name: pass an empty list, nodes: []. Nodes appear when an asset or an observation is recorded.`,
        });
      }
      if (paths.length === 0) {
        const hosts = tree.hosts.map((host) => tree.pathOf(host.id)).sort();
        return yield* new SurfaceRefused({
          reason: "invalid",
          path: "",
          nearest: hosts,
          detail: `An intent names at least one node of the surface tree, by its path. A host is a node too; this target's: ${hosts.join("; ")}.`,
        });
      }
      const named: NamedNode[] = [];
      for (const path of paths) {
        const node = yield* nodeAt(tree, path);
        if (named.some((each) => each.nodeId === node.id)) continue;
        named.push({ nodeId: node.id, path: tree.pathOf(node.id) });
      }
      return named;
    },
  );

  /**
   * Writes the nodes a new intent names, in the transaction that creates it, and answers the
   * path each resolved to. A path that names no node fails the transaction: no intent, no
   * row.
   */
  const writeIntentNodes = Effect.fnUntraced(function* (input: {
    readonly targetId: string;
    readonly intentId: string;
    readonly paths: readonly string[];
  }) {
    const named = yield* resolveSurfaceNodes(input.targetId, input.paths);
    for (const [position, node] of named.entries()) {
      yield* inTx(sql`INSERT INTO intent_nodes (intent_id, node_id, position)
        VALUES (${input.intentId}, ${node.nodeId}, ${position})`);
    }
    return named.map((node) => node.path);
  });

  /**
   * Gives a new intent the nodes of the intents some attempts ran, in the caller's
   * transaction: what `close_draft` closes a draft against is what the closed intent is
   * about. Each node once, in the cited intents' own order.
   */
  const copyIntentNodes = Effect.fnUntraced(function* (input: {
    readonly intentId: string;
    readonly attemptIds: readonly string[];
  }) {
    if (input.attemptIds.length === 0) return;
    yield* inTx(sql`INSERT OR IGNORE INTO intent_nodes (intent_id, node_id, position)
      SELECT ${input.intentId}, node_id,
             ROW_NUMBER() OVER (ORDER BY MIN(position), node_id) - 1
        FROM intent_nodes
       WHERE intent_id IN (SELECT intent_id FROM attempts
                            WHERE id IN ${sql.in(input.attemptIds)})
       GROUP BY node_id`);
  });

  /** The paths of the nodes one intent names, in its order, as the tree stands now. */
  const intentNodePaths = Effect.fn("SurfaceStore.intentNodePaths")(function* (
    intentId: string,
  ) {
    const rows = yield* query(selectIntentNodeRows(intentId));
    const paths: string[] = [];
    for (const row of rows) paths.push(yield* nodePath(row.node_id));
    return paths;
  });

  /** The same for every intent of a goal, by intent id; an intent with none has no entry. */
  const intentNodesForGoal = Effect.fn("SurfaceStore.intentNodesForGoal")(
    function* (goalId: string) {
      const paths = new Map<string, string[]>();
      const rows = yield* query(selectGoalIntentNodes(goalId));
      if (rows.length === 0) return paths;
      const target = yield* query(selectIntentTarget(rows[0]?.intent_id ?? ""));
      if (Option.isNone(target)) return paths;
      const tree = yield* loadTree(target.value.target_id);
      for (const row of rows) {
        const list = paths.get(row.intent_id) ?? [];
        list.push(tree.pathOf(row.node_id));
        paths.set(row.intent_id, list);
      }
      return paths;
    },
  );

  /** An intent that is not finished: it still counts on the nodes it names. */
  const LIVE_INTENT_STATUSES: ReadonlySet<string> = new Set([
    "proposed",
    "open",
    "claimed",
  ]);

  /**
   * A loaded tree as one goal sees it: every node with the goal's counts, parents before
   * their children and siblings by path, and where each node is in that list. Its
   * observation counts take the goals it reads too (surface tree ST4), as its own; its
   * intent counts are its own intents', which are what it plans.
   */
  const structureOf = Effect.fnUntraced(function* (
    tree: LoadedTree,
    goalId: string,
  ) {
    const observationsOn = new Map<string, Set<string>>();
    const readable = yield* readableGoalIds(goalId);
    for (const row of yield* query(selectGoalNodeObservations(readable))) {
      const set = observationsOn.get(row.node_id) ?? new Set<string>();
      set.add(row.observation_id);
      observationsOn.set(row.node_id, set);
    }
    const questionsOn = new Map(
      (yield* query(selectGoalNodeQuestions(readable))).map((row) => [
        row.node_id,
        row,
      ]),
    );
    const intentsOn = new Map<string, Set<string>>();
    for (const row of yield* query(selectGoalIntentNodes(goalId))) {
      if (!LIVE_INTENT_STATUSES.has(row.status)) continue;
      const set = intentsOn.get(row.node_id) ?? new Set<string>();
      set.add(row.intent_id);
      intentsOn.set(row.node_id, set);
    }
    const byPath = (a: LoadedNode, b: LoadedNode): number => {
      const left = tree.pathOf(a.id);
      const right = tree.pathOf(b.id);
      return left < right ? -1 : left > right ? 1 : 0;
    };
    const lines: SurfaceStructureNode[] = [];
    const indexOf = new Map<string, number>();
    /** What one node has with those below it: the observations and the live intents. */
    interface Below {
      readonly observations: Set<string>;
      readonly intents: Set<string>;
    }
    const visit = (node: LoadedNode, depth: number): Below => {
      const index = lines.length;
      const own = observationsOn.get(node.id) ?? new Set<string>();
      const naming = intentsOn.get(node.id) ?? new Set<string>();
      const below: Below = {
        observations: new Set(own),
        intents: new Set(naming),
      };
      indexOf.set(node.id, index);
      lines.push({
        path: tree.pathOf(node.id),
        depth,
        level: node.level,
        observations: own.size,
        observationsBelow: 0,
        observationsUnder: 0,
        questions: questionsOn.get(node.id)?.questions ?? 0,
        openQuestions: questionsOn.get(node.id)?.open_questions ?? 0,
        intents: naming.size,
        intentsBelow: 0,
      });
      // What is recorded strictly below: an observation on this node and on one under it
      // is counted here too (ST3a review 1, F1).
      const strictlyBelow = new Set<string>();
      for (const child of [...(tree.children.get(node.id) ?? [])].sort(
        byPath,
      )) {
        const under = visit(child, depth + 1);
        for (const id of under.observations) {
          below.observations.add(id);
          strictlyBelow.add(id);
        }
        for (const id of under.intents) below.intents.add(id);
      }
      const line = lines[index];
      if (line !== undefined)
        lines[index] = {
          ...line,
          observationsBelow: below.observations.size,
          observationsUnder: strictlyBelow.size,
          intentsBelow: below.intents.size,
        };
      return below;
    };
    for (const host of [...tree.hosts].sort(byPath)) visit(host, 0);
    return { lines, indexOf };
  });

  /**
   * What the Surface graph page counts (round graphids, {@link SurfaceNodeCounts}): for one
   * goal, its positives and questions with those of the goals it reads and its own intents, as
   * {@link structureOf} takes them; without one, every goal's of the target.
   *
   * A positive counts once, at its main place: its placement, else the lowest node above
   * everything it tested. One with neither is in `unplacedPositives`.
   */
  const surfaceCounts = Effect.fn("SurfaceStore.surfaceCounts")(function* (
    targetId: string,
    goalId?: string,
  ) {
    const tree = yield* loadTree(targetId);
    const own =
      goalId === undefined
        ? (yield* query(selectTargetGoalIds(targetId))).map((row) => row.id)
        : [goalId];
    const readable =
      goalId === undefined ? own : yield* readableGoalIds(goalId);

    const tested = new Map<string, string[]>();
    for (const row of yield* query(selectUnplacedPositiveNodes(readable)))
      tested.set(row.observation_id, [
        ...(tested.get(row.observation_id) ?? []),
        row.node_id,
      ]);
    /** The lowest node on every chain: the last step the chains still agree on. */
    const above = (nodeIds: readonly string[]): string | undefined => {
      const chains = nodeIds.map((id) =>
        tree.chainOf(id).map((node) => node.id),
      );
      return chains[0]
        ?.filter((id, index) => chains.every((chain) => chain[index] === id))
        .at(-1);
    };
    const positivesOn = new Map<string, number>();
    /** Each positive's main place, as a path: what the sheet of that node lists. */
    const places = new Map<string, string>();
    let unplacedPositives = 0;
    for (const row of yield* query(selectPositives(readable))) {
      const place = row.node_id ?? above(tested.get(row.observation_id) ?? []);
      if (place === undefined) unplacedPositives += 1;
      else {
        positivesOn.set(place, (positivesOn.get(place) ?? 0) + 1);
        places.set(row.observation_id, tree.pathOf(place));
      }
    }
    const questionsOn = new Map(
      (yield* query(selectGoalNodeQuestions(readable))).map((row) => [
        row.node_id,
        row.open_questions,
      ]),
    );
    const intentsOn = new Map<string, Set<string>>();
    for (const goal of own)
      for (const row of yield* query(selectGoalIntentNodes(goal))) {
        if (!LIVE_INTENT_STATUSES.has(row.status)) continue;
        const set = intentsOn.get(row.node_id) ?? new Set<string>();
        set.add(row.intent_id);
        intentsOn.set(row.node_id, set);
      }

    const byPath = (a: LoadedNode, b: LoadedNode): number => {
      const left = tree.pathOf(a.id);
      const right = tree.pathOf(b.id);
      return left < right ? -1 : left > right ? 1 : 0;
    };
    const counts: SurfaceNodeCounts[] = [];
    // A positive and a question are on one node each, so they add up; an intent can name a
    // node and one below it, so its ids are gathered.
    const visit = (
      node: LoadedNode,
    ): { positives: number; questions: number; intents: Set<string> } => {
      const index = counts.length;
      const naming = intentsOn.get(node.id) ?? new Set<string>();
      const line: SurfaceNodeCounts = {
        path: tree.pathOf(node.id),
        positives: positivesOn.get(node.id) ?? 0,
        positivesBelow: 0,
        openQuestions: questionsOn.get(node.id) ?? 0,
        openQuestionsBelow: 0,
        intents: naming.size,
        intentsBelow: 0,
      };
      counts.push(line);
      const below = {
        positives: line.positives,
        questions: line.openQuestions,
        intents: new Set(naming),
      };
      for (const child of [...(tree.children.get(node.id) ?? [])].sort(
        byPath,
      )) {
        const under = visit(child);
        below.positives += under.positives;
        below.questions += under.questions;
        for (const id of under.intents) below.intents.add(id);
      }
      counts[index] = {
        ...line,
        positivesBelow: below.positives,
        openQuestionsBelow: below.questions,
        intentsBelow: below.intents.size,
      };
      return below;
    };
    for (const host of [...tree.hosts].sort(byPath)) visit(host);
    return { counts, unplacedPositives, places };
  });

  /**
   * Every node of a target in tree order — parents before their children, siblings by path —
   * with its path as the tree stands: what the constraints are grouped and resolved by.
   */
  const surfaceNodeOrder = Effect.fn("SurfaceStore.surfaceNodeOrder")(
    function* (targetId: string) {
      const tree = yield* loadTree(targetId);
      const byPath = (a: LoadedNode, b: LoadedNode): number => {
        const left = tree.pathOf(a.id);
        const right = tree.pathOf(b.id);
        return left < right ? -1 : left > right ? 1 : 0;
      };
      const order: OrderedNode[] = [];
      const visit = (node: LoadedNode): void => {
        order.push({
          nodeId: node.id,
          parentId: node.parentId,
          path: tree.pathOf(node.id),
        });
        for (const child of [...(tree.children.get(node.id) ?? [])].sort(
          byPath,
        ))
          visit(child);
      };
      for (const host of [...tree.hosts].sort(byPath)) visit(host);
      return order;
    },
  );

  /** One node's own line and everything below it, out of a pre-ordered structure. */
  const subtreeOf = (
    lines: readonly SurfaceStructureNode[],
    index: number,
  ): readonly SurfaceStructureNode[] => {
    const top = lines[index];
    if (top === undefined) return [];
    let end = index + 1;
    while ((lines[end]?.depth ?? -1) > top.depth) end += 1;
    return lines.slice(index, end);
  };

  /**
   * The surface tree as one goal sees it ({@link SurfaceStructureNode}): the whole target's,
   * or — with a `path` — that node and what is below it. `depth` is how many levels below
   * the top to go: 0 is the top alone (every host, or the one node), absent is all of it.
   */
  const surfaceStructure = Effect.fn("SurfaceStore.surfaceStructure")(
    function* (
      goalId: string,
      options: {
        readonly path?: string | undefined;
        readonly depth?: number | undefined;
      } = {},
    ) {
      const goal = yield* query(selectGoalTarget(goalId));
      if (Option.isNone(goal)) return [];
      const tree = yield* loadTree(goal.value.target_id);
      const { lines, indexOf } = yield* structureOf(tree, goalId);
      let wanted: readonly SurfaceStructureNode[] = lines;
      let top = 0;
      if (options.path !== undefined) {
        const node = yield* nodeAt(tree, options.path);
        wanted = subtreeOf(lines, indexOf.get(node.id) ?? -1);
        top = wanted[0]?.depth ?? 0;
      }
      const depth = options.depth;
      return depth === undefined
        ? wanted
        : wanted.filter((line) => line.depth - top <= depth);
    },
  );

  /**
   * What one goal has recorded on a node, or on its ancestors (see {@link NodeObservations}):
   * the two read tools' one query. An observation another goal recorded is not in it —
   * unless the goal reads that goal (surface tree ST4) — nor is one that was dismissed. `depth` bounds an ancestor read — 1 is the parent alone.
   */
  const nodeObservations = Effect.fn("SurfaceStore.nodeObservations")(
    function* (input: {
      readonly goalId: string;
      readonly path: string;
      readonly ancestors: boolean;
      readonly depth?: number | undefined;
    }) {
      const goal = yield* query(selectGoalTarget(input.goalId));
      if (Option.isNone(goal)) {
        return yield* new SurfaceRefused({
          reason: "invalid",
          path: input.path,
          nearest: [],
          detail: `goal ${input.goalId} is not recorded, so nothing was read`,
        });
      }
      const tree = yield* loadTree(goal.value.target_id);
      const node = yield* nodeAt(tree, input.path);
      const named = (each: LoadedNode): NamedNode => ({
        nodeId: each.id,
        path: tree.pathOf(each.id),
      });
      const above = tree.chainOf(node.id).slice(0, -1).reverse();
      const read = input.ancestors
        ? (input.depth === undefined ? above : above.slice(0, input.depth)).map(
            named,
          )
        : [named(node)];
      const rows =
        read.length === 0
          ? []
          : yield* query(
              selectGoalObservationsOnNodes(
                yield* readableGoalIds(input.goalId),
                read.map((each) => each.nodeId),
              ),
            );
      let below: NodeObservations["below"] = [];
      if (!input.ancestors) {
        const { lines, indexOf } = yield* structureOf(tree, input.goalId);
        const own = subtreeOf(lines, indexOf.get(node.id) ?? -1);
        const top = own[0]?.depth ?? 0;
        below = own
          .filter(
            (line) => line.depth === top + 1 && line.observationsBelow > 0,
          )
          .map((line) => ({
            path: line.path,
            observations: line.observationsBelow,
          }));
      }
      const result: NodeObservations = {
        node: named(node),
        read,
        rows: rows.map((row) => ({
          observationId: row.observation_id,
          sequence: row.sequence,
          nodeId: row.node_id,
        })),
        below,
      };
      return result;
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
      // A claim placed on the node is on the one that survives (round ptree).
      yield* inTx(
        sql`UPDATE observation_placements SET node_id = ${into}
             WHERE node_id = ${from}`,
      );
      // A question about the node is about the one that survives (encv).
      yield* inTx(
        sql`UPDATE observation_dimensions SET node_id = ${into}
             WHERE node_id = ${from}`,
      );
      yield* moveIntentRows(from, into);
      // Its live constraints sit on the node that survives (surface tree ST3b-2). Nothing
      // else changes for them — no revision, no steer: the place was renamed, not the rule.
      // A retired or rejected one keeps the path it had and loses the node (ST3c, L5).
      yield* inTx(
        sql`UPDATE constraints SET node_id = ${into}
             WHERE node_id = ${from}
               AND status IN ('pending', 'operator_review', 'approved')`,
      );
      const fromPath = yield* nodePath(from);
      yield* inTx(
        sql`UPDATE constraints SET node_path = ${fromPath}, node_id = NULL
             WHERE node_id = ${from}`,
      );
      // Its facts, as its rules: the place was renamed (surface tree ST4).
      yield* factsFollow(from, into);
      yield* relationshipsFollow(from, into);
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

  /** A correction's event: the operator's, or a butler's under its round's scope. */
  const correctionEvent = (
    targetId: string,
    kind: string,
    operation: string,
    nodeId: string,
    payload: Record<string, unknown>,
    at: number,
    callerScope = `${targetId}/operator`,
  ) =>
    inTx(
      deps.appendEvent({
        kind,
        targetId,
        callerScope,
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
   * The corrections two merged subtrees disagree on, about one raw segment:
   *
   * - it is its own literal node under one of the nodes becoming one, and a member of a
   *   template under another (ST1 review 1, L3) — `other` is the literal;
   * - it is a member of two templates that stay two, one under each (ST1 review 2, R2-2):
   *   differently named, so nothing pairs them — `other` is the second template.
   *
   * Merging would leave that segment both — and of two operator rules for it under one
   * parent, one would be dropped without a word — so the merge is refused and the operator
   * makes them agree first. `group` are nodes that become one node; what is below them is
   * paired the way {@link mergeInto} pairs it, by key and the inferred templates together.
   */
  const mergeConflict = (
    tree: LoadedTree,
    members: ReadonlyMap<string, ReadonlySet<string>>,
    group: readonly LoadedNode[],
  ):
    | {
        readonly segment: string;
        readonly template: LoadedNode;
        readonly other: LoadedNode;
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
      if (template !== undefined) return { segment, template, other: literal };
    }
    // The inferred templates are one node, with whatever shares a name with one of them.
    const inferredKeys = new Set(
      children.filter((node) => node.inferred).map((node) => node.key),
    );
    const pairKey = (child: LoadedNode): string =>
      inferredKeys.has(child.key) ? "{inferred}" : child.key;
    // Two templates that stay two, each holding the same raw segment.
    const templates = children.filter((node) => isTemplateKey(node.key));
    for (const [index, template] of templates.entries()) {
      for (const other of templates.slice(index + 1)) {
        if (
          other.parentId === template.parentId ||
          pairKey(other) === pairKey(template)
        )
          continue;
        const theirs = members.get(other.id);
        const segment = [...(members.get(template.id) ?? [])]
          .sort()
          .find((each) => theirs?.has(each) === true);
        if (segment !== undefined) return { segment, template, other };
      }
    }
    const paired = new Map<string, LoadedNode[]>();
    for (const child of children) {
      const key = pairKey(child);
      paired.set(key, [...(paired.get(key) ?? []), child]);
    }
    for (const nodes of paired.values()) {
      const found = mergeConflict(tree, members, nodes);
      if (found !== undefined) return found;
    }
    return undefined;
  };

  /** A segment the operator took out of a template: its rule names its own literal node. */
  const takenOut = (tree: LoadedTree, node: LoadedNode): boolean =>
    tree.rules.get(node.parentId ?? "")?.get(node.key.slice(1)) === node.id;

  /**
   * Why a butler may not make this merge, or undefined (round graphids). It acts by itself,
   * so it never undoes the operator: not a segment they took out of a template, and not two
   * templates, which somebody named apart. And one segment alone shows no kind.
   */
  const butlerMergeProblem = (
    tree: LoadedTree,
    parentId: string,
    merged: readonly LoadedNode[],
    beside: readonly LoadedNode[],
  ): string | undefined => {
    const kept = merged.filter((node) => takenOut(tree, node));
    if (kept.length > 0)
      return `The operator took ${kept.map((node) => tree.pathOf(node.id)).join(" and ")} out of a template: leave ${kept.length === 1 ? "it" : "them"} as ${kept.length === 1 ? "it is" : "they are"}, and send the call again without ${kept.length === 1 ? "it" : "them"} if others remain.`;
    const templates = merged.filter((node) => isTemplateKey(node.key));
    if (templates.length > 1)
      return `${templates.map((node) => tree.pathOf(node.id)).join(" and ")} are two templates, and only the operator makes two into one.`;
    if (merged.length === templates.length)
      return `Every path given is the template ${tree.pathOf(templates[0]?.id ?? "")} already: there is nothing left to merge.`;
    if (merged.length === 1 && beside.length !== 1)
      return `${tree.pathOf(merged[0]?.id ?? "")} is one segment, and one value does not show a kind: name at least two under ${tree.pathOf(parentId)}, or the template it belongs to beside it.`;
    return undefined;
  };

  /**
   * The places of a target's tree where path segments may be values of one kind (round
   * graphids): every node with two or more literal REST segments under it, or one beside a
   * template — what a round's butler is handed to judge. A segment the operator took out of
   * a template is not among them. The places with the most segments first: a place where a
   * new segment keeps appearing is the likeliest to hold ids.
   */
  const mergePlaces = Effect.fn("SurfaceStore.mergePlaces")(function* (
    targetId: string,
  ) {
    const made = new Map(
      (yield* query(selectTargetNodes(targetId))).map((row) => [
        row.id,
        row.created_at,
      ]),
    );
    const tree = yield* loadTree(targetId);
    const places: MergePlace[] = [];
    for (const parent of tree.nodes.values()) {
      const children = namespacesUnder(tree, parent.id);
      const literals = children.filter(
        (node) =>
          !isTemplateKey(node.key) && node.key !== "/" && !takenOut(tree, node),
      );
      const templates = children.filter((node) => isTemplateKey(node.key));
      if (literals.length + Math.min(templates.length, 1) < 2) continue;
      if (literals.length === 0) continue;
      places.push({
        parent: tree.pathOf(parent.id),
        segments: literals.map((node) => node.key.slice(1)).sort(),
        templates: templates.map((node) => node.key.slice(1)).sort(),
        newest: Math.max(...literals.map((node) => made.get(node.id) ?? 0)),
      });
    }
    places.sort(
      (a, b) =>
        b.segments.length - a.segments.length ||
        a.parent.localeCompare(b.parent),
    );
    // When a butler of this target last read its inbox and finished.
    const looked = yield* query(
      sql<{ at: number | null }>`SELECT MAX(s.started_at) AS at
          FROM round_stages s JOIN planner_rounds r ON r.id = s.round_id
         WHERE r.target_id = ${targetId} AND s.kind = 'butler'
           AND s.status = 'done'`,
    );
    const since = looked[0]?.at ?? 0;
    return { places, unseen: places.some((place) => place.newest > since) };
  });

  /**
   * Merges REST path nodes under one parent into one template (the operator's correction,
   * and a round's butler's: {@link butlerMergeProblem}).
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
      /** A round's butler merging by itself: its caller scope. Absent: the operator. */
      butler?: string,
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
          const beside = namespacesUnder(tree, parentId).filter((node) =>
            isTemplateKey(node.key),
          );
          if (butler !== undefined) {
            const problem = butlerMergeProblem(tree, parentId, merged, beside);
            if (problem !== undefined)
              return yield* refuse(first, `${problem} Nothing was changed.`);
          }
          // The butler gives no name: a place that has one template keeps it.
          const only =
            butler !== undefined && beside.length === 1 ? beside[0] : undefined;
          const key =
            name === undefined
              ? (templates[0]?.key ?? only?.key ?? INFERRED_TEMPLATE_KEY)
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
            const template = tree.pathOf(conflict.template.id);
            const other = tree.pathOf(conflict.other.id);
            if (isTemplateKey(conflict.other.key)) {
              return yield* refuse(
                first,
                `These disagree about the segment '${conflict.segment}': it is inside the template ${template} and inside the template ${other}. Merged, it would be in both, and one of the two would stop taking it. Make them agree first — split '${conflict.segment}' out of one of them — then merge again. Nothing was changed.`,
              );
            }
            // "The template beside it" only when the literal has one (ST1 review 2, R2-5).
            const near = (
              tree.children.get(conflict.other.parentId ?? "") ?? []
            ).find((node) => isRestNamespace(node) && isTemplateKey(node.key));
            return yield* refuse(
              first,
              `These disagree about the segment '${conflict.segment}': it is its own node at ${other} and inside the template ${template}. Merged, it would be both. Make them agree first — split '${conflict.segment}' out of ${template}, or ${
                near === undefined
                  ? `merge ${other} by itself, which makes it a template`
                  : `merge ${other} into the template beside it, ${tree.pathOf(near.id)}`
              } — then merge again. Nothing was changed.`,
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
          yield* correctionEvent(
            targetId,
            "surface.merged",
            "merge_surface_nodes",
            templateId,
            {
              merged: merged
                .filter((node) => node.id !== templateId || merged.length === 1)
                .map((node) => tree.pathOf(node.id)),
              into: path,
              ...(butler === undefined ? {} : { by: "butler" }),
            },
            at,
            butler,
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
              const copy = yield* ensureNode({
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
              // Its evidence (round contexts1), from the template itself down: a way in named
              // on `/orders/{id}` through this asset is on `/orders/2024` now. One above the
              // template, or on the host's own members, is where it was.
              for (const row of yield* inTx(
                selectEvidenceNodes(asset.assetId),
              )) {
                const chain = tree.chainOf(row.node_id);
                const at = chain.findIndex((node) => node.id === template.id);
                if (at === -1) continue;
                yield* moveEvidence(
                  asset.assetId,
                  row.node_id,
                  yield* mirror(chain.slice(at + 1), literalId),
                );
              }
            }
            for (const [nodeId, copy] of copies) {
              const load = yield* inTx(selectNodeLoad(nodeId));
              if (load.assets > 0) continue;
              // A node that holds a constraint or a fact, or has one below it, stays where it
              // is with what it holds (surface tree ST3b-2, ST4): a split leaves a rule or a
              // fact on the template.
              if ((yield* rulesUnder(nodeId)) > 0) continue;
              // Its last asset left: what was declared below it goes with that asset.
              const parent = tree.nodes.get(nodeId)?.parentId ?? null;
              yield* mergeInto(targetId, nodeId, copy);
              yield* pruneUp(parent);
            }
            literals.push(literalId);
          }
          const after = yield* loadTree(targetId);
          const paths = literals.map((id) => after.pathOf(id));
          yield* correctionEvent(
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
    /** Prunes a node a constraint stopped holding; inside the caller's transaction. */
    releaseNode,
    /** Writes the nodes one observation is recorded on; inside the caller's transaction. */
    linkObservationNodes,
    /** The node an untested dimension is about; inside the caller's transaction. */
    dimensionNode,
    /** The nodes an observation's links name, read before its write; inside the caller's. */
    placementCandidates,
    keptPath,
    /** Places one observation on a node; inside the caller's transaction. */
    placeObservation,
    /** The way in of one stored observation's connection; inside the caller's transaction. */
    observationWayIn,
    /** What a path names before a write, for a connection's check. */
    recordedNode,
    /** What one observation's placement covers; inside the caller's transaction. */
    placementReceipt,
    observationPlacement,
    surfaceTree,
    surfaceNodePaths,
    assetNodes,
    resolveSurfacePath,
    surfaceLinksForGoal,
    /** The nodes some paths name, or the refusal naming the nearest. */
    resolveSurfaceNodes,
    /** Writes a new intent's nodes; inside the caller's transaction. */
    writeIntentNodes,
    /** Gives a closed draft's intent the nodes of what it was closed against; inside the caller's. */
    copyIntentNodes,
    intentNodePaths,
    intentNodesForGoal,
    surfaceStructure,
    surfaceCounts,
    surfaceNodeOrder,
    nodeObservations,
    mergePlaces,
    mergeSurfaceNodes,
    splitSurfaceTemplate,
  };
});

/** What {@link makeSurfaceOperations} yields: the surface tree's reads and writes. */
export type SurfaceOperations = Effect.Success<
  ReturnType<typeof makeSurfaceOperations>
>;
