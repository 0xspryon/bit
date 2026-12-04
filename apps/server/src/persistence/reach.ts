/**
 * Where a rule about a node reaches (surface tree ST3b-2, ST4): **one reach function for
 * constraints and facts.** Both sit on one node of the surface tree, or on the whole target,
 * and both reach every intent that names that node or a node below it — never one above it,
 * never a sibling. A worker anchored above one gets a count and the read that lists it.
 *
 * Pure but for {@link selectRunningAttemptRows}, the one query both stores read running
 * attempts with: the tree comes in as {@link OrderedNode}s, the attempts as rows, each read
 * in the caller's transaction.
 */
import type { SqlClient } from "effect/sql";

import type { OrderedNode } from "./surfaceStore";

/** A tree as the rules read it: each node's path, place and parents. */
export interface Reach {
  readonly order: readonly OrderedNode[];
  readonly pathOf: (nodeId: string | null) => string | null;
  /** Where a node stands in tree order; the whole target is before every node. */
  readonly rankOf: (nodeId: string | null) => number;
  /** A node and everything above it. */
  readonly chainOf: (nodeId: string) => ReadonlySet<string>;
}

export const reachOf = (order: readonly OrderedNode[]): Reach => {
  const byId = new Map(
    order.map((node, index) => [node.nodeId, { node, index }]),
  );
  const chains = new Map<string, ReadonlySet<string>>();
  const chainOf = (nodeId: string): ReadonlySet<string> => {
    const known = chains.get(nodeId);
    if (known !== undefined) return known;
    const chain = new Set<string>();
    let next: string | null = nodeId;
    while (next !== null && !chain.has(next)) {
      chain.add(next);
      next = byId.get(next)?.node.parentId ?? null;
    }
    chains.set(nodeId, chain);
    return chain;
  };
  return {
    order,
    pathOf: (nodeId) =>
      nodeId === null ? null : (byId.get(nodeId)?.node.path ?? nodeId),
    rankOf: (nodeId) =>
      nodeId === null ? -1 : (byId.get(nodeId)?.index ?? order.length),
    chainOf,
  };
};

/** Whether a rule on `nodeId` (null: the whole target) reaches an intent naming `intentNodes`. */
export const reaches = (
  reach: Reach,
  nodeId: string | null,
  intentNodes: readonly string[],
): boolean =>
  nodeId === null ||
  intentNodes.some((named) => reach.chainOf(named).has(nodeId));

/** Whether a rule on `nodeId` sits strictly below one of an intent's nodes. */
export const sitsBelow = (
  reach: Reach,
  nodeId: string | null,
  intentNodes: readonly string[],
): boolean =>
  nodeId !== null &&
  intentNodes.some(
    (named) => named !== nodeId && reach.chainOf(nodeId).has(named),
  );

/** A running attempt with the nodes its intent names. */
export interface RunningAttempt {
  readonly attemptId: string;
  readonly intentId: string;
  readonly goalId: string | null;
  readonly nodes: readonly string[];
}

/** What a running attempt is told of one changed rule. */
export type NoticeKind = "applies" | "changed" | "lifted";

/** One running attempt to tell, and what. */
export interface Notice {
  readonly attemptId: string;
  readonly intentId: string;
  readonly what: NoticeKind;
}

/**
 * Who to tell of one change: the attempts running where the rule reached (`before`) and where
 * it reaches now (`after`); `undefined` is "nowhere". One reached by both is told only when
 * what it says changed (`reworded`).
 */
export const noticesAmong = (
  reach: Reach,
  running: readonly RunningAttempt[],
  before: { readonly nodeId: string | null } | undefined,
  after: { readonly nodeId: string | null } | undefined,
  reworded: boolean,
): readonly Notice[] => {
  const notices: Notice[] = [];
  for (const attempt of running) {
    const was =
      before !== undefined && reaches(reach, before.nodeId, attempt.nodes);
    const is =
      after !== undefined && reaches(reach, after.nodeId, attempt.nodes);
    const what: NoticeKind | undefined =
      is && !was
        ? "applies"
        : was && !is
          ? "lifted"
          : is && was && reworded
            ? "changed"
            : undefined;
    if (what !== undefined)
      notices.push({
        attemptId: attempt.attemptId,
        intentId: attempt.intentId,
        what,
      });
  }
  return notices;
};

/** Rows of the running-attempts query, grouped one attempt each with its nodes in order. */
export const runningAttemptsOf = (
  rows: readonly {
    readonly attempt_id: string;
    readonly intent_id: string;
    readonly goal_id: string | null;
    readonly node_id: string | null;
  }[],
): readonly RunningAttempt[] => {
  const by = new Map<string, RunningAttempt & { nodes: string[] }>();
  for (const row of rows) {
    const attempt = by.get(row.attempt_id) ?? {
      attemptId: row.attempt_id,
      intentId: row.intent_id,
      goalId: row.goal_id,
      nodes: [],
    };
    if (row.node_id !== null) attempt.nodes.push(row.node_id);
    by.set(row.attempt_id, attempt);
  }
  return [...by.values()];
};

/** Every running attempt of a target, with the nodes its intent names, in start order. */
export const selectRunningAttemptRows = (
  sql: SqlClient.SqlClient,
  targetId: string,
) =>
  sql<{
    attempt_id: string;
    intent_id: string;
    goal_id: string | null;
    node_id: string | null;
  }>`SELECT a.id AS attempt_id, a.intent_id AS intent_id, i.goal_id AS goal_id,
             n.node_id AS node_id
        FROM attempts AS a
        JOIN intents AS i ON i.id = a.intent_id
        LEFT JOIN intent_nodes AS n ON n.intent_id = a.intent_id
       WHERE a.target_id = ${targetId} AND a.status = 'running'
       ORDER BY a.started_at, a.id, n.position`;
