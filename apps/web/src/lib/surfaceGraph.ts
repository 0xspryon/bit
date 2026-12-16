/**
 * The Surface graph page's model (SGP): the target's surface tree as rows, the counts each
 * row shows for the chosen goal (or the whole target), and the filter.
 *
 * **Nothing here counts anything bit does not.** A row's numbers are read straight off the
 * server's two trees — the whole target's (`SurfaceNodeView`: assets and observations, on
 * the node and below it) and one goal's (`SurfaceStructureNode`: its observations on the
 * node and strictly under it, open questions, unfinished intents). The one roll-up shown
 * is on a collapsed row, for observations (and, for the whole target, assets), and it is a
 * field the tree carries, never worked out here: one goal's "below" is `observationsUnder`,
 * the whole target's "in all" is `observationsBelow` / `assetsBelow`; see {@link countCell}.
 *
 * **REST namespaces are folded.** The tree has one node per path segment (`/api`,
 * `/api/orders`, `/api/orders/{id}`), and the design draws an operation under its host
 * with its whole path (`GET /api/orders/{id}`). A REST namespace that holds nothing of its
 * own in the chosen view is not drawn: its children hang under the nearest drawn ancestor.
 * One that holds something (an asset, an observation, a question, an intent or a
 * constraint on itself) keeps its row, with its path as its name.
 *
 * Pure: no DOM, no Svelte, so the DOM-free suite tests it.
 */
import {
  MEMBER_KINDS,
  normaliseHost,
  scopeStateOf,
  type ConstraintView,
  type ConstraintsView,
  type GoalView,
  type OperationProtocol,
  type ScopeView,
  type SurfaceLevel,
  type SurfaceNodeView,
  type SurfaceStructureNode,
} from "@bit/contracts";

/** The goal the page reads its numbers for: one goal, or the whole target. */
export const WHOLE_TARGET = "whole";

/** Past this many hosts, every host starts collapsed (G6). */
export const COLLAPSE_HOSTS_PAST = 20;

/** One node as the page draws it. */
export interface GraphNode {
  readonly nodeId: string;
  /** The nearest drawn ancestor; null for a host. */
  readonly parentId: string | null;
  readonly path: string;
  readonly level: SurfaceLevel;
  readonly protocol: OperationProtocol | null;
  /** How many drawn ancestors it has: 0 for a host. */
  readonly depth: number;
  /** What the badge says: `host`, `GET`, `cookie`, `gql field`… or "" for a namespace. */
  readonly badge: string;
  /** The badge's kind of drawing. */
  readonly badgeKind: "host" | "method" | "member" | "declared" | "none";
  /** The node's name beside its badge: `/api/orders/{id}`, `session`, `Query.order`. */
  readonly name: string;
  /** A transport's protocol, drawn as a dashed badge after its name (`graphql`). */
  readonly carries: OperationProtocol | null;
  /** The host:port it is on. */
  readonly host: string;
  /** The HTTP method its path starts with, or "". */
  readonly method: string;
  /** The member kind of a member row, or "". */
  readonly memberKind: string;
  /** A host the scope labels out. */
  readonly outOfScope: boolean;
  readonly childIds: readonly string[];
  /** The whole target's counts. */
  readonly whole: {
    readonly assets: number;
    readonly assetsBelow: number;
    readonly observations: number;
    readonly observationsBelow: number;
  };
}

/** The tree as the page draws it: nodes in tree order, by id, and the hosts. */
export interface Graph {
  readonly nodes: readonly GraphNode[];
  readonly byId: ReadonlyMap<string, GraphNode>;
  readonly byPath: ReadonlyMap<string, GraphNode>;
  readonly hostIds: readonly string[];
}

/** What one goal's tree says of one node, by path. */
export type GoalCounts = ReadonlyMap<string, SurfaceStructureNode>;

export const goalCountsOf = (
  nodes: readonly SurfaceStructureNode[],
): GoalCounts => new Map(nodes.map((node) => [node.path, node]));

const declaredBadge = (
  level: SurfaceLevel,
  protocol: OperationProtocol | null,
): string => {
  switch (protocol) {
    case "graphql":
      return level === "operation" ? "gql field" : "gql type";
    case "jsonrpc":
      return level === "operation" ? "rpc method" : "rpc";
    case "mcp":
      return level === "operation" ? "mcp tool" : "mcp";
    case "grpc":
      return level === "operation"
        ? "grpc method"
        : level === "transport"
          ? "grpc"
          : "grpc";
    default:
      return "";
  }
};

/** The member kind a member key starts with (`response body: avatar` → `response body`). */
const memberKindOf = (key: string): string =>
  MEMBER_KINDS.find((kind) => key.startsWith(`${kind}:`)) ?? "";

/** The method a path starts with: its first word, when that word is all capitals. */
const methodOf = (path: string): string => {
  const first = path.split(" ")[0] ?? "";
  return /^[A-Z]+$/u.test(first) && path.includes(" ") ? first : "";
};

/** A REST path from the host: `GET shop:80/api/x` → `/api/x`, `shop:80/api` → `/api`. */
const restPathOf = (path: string, host: string): string => {
  const located =
    methodOf(path) === "" ? path : path.slice(path.indexOf(" ") + 1);
  const where = located.split(" ")[0] ?? "";
  return where.startsWith(host) ? where.slice(host.length) || "/" : where;
};

/**
 * Whether a host is out of scope: the scope's entries or a host label say so. A host nothing
 * covers is `out` by default too, and that is not drawn as excluded — the Assets page's
 * "Excluded" filter makes the same cut: excluded means somebody said so.
 */
const outOfScopeOf = (host: string, scope: ScopeView | undefined): boolean => {
  if (scope === undefined) return false;
  const subject = normaliseHost(host);
  const label = scope.hostLabels.find(
    (each) => normaliseHost(each.host) === subject,
  );
  const state = scopeStateOf({
    entries: scope.entries.map((entry) => ({ ...entry, targetId: "" })),
    hostLabel: label === undefined ? undefined : { ...label, targetId: "" },
    subject: { host: subject },
  });
  return state.state === "out" && state.by._tag !== "default";
};

/** A node holds something of its own in the view, or a constraint sits on it. */
const holdsSomething = (
  node: SurfaceNodeView,
  goal: GoalCounts | undefined,
  constrained: ReadonlySet<string>,
): boolean => {
  if (node.assets > 0 || constrained.has(node.path)) return true;
  if (goal === undefined) return node.observations > 0;
  const line = goal.get(node.path);
  return (
    line !== undefined &&
    (line.observations > 0 || line.questions > 0 || line.intents > 0)
  );
};

/**
 * The drawn tree out of the server's: REST namespaces that hold nothing folded away, every
 * other node with its badge, name and drawn depth. The order is the server's: parents
 * first, siblings by path.
 */
export const buildGraph = (
  tree: readonly SurfaceNodeView[],
  options: {
    readonly goal?: GoalCounts | undefined;
    readonly scope?: ScopeView | undefined;
    readonly constraintPaths?: ReadonlySet<string> | undefined;
  } = {},
): Graph => {
  const constrained = options.constraintPaths ?? new Set<string>();
  const raw = new Map(tree.map((node) => [node.nodeId, node]));
  const drawnParent = new Map<string, string | null>();
  const hostOf = new Map<string, string>();
  const folded = new Set<string>();
  for (const node of tree) {
    const parent =
      node.parentId === null ? null : (raw.get(node.parentId) ?? null);
    hostOf.set(
      node.nodeId,
      parent === null ? node.key : (hostOf.get(parent.nodeId) ?? node.key),
    );
    if (
      node.level === "namespace" &&
      node.protocol === "rest" &&
      !holdsSomething(node, options.goal, constrained)
    )
      folded.add(node.nodeId);
    let up = node.parentId;
    while (up !== null && folded.has(up)) up = raw.get(up)?.parentId ?? null;
    drawnParent.set(node.nodeId, up);
  }
  const children = new Map<string, string[]>();
  const depthOf = new Map<string, number>();
  const nodes: GraphNode[] = [];
  for (const node of tree) {
    if (folded.has(node.nodeId)) continue;
    const parentId = drawnParent.get(node.nodeId) ?? null;
    const depth = parentId === null ? 0 : (depthOf.get(parentId) ?? 0) + 1;
    depthOf.set(node.nodeId, depth);
    if (parentId !== null) {
      const list = children.get(parentId) ?? [];
      list.push(node.nodeId);
      children.set(parentId, list);
    }
    const host = hostOf.get(node.nodeId) ?? "";
    const memberKind = node.level === "member" ? memberKindOf(node.key) : "";
    const declared = node.protocol !== null && node.protocol !== "rest";
    let badge = "";
    let badgeKind: GraphNode["badgeKind"] = "none";
    let name = node.key;
    if (node.level === "host") {
      badge = "host";
      badgeKind = "host";
    } else if (node.level === "member") {
      badge = memberKind;
      badgeKind = "member";
      name =
        memberKind === ""
          ? node.key
          : node.key.slice(memberKind.length + 1).trim();
    } else if (declared) {
      badge = declaredBadge(node.level, node.protocol);
      badgeKind = "declared";
      // The protocol's own part of the path: `graphql:Query.order` → `Query.order`.
      const marker = `${node.protocol ?? ""}:`;
      const at = node.path.lastIndexOf(` ${marker}`);
      name = at === -1 ? node.key : node.path.slice(at + marker.length + 1);
    } else if (node.level === "operation" || node.level === "transport") {
      badge = methodOf(node.path) || node.key;
      badgeKind = "method";
      name = restPathOf(node.path, host);
    } else {
      name = restPathOf(node.path, host);
    }
    nodes.push({
      nodeId: node.nodeId,
      parentId,
      path: node.path,
      level: node.level,
      protocol: node.protocol,
      depth,
      badge,
      badgeKind,
      name,
      carries: null,
      host,
      method: methodOf(node.path),
      memberKind,
      outOfScope:
        node.level === "host" ? outOfScopeOf(node.key, options.scope) : false,
      childIds: [],
      whole: {
        assets: node.assets,
        assetsBelow: node.assetsBelow,
        observations: node.observations,
        observationsBelow: node.observationsBelow,
      },
    });
  }
  const byId = new Map<string, GraphNode>();
  const finished = nodes.map((node) => {
    const childIds = children.get(node.nodeId) ?? [];
    // A transport carries the protocol of what is declared under it.
    const carries =
      node.level === "transport"
        ? (childIds
            .map((id) => raw.get(id)?.protocol ?? null)
            .find((protocol) => protocol !== null && protocol !== "rest") ??
          (node.protocol !== "rest" ? node.protocol : null))
        : null;
    const done: GraphNode = { ...node, childIds, carries };
    byId.set(node.nodeId, done);
    return done;
  });
  return {
    nodes: finished,
    byId,
    byPath: new Map(finished.map((node) => [node.path, node])),
    hostIds: finished
      .filter((node) => node.parentId === null)
      .map((node) => node.nodeId),
  };
};

/** The ids of a node's drawn ancestors, nearest last (host first). */
export const ancestorsOf = (graph: Graph, nodeId: string): GraphNode[] => {
  const chain: GraphNode[] = [];
  let at = graph.byId.get(nodeId)?.parentId ?? null;
  while (at !== null) {
    const node = graph.byId.get(at);
    if (node === undefined) break;
    chain.unshift(node);
    at = node.parentId;
  }
  return chain;
};

/** The nodes that start open: every host up to {@link COLLAPSE_HOSTS_PAST} hosts, else none. */
export const initialExpanded = (graph: Graph): Set<string> =>
  graph.hostIds.length > COLLAPSE_HOSTS_PAST
    ? new Set()
    : new Set(
        graph.hostIds.filter(
          (id) => (graph.byId.get(id)?.childIds.length ?? 0) > 0,
        ),
      );

/* ── Counts ─────────────────────────────────────────────────────────────── */

/**
 * One count cell: the node's own number and, on a collapsed row, one roll-up the tree
 * carries — never both roll-ups, and never one the page works out.
 */
export interface CountCell {
  readonly own: number;
  /**
   * One goal, on a collapsed row with something strictly below: the store's
   * `observationsUnder`, as read ("N below").
   */
  readonly below?: number | undefined;
  /**
   * The whole target, on a collapsed row with anything on or below it: the tree's
   * on-or-below total (`assetsBelow`, `observationsBelow`), as read ("N in all").
   */
  readonly inAll?: number | undefined;
}

export type Column = "q" | "obs" | "int" | "assets";

/** The columns a view shows: one goal's three, or the whole target's two. */
export const columnsOf = (goal: string): readonly Column[] =>
  goal === WHOLE_TARGET ? ["assets", "obs"] : ["q", "obs", "int"];

/**
 * The number a cell shows. Every count is the node's own; only a collapsed row adds a
 * roll-up, and only for observations (and the whole target's assets). Questions and
 * intents are never rolled up.
 *
 * **Each roll-up is a field the server's tree carries, shown as it is.**
 * - One goal: "below" is `observationsUnder`, each observation strictly below the node
 *   counted once.
 * - The whole target: that tree carries only on-or-below totals, so the cell shows the
 *   total itself, labelled "in all": `observationsBelow`, `assetsBelow`. It is not turned
 *   into a "below" by subtracting the node's own: an observation recorded on the node
 *   *and* on one of its members counts once in the total, so `total − own` would drop it.
 */
export const countCell = (
  node: GraphNode,
  column: Column,
  goal: GoalCounts | undefined,
  collapsed: boolean,
): CountCell => {
  if (goal === undefined) {
    const inAll = (own: number, total: number): CountCell =>
      collapsed && total > 0 ? { own, inAll: total } : { own };
    if (column === "assets")
      return inAll(node.whole.assets, node.whole.assetsBelow);
    if (column === "obs")
      return inAll(node.whole.observations, node.whole.observationsBelow);
    return { own: 0 };
  }
  const line = goal.get(node.path);
  if (line === undefined) return { own: 0 };
  switch (column) {
    case "q":
      return { own: line.openQuestions };
    case "int":
      return { own: line.intents };
    case "obs":
      return collapsed && line.observationsUnder > 0
        ? { own: line.observations, below: line.observationsUnder }
        : { own: line.observations };
    case "assets":
      return { own: 0 };
  }
};

/* ── The filter ─────────────────────────────────────────────────────────── */

/** The query's keys. */
export const QUERY_KEYS = [
  "kind",
  "protocol",
  "method",
  "host",
  "path",
  "has",
] as const;
export type QueryKey = (typeof QUERY_KEYS)[number];

/** What `has:` takes. `nothing` is the Untouched chip. */
export const HAS_VALUES = [
  "question",
  "intent",
  "observation",
  "nothing",
] as const;
export type HasValue = (typeof HAS_VALUES)[number];

/** One part of the query: a `key:value`, or a word of free text. */
export type QueryToken =
  | { readonly key: QueryKey; readonly value: string; readonly text: string }
  | { readonly key: "text"; readonly value: string; readonly text: string };

/** The query, word by word. A `key:` followed by a space takes the next word. */
export const parseQuery = (query: string): QueryToken[] => {
  const words = query
    .trim()
    .split(/\s+/u)
    .filter((word) => word !== "");
  const tokens: QueryToken[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? "";
    const colon = word.indexOf(":");
    const key = colon === -1 ? "" : word.slice(0, colon).toLowerCase();
    const known = QUERY_KEYS.find((each) => each === key);
    if (known === undefined) {
      tokens.push({ key: "text", value: word, text: word });
      continue;
    }
    let value = word.slice(colon + 1);
    let text = word;
    if (value === "" && index + 1 < words.length) {
      index += 1;
      value = words[index] ?? "";
      text = `${word} ${value}`;
    }
    tokens.push({ key: known, value, text });
  }
  return tokens;
};

/** The chips: each writes one `has:` token. */
export const CHIPS: readonly {
  readonly has: HasValue;
  readonly label: string;
  readonly goalOnly: boolean;
}[] = [
  { has: "question", label: "Open question", goalOnly: true },
  { has: "intent", label: "Unfinished intent", goalOnly: true },
  { has: "observation", label: "Has observations", goalOnly: false },
  { has: "nothing", label: "Untouched", goalOnly: false },
];

/** Whether the query holds `has:<value>`. */
export const hasToken = (query: string, has: HasValue): boolean =>
  parseQuery(query).some(
    (token) => token.key === "has" && token.value.toLowerCase() === has,
  );

/** The query with `has:<value>` added, or taken out when it is there. */
export const toggleHas = (query: string, has: HasValue): string => {
  const tokens = parseQuery(query);
  const kept = tokens.filter(
    (token) => !(token.key === "has" && token.value.toLowerCase() === has),
  );
  const next =
    kept.length === tokens.length
      ? [...tokens.map((token) => token.text), `has:${has}`]
      : kept.map((token) => token.text);
  return next.join(" ");
};

const loose = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[\s_-]+/gu, " ")
    .trim();

/** Whether one token holds for one node; reads the node itself and nothing below it… */
const tokenHolds = (
  node: GraphNode,
  token: QueryToken,
  goal: GoalCounts | undefined,
): boolean => {
  const value = token.value.toLowerCase();
  switch (token.key) {
    case "text":
      return node.name.toLowerCase().includes(value);
    case "kind": {
      const wanted = loose(token.value);
      return (
        loose(node.level) === wanted ||
        (node.memberKind !== "" && loose(node.memberKind) === wanted) ||
        (node.badge !== "" && loose(node.badge) === wanted)
      );
    }
    case "protocol":
      return node.protocol === value || node.carries === value;
    case "method":
      return node.method.toLowerCase() === value;
    case "host":
      return node.host.toLowerCase().includes(value.replace(/\/+$/u, ""));
    case "path":
      return node.path.toLowerCase().includes(value);
    case "has": {
      // …except Untouched, which is "nothing on it or below it".
      if (goal === undefined) {
        if (value === "observation") return node.whole.observations > 0;
        if (value === "nothing")
          return (
            node.whole.assetsBelow === 0 && node.whole.observationsBelow === 0
          );
        // The whole target counts no questions or intents.
        return false;
      }
      const line = goal.get(node.path);
      if (value === "question") return (line?.openQuestions ?? 0) > 0;
      if (value === "intent") return (line?.intents ?? 0) > 0;
      if (value === "observation") return (line?.observations ?? 0) > 0;
      if (value === "nothing")
        return (
          (line?.observationsBelow ?? 0) === 0 &&
          (line?.intentsBelow ?? 0) === 0 &&
          (line?.questions ?? 0) === 0
        );
      return false;
    }
  }
};

/** The nodes the query matches (every token holds), by id; undefined for an empty query. */
export const matchesOf = (
  graph: Graph,
  query: string,
  goal: GoalCounts | undefined,
): ReadonlySet<string> | undefined => {
  const tokens = parseQuery(query);
  if (tokens.length === 0) return undefined;
  return new Set(
    graph.nodes
      .filter((node) => tokens.every((token) => tokenHolds(node, token, goal)))
      .map((node) => node.nodeId),
  );
};

/** Whether a whole-target query asks for what only a goal counts. */
export const asksPerGoal = (query: string): boolean =>
  parseQuery(query).some(
    (token) =>
      token.key === "has" &&
      (token.value.toLowerCase() === "question" ||
        token.value.toLowerCase() === "intent"),
  );

/* ── Rows ───────────────────────────────────────────────────────────────── */

/** One drawn row. */
export interface Row {
  readonly node: GraphNode;
  /** Open (its children drawn), closed, or a leaf. */
  readonly open: boolean | undefined;
  /** With a filter on: a match, or an ancestor shown for where a match lives. */
  readonly role: "match" | "context" | "plain";
}

/**
 * The rows on screen, in tree order. Without a filter: what the open nodes show. With one:
 * the matches and their ancestors, every branch on the way open.
 */
export const rowsOf = (
  graph: Graph,
  expanded: ReadonlySet<string>,
  matches: ReadonlySet<string> | undefined,
): Row[] => {
  const rows: Row[] = [];
  if (matches !== undefined) {
    const shown = new Set<string>();
    for (const id of matches) {
      let at: string | null = id;
      while (at !== null && !shown.has(at)) {
        shown.add(at);
        at = graph.byId.get(at)?.parentId ?? null;
      }
    }
    for (const node of graph.nodes)
      if (shown.has(node.nodeId))
        rows.push({
          node,
          open:
            node.childIds.length === 0
              ? undefined
              : node.childIds.some((id) => shown.has(id)),
          role: matches.has(node.nodeId) ? "match" : "context",
        });
    return rows;
  }
  const visit = (id: string): void => {
    const node = graph.byId.get(id);
    if (node === undefined) return;
    const open = node.childIds.length === 0 ? undefined : expanded.has(id);
    rows.push({ node, open, role: "plain" });
    if (open === true) for (const child of node.childIds) visit(child);
  };
  for (const id of graph.hostIds) visit(id);
  return rows;
};

/* ── The goal picker ────────────────────────────────────────────────────── */

/** The goal the page opens on: the most recent running goal, else the most recent goal. */
export const defaultGoalOf = (goals: readonly GoalView[]): string => {
  const newest = [...goals].sort((a, b) => b.createdAt - a.createdAt);
  return (
    newest.find((goal) => goal.status === "running")?.goalId ??
    newest[0]?.goalId ??
    WHOLE_TARGET
  );
};

/** A node's own constraints: approved, and those waiting for the operator. */
export const constraintsOn = (
  view: ConstraintsView | undefined,
  path: string,
): ConstraintView[] =>
  view === undefined
    ? []
    : [
        ...view.approved
          .filter((group) => group.nodePath === path)
          .flatMap((group) => group.constraints),
        ...view.waiting.filter((each) => each.nodePath === path),
      ];

/** Every node path a constraint sits on. */
export const constrainedPaths = (
  view: ConstraintsView | undefined,
): ReadonlySet<string> =>
  new Set(
    view === undefined
      ? []
      : [
          ...view.approved.flatMap((group) =>
            group.nodePath === null ? [] : [group.nodePath],
          ),
          ...view.waiting.flatMap((each) =>
            each.nodePath === null ? [] : [each.nodePath],
          ),
        ],
  );

/** "3 hosts · 31 nodes". */
export const sizeText = (graph: Graph): string =>
  `${String(graph.hostIds.length)} ${graph.hostIds.length === 1 ? "host" : "hosts"} · ${graph.nodes.length.toLocaleString("en-US")} ${graph.nodes.length === 1 ? "node" : "nodes"}`;
