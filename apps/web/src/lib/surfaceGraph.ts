/**
 * The Surface graph page's model (SGP): the target's surface tree as rows, the counts each
 * row shows for the chosen goal (or the whole target), and the filter.
 *
 * **Nothing here counts anything bit does not.** A row's numbers are read straight off the
 * server's (`SurfaceNodeCounts`, round graphids): positives at their main place, open
 * questions, unfinished intents, each on the node and on it or below it. One goal and the
 * whole target are counted by the same rules; the whole target has its assets as well. An
 * open row shows the node's own number; a closed one adds how many more are inside it, so
 * nothing is hidden by closing a row; see {@link countCell}.
 *
 * **Parameters are tucked away (round graphids).** A member (a cookie, a query or body
 * field) with no positive, open question or unfinished intent is behind its parent's
 * "+N more" row ({@link MoreRow}), which opens them. A filter that matches one shows it, and
 * so does a link to it.
 *
 * **REST namespaces are folded.** The tree has one node per path segment (`/api`,
 * `/api/orders`, `/api/orders/{id}`), and the design draws an operation under its host
 * with its whole path (`GET /api/orders/{id}`). A REST namespace that holds nothing of its
 * own in the chosen view is not drawn: its children hang under the nearest drawn ancestor.
 * One that holds something (an asset, an observation, a question, an intent or a
 * constraint on itself) keeps its row, with its path as its name.
 *
 * **Scope and provenance ride on the same rows (round estate).** The Assets page's Estate
 * tab was this tree again, with three things of its own: each asset's scope label, the
 * Exclude and Include that set one, and where the asset came from. They are here now: a
 * node carries the assets that hang on it ({@link GraphNode.assets}) and a scope chip
 * ({@link GraphNode.scope}), the query takes `scope:in`, `scope:excluded` and
 * `scope:uncovered`, and {@link scopeTally} counts the assets under each. The counts are of
 * **assets**, as the Estate tab's were, so they add up to the rail's figure.
 *
 * Pure: no DOM, no Svelte, so the DOM-free suite tests it.
 */
import {
  MEMBER_KINDS,
  describeScopeState,
  normaliseHost,
  scopeStateOf,
  type AssetView,
  type ConstraintView,
  type ConstraintsView,
  type GoalView,
  type OperationProtocol,
  type ScopeLabelDraft,
  type ScopeState,
  type ScopeView,
  type SurfaceLevel,
  type SurfaceNodeCounts,
  type SurfaceNodeView,
  type SurfaceStructureNode,
} from "@bit/contracts";

import {
  NOTHING_REACHED,
  reachedRows,
  type HeadingRow,
  type ReachedGraph,
  type ReachedRow,
} from "./surfaceReached";

/** The goal the page reads its numbers for: one goal, or the whole target. */
export const WHOLE_TARGET = "whole";

/** Past this many hosts, every host starts collapsed (G6). */
export const COLLAPSE_HOSTS_PAST = 20;

/* ── Scope ──────────────────────────────────────────────────────────────── */

/**
 * The three things a scope state reads as: in scope, excluded on purpose (an entry or a
 * hand label says so), and covered by nothing. The last is `out` by default, and it is not
 * "excluded": nobody decided it, which is why it is the one that waits for the operator.
 */
export type ScopeChip = "in" | "out" | "uncovered";

export const chipOf = (state: ScopeState): ScopeChip =>
  state.state === "in"
    ? "in"
    : state.by._tag === "default"
      ? "uncovered"
      : "out";

export const SCOPE_CHIP_LABELS: Readonly<Record<ScopeChip | "mixed", string>> =
  {
    in: "in scope",
    out: "excluded",
    uncovered: "not covered",
    mixed: "mixed scope",
  };

/** What `scope:` takes, and the chip each means. */
export const SCOPE_VALUES = ["in", "excluded", "uncovered"] as const;
export type ScopeValue = (typeof SCOPE_VALUES)[number];
const CHIP_OF_VALUE: Readonly<Record<ScopeValue, ScopeChip>> = {
  in: "in",
  excluded: "out",
  uncovered: "uncovered",
};

/** The scope filters, in the order the page draws them. */
export const SCOPE_CHIPS: readonly {
  readonly value: ScopeValue;
  readonly chip: ScopeChip;
  readonly label: string;
}[] = [
  { value: "in", chip: "in", label: "In scope" },
  { value: "excluded", chip: "out", label: "Excluded" },
  { value: "uncovered", chip: "uncovered", label: "Not covered" },
];

/** How many assets fall under each scope filter, and in all. */
export interface ScopeTally {
  readonly all: number;
  readonly in: number;
  readonly out: number;
  readonly uncovered: number;
}

/**
 * The assets under each scope filter. Counted off the assets the page holds, each by its
 * own state — the server's, from the one read that implements the scope ladder.
 */
export const scopeTally = (assets: readonly AssetView[]): ScopeTally => {
  const tally = { all: assets.length, in: 0, out: 0, uncovered: 0 };
  for (const asset of assets) tally[chipOf(asset.scope)] += 1;
  return tally;
};

/**
 * A host's own scope state, by the entries and its host label: the contract's one ladder,
 * minus the asset layer a bare host does not have. Undefined until the scope is read.
 */
export const hostScopeOf = (
  host: string,
  scope: ScopeView | undefined,
): ScopeState | undefined => {
  if (scope === undefined) return undefined;
  const subject = normaliseHost(host);
  const label = scope.hostLabels.find(
    (each) => normaliseHost(each.host) === subject,
  );
  return scopeStateOf({
    entries: scope.entries.map((entry) => ({ ...entry, targetId: "" })),
    hostLabel: label === undefined ? undefined : { ...label, targetId: "" },
    subject: { host: subject },
  });
};

/* ── Provenance ─────────────────────────────────────────────────────────── */

/**
 * Whether an asset was only ever read off a program page: the scope importer recorded it
 * and no worker has seen it yet. Zero discoveries alone is not that — an asset nothing
 * accounts for has none either.
 */
export const notYetSeen = (asset: AssetView): boolean =>
  asset.discoveries === 0 && asset.imports > 0;

/** The host of a program page's URL; the text itself when it is not a URL. */
const hostOfUrl = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/**
 * How an asset came to be known. A worker's discovery wins the sentence: by then the more
 * informative fact is that somebody has been there. An import is said before a hand label,
 * which is a decision about scope and says nothing of where the asset came from.
 */
export const foundBy = (asset: AssetView): string => {
  if (asset.firstAttemptId !== null)
    return `via ${asset.firstAttemptId.slice(0, 11)}`;
  if (asset.imports > 0)
    return asset.firstSourceUrl === null
      ? "imported from the program page"
      : `imported from ${hostOfUrl(asset.firstSourceUrl)}`;
  if (asset.scope.by._tag === "assetLabel") return "by hand";
  return "no recorded provenance";
};

/** "3 sightings"; an imported asset no worker has met is "not yet seen", never "0". */
export const sightingsText = (asset: AssetView): string =>
  asset.discoveries === 0
    ? notYetSeen(asset)
      ? "not yet seen"
      : "no sightings"
    : `${String(asset.discoveries)} ${asset.discoveries === 1 ? "sighting" : "sightings"}`;

/** "tested by 2 · used by 1": how many observations link the asset; "" for none. */
export const observedText = (asset: AssetView): string =>
  [
    asset.testedCount === 0 ? "" : `tested by ${String(asset.testedCount)}`,
    asset.usedCount === 0 ? "" : `used by ${String(asset.usedCount)}`,
  ]
    .filter((part) => part !== "")
    .join(" · ");

/**
 * How many linked observations a card does not list: the server sends the newest five of
 * each relation, and the counts say how many there are. "" when all are listed.
 */
export const unlistedText = (asset: AssetView): string => {
  const more = asset.testedCount + asset.usedCount - asset.observations.length;
  return more > 0
    ? `${String(more)} more not listed: these are the newest of each relation.`
    : "";
};

/** An asset as a card names it: an endpoint's method and path, a host's `host:port`. */
export const assetLabel = (asset: AssetView): string =>
  asset.kind === "endpoint"
    ? `${asset.method ?? ""} ${asset.path ?? "/"}`.trim()
    : asset.identity;

/** One template and the raw path segments in it, with how many assets each has. */
export interface NodeTemplate {
  readonly path: string;
  /** The template with the path to it, from the host: `/api/orders/{id}`. */
  readonly name: string;
  readonly members: SurfaceNodeView["members"];
}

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
  /** Excluded on purpose: its own {@link scope} is `out`. Drawn struck through. */
  readonly outOfScope: boolean;
  /** The assets that hang on this node, in the order read (round estate). */
  readonly assets: readonly AssetView[];
  /** Its host's own scope state; undefined until the scope is read. */
  readonly hostScope: ScopeState | undefined;
  /**
   * What the node's scope chip says. A host: its own state. A node with assets: theirs,
   * or `mixed` when they differ (a template holding one excluded endpoint). Any other
   * node: what its drawn parent says. Undefined until the scope is read.
   */
  readonly scope: ScopeChip | "mixed" | undefined;
  /**
   * Whether the row draws the chip: every host, and any node that differs from its host —
   * so an in-scope host's forty rows do not each say "in scope".
   */
  readonly scopeShown: boolean;
  /**
   * What a host's own asset says, when that is not what the host says: a label on the one
   * asset (`shop.test:8080`) beats the host's for it alone, so the row says both. Undefined
   * when they agree, and on every other node.
   */
  readonly ownScope: ScopeChip | "mixed" | undefined;
  /**
   * It holds assets, and no worker has seen any of them: imported, not yet seen. A host is
   * marked only while nothing under it was seen either.
   */
  readonly notSeen: boolean;
  /** A member with nothing counted on it: behind its parent's "+N more". */
  readonly tucked: boolean;
  /**
   * The templates this row stands for: its own, and those of the folded namespaces between
   * it and its drawn parent. `GET /api/orders/{id}` is where `/api/orders/{id}`'s raw
   * segments are listed when that namespace has no row.
   */
  readonly templates: readonly NodeTemplate[];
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

/** What the page counts on each node, by path (round graphids). */
export type NodeCounts = ReadonlyMap<string, SurfaceNodeCounts>;

export const nodeCountsOf = (
  counts: readonly SurfaceNodeCounts[],
): NodeCounts => new Map(counts.map((line) => [line.path, line]));

/** Nothing is counted on a node or below it. */
const nothingCounted = (line: SurfaceNodeCounts | undefined): boolean =>
  line === undefined ||
  (line.positivesBelow === 0 &&
    line.openQuestionsBelow === 0 &&
    line.intentsBelow === 0);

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

/** A node holds something of its own in the view, or a constraint sits on it. */
const holdsSomething = (
  node: SurfaceNodeView,
  goal: GoalCounts | undefined,
  counts: NodeCounts | undefined,
  constrained: ReadonlySet<string>,
): boolean => {
  if (node.assets > 0 || constrained.has(node.path)) return true;
  // A row stands for every number shown: one folded away would hold a count nobody finds.
  const counted = counts?.get(node.path);
  if (
    counted !== undefined &&
    (counted.positives > 0 || counted.openQuestions > 0 || counted.intents > 0)
  )
    return true;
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
    /** What the page counts, for the chosen view: decides which members are tucked away. */
    readonly counts?: NodeCounts | undefined;
    readonly scope?: ScopeView | undefined;
    readonly constraintPaths?: ReadonlySet<string> | undefined;
    /** The target's assets, each naming its node (round estate). */
    readonly assets?: readonly AssetView[] | undefined;
  } = {},
): Graph => {
  const constrained = options.constraintPaths ?? new Set<string>();
  const assetsOn = new Map<string, AssetView[]>();
  for (const asset of options.assets ?? []) {
    if (asset.nodeId === null) continue;
    const list = assetsOn.get(asset.nodeId) ?? [];
    list.push(asset);
    assetsOn.set(asset.nodeId, list);
  }
  const hostScopes = new Map<string, ScopeState | undefined>();
  const scopeOfNode = new Map<string, ScopeChip | "mixed" | undefined>();
  const raw = new Map(tree.map((node) => [node.nodeId, node]));
  const drawnParent = new Map<string, string | null>();
  const hostOf = new Map<string, string>();
  const folded = new Set<string>();
  const templatesOf = new Map<string, NodeTemplate[]>();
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
      !holdsSomething(node, options.goal, options.counts, constrained)
    )
      folded.add(node.nodeId);
    let up = node.parentId;
    while (up !== null && folded.has(up)) up = raw.get(up)?.parentId ?? null;
    drawnParent.set(node.nodeId, up);
    // Parents come first, so a folded parent's templates are known here.
    templatesOf.set(node.nodeId, [
      ...(node.parentId !== null && folded.has(node.parentId)
        ? (templatesOf.get(node.parentId) ?? [])
        : []),
      ...(node.template
        ? [
            {
              path: node.path,
              name: restPathOf(node.path, hostOf.get(node.nodeId) ?? ""),
              members: node.members,
            },
          ]
        : []),
    ]);
  }
  // The hosts something was seen on, or under: a worker has been there.
  const seenHosts = new Set(
    (options.assets ?? []).flatMap((asset) => {
      const host = asset.nodeId === null ? undefined : hostOf.get(asset.nodeId);
      return host === undefined || notYetSeen(asset) ? [] : [host];
    }),
  );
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
    if (!hostScopes.has(host))
      hostScopes.set(host, hostScopeOf(host, options.scope));
    const hostScope = hostScopes.get(host);
    const held = assetsOn.get(node.nodeId) ?? [];
    const hostChip = hostScope === undefined ? undefined : chipOf(hostScope);
    const heldChips = new Set(held.map((asset) => chipOf(asset.scope)));
    const heldScope = heldChips.size > 1 ? "mixed" : [...heldChips][0];
    let scope: ScopeChip | "mixed" | undefined;
    if (hostScope === undefined) scope = undefined;
    else if (node.level === "host") scope = hostChip;
    else
      scope =
        heldScope ?? (parentId === null ? hostChip : scopeOfNode.get(parentId));
    scopeOfNode.set(node.nodeId, scope);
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
      outOfScope: scope === "out",
      assets: held,
      hostScope,
      scope,
      scopeShown:
        scope !== undefined && (node.level === "host" || scope !== hostChip),
      ownScope:
        node.level === "host" && scope !== undefined && heldScope !== scope
          ? heldScope
          : undefined,
      notSeen:
        held.length > 0 &&
        held.every(notYetSeen) &&
        (node.level !== "host" || !seenHosts.has(host)),
      tucked:
        node.level === "member" &&
        nothingCounted(options.counts?.get(node.path)),
      templates: templatesOf.get(node.nodeId) ?? [],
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
export const initialExpanded = (
  graph: Graph,
  reached: ReachedGraph = NOTHING_REACHED,
): Set<string> =>
  graph.hostIds.length > COLLAPSE_HOSTS_PAST
    ? new Set()
    : new Set(
        graph.hostIds.filter(
          (id) =>
            (graph.byId.get(id)?.childIds.length ?? 0) > 0 ||
            reached.under.has(id),
        ),
      );

/* ── Counts ─────────────────────────────────────────────────────────────── */

/** One count cell: the node's own number and, on a closed row, how many more are inside. */
export interface CountCell {
  readonly own: number;
  /**
   * What closing the row hides: the on-or-below total less the node's own, so the two add up
   * to everything on the row and in it. 0 on an open row, whose children show theirs.
   */
  readonly inside: number;
}

export type Column = "assets" | "q" | "pos" | "int";

/** The columns a view shows: the same three, and the whole target's assets before them. */
export const columnsOf = (goal: string): readonly Column[] =>
  goal === WHOLE_TARGET ? ["assets", "q", "pos", "int"] : ["q", "pos", "int"];

/**
 * The number a cell shows. Both parts come from the server's counts: each record is in the
 * total once, also an intent that names a node and one below it.
 */
export const countCell = (
  node: GraphNode,
  column: Column,
  counts: NodeCounts | undefined,
  collapsed: boolean,
): CountCell => {
  const cell = (own: number, total: number): CountCell => ({
    own,
    inside: collapsed ? total - own : 0,
  });
  if (column === "assets")
    return cell(node.whole.assets, node.whole.assetsBelow);
  const line = counts?.get(node.path);
  if (line === undefined) return cell(0, 0);
  switch (column) {
    case "q":
      return cell(line.openQuestions, line.openQuestionsBelow);
    case "pos":
      return cell(line.positives, line.positivesBelow);
    case "int":
      return cell(line.intents, line.intentsBelow);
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
  "scope",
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
}[] = [
  { has: "question", label: "Open question" },
  { has: "intent", label: "Unfinished intent" },
  { has: "observation", label: "Has observations" },
  { has: "nothing", label: "Untouched" },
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

/** The scope filter the query holds, if it holds one the page knows. */
export const scopeToken = (query: string): ScopeValue | undefined => {
  const value = parseQuery(query)
    .find((token) => token.key === "scope")
    ?.value.toLowerCase();
  return SCOPE_VALUES.find((known) => known === value);
};

/**
 * The query with `scope:<value>` in it, or without one when it already held that value.
 * One scope filter at a time: an asset is under exactly one, so two would match nothing.
 */
export const toggleScope = (query: string, value: ScopeValue): string => {
  const tokens = parseQuery(query);
  const kept = tokens
    .filter((token) => token.key !== "scope")
    .map((token) => token.text);
  return (
    scopeToken(query) === value ? kept : [...kept, `scope:${value}`]
  ).join(" ");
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
  counts: NodeCounts | undefined,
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
    case "scope": {
      // By the assets on the node, each under its own state: what the chips count.
      const chip = CHIP_OF_VALUE[value as ScopeValue] as ScopeChip | undefined;
      return (
        chip !== undefined &&
        node.assets.some((asset) => chipOf(asset.scope) === chip)
      );
    }
    case "has": {
      const counted = counts?.get(node.path);
      if (value === "question") return (counted?.openQuestions ?? 0) > 0;
      if (value === "intent") return (counted?.intents ?? 0) > 0;
      const line = goal?.get(node.path);
      if (value === "observation")
        return goal === undefined
          ? node.whole.observations > 0
          : (line?.observations ?? 0) > 0;
      // …except Untouched, which is "nothing on it or below it".
      if (value === "nothing")
        return goal === undefined
          ? node.whole.assetsBelow === 0 &&
              node.whole.observationsBelow === 0 &&
              nothingCounted(counted)
          : (line?.observationsBelow ?? 0) === 0 &&
              (line?.intentsBelow ?? 0) === 0 &&
              (line?.questions ?? 0) === 0;
      return false;
    }
  }
};

/** The nodes the query matches (every token holds), by id; undefined for an empty query. */
export const matchesOf = (
  graph: Graph,
  query: string,
  goal: GoalCounts | undefined,
  counts: NodeCounts | undefined,
): ReadonlySet<string> | undefined => {
  const tokens = parseQuery(query);
  if (tokens.length === 0) return undefined;
  return new Set(
    graph.nodes
      .filter((node) =>
        tokens.every((token) => tokenHolds(node, token, goal, counts)),
      )
      .map((node) => node.nodeId),
  );
};

/* ── Rows ───────────────────────────────────────────────────────────────── */

interface RowPlace {
  /** What names the row: its node's id, or {@link moreIdOf} its parent's. */
  readonly id: string;
  readonly parentId: string | null;
  readonly depth: number;
}

/** One node's row. */
export interface NodeRow extends RowPlace {
  readonly kind: "node";
  readonly node: GraphNode;
  /** Open (its children drawn), closed, or a leaf. */
  readonly open: boolean | undefined;
  /** With a filter on: a match, or an ancestor shown for where a match lives. */
  readonly role: "match" | "context" | "plain";
}

/** The "+N more" row: a node's members that hold nothing, drawn under it once open. */
export interface MoreRow extends RowPlace {
  readonly kind: "more";
  readonly count: number;
  readonly open: boolean;
}

export type Row = NodeRow | MoreRow | HeadingRow | ReachedRow;

/** The id of a node's "+N more" row, in the rows and among the open ids. */
export const moreIdOf = (parentId: string): string => `${parentId}+more`;

/**
 * The rows on screen, in tree order. Without a filter: what the open nodes show, the members
 * that hold nothing behind one "+N more" row after the other members. With one: the matches
 * and their ancestors, every branch on the way open and nothing tucked away.
 *
 * What was reached through a host comes after everything under it (`surfaceReached.ts`), and
 * a host with a match among it is shown as a match's ancestor is.
 */
export const rowsOf = (
  graph: Graph,
  expanded: ReadonlySet<string>,
  matches: ReadonlySet<string> | undefined,
  reached: ReachedGraph = NOTHING_REACHED,
  matchedReached?: ReadonlySet<string>,
): Row[] => {
  const rows: Row[] = [];
  /** A filter can match only what was reached, or only nodes: neither is no filter. */
  const under = (hostId: string) =>
    reachedRows(
      reached,
      hostId,
      expanded,
      matches === undefined ? undefined : (matchedReached ?? new Set()),
    );
  const nodeRow = (
    node: GraphNode,
    open: boolean | undefined,
    role: NodeRow["role"],
  ): NodeRow => ({
    kind: "node",
    id: node.nodeId,
    parentId: node.parentId,
    depth: node.depth,
    node,
    open,
    role,
  });
  if (matches !== undefined) {
    const shown = new Set<string>();
    for (const id of matches) {
      let at: string | null = id;
      while (at !== null && !shown.has(at)) {
        shown.add(at);
        at = graph.byId.get(at)?.parentId ?? null;
      }
    }
    for (const id of matchedReached ?? []) {
      const host = reached.byId.get(id)?.hostId;
      if (host !== undefined) shown.add(host);
    }
    let behind: Row[] = [];
    for (const node of graph.nodes) {
      if (node.parentId === null) {
        // The host before this one is complete: what was reached through it follows.
        rows.push(...behind);
        behind = shown.has(node.nodeId) ? under(node.nodeId) : [];
      }
      if (shown.has(node.nodeId))
        rows.push(
          nodeRow(
            node,
            node.childIds.length === 0 && !reached.under.has(node.nodeId)
              ? undefined
              : node.childIds.some((id) => shown.has(id)) ||
                  (node.parentId === null && behind.length > 0),
            matches.has(node.nodeId) ? "match" : "context",
          ),
        );
    }
    rows.push(...behind);
    return rows;
  }
  const visit = (id: string): void => {
    const node = graph.byId.get(id);
    if (node === undefined) return;
    const open =
      node.childIds.length === 0 && !reached.under.has(id)
        ? undefined
        : expanded.has(id);
    rows.push(nodeRow(node, open, "plain"));
    if (open !== true) return;
    const isMember = (child: string): boolean =>
      graph.byId.get(child)?.level === "member";
    const tucked = node.childIds.filter(
      (child) => graph.byId.get(child)?.tucked === true,
    );
    const lastMember = node.childIds.findLastIndex(isMember);
    for (const [index, child] of node.childIds.entries()) {
      if (!tucked.includes(child)) visit(child);
      if (index !== lastMember || tucked.length === 0) continue;
      const moreId = moreIdOf(id);
      const moreOpen = expanded.has(moreId);
      rows.push({
        kind: "more",
        id: moreId,
        parentId: id,
        depth: node.depth + 1,
        count: tucked.length,
        open: moreOpen,
      });
      if (moreOpen) for (const each of tucked) visit(each);
    }
    if (node.parentId === null) rows.push(...under(id));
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

/** "3 hosts · 31 nodes · 12 assets": the assets as the tree counts them, on its hosts and below. */
export const sizeText = (graph: Graph): string => {
  const assets = graph.hostIds.reduce(
    (sum, id) => sum + (graph.byId.get(id)?.whole.assetsBelow ?? 0),
    0,
  );
  return `${String(graph.hostIds.length)} ${graph.hostIds.length === 1 ? "host" : "hosts"} · ${graph.nodes.length.toLocaleString("en-US")} ${graph.nodes.length === 1 ? "node" : "nodes"} · ${assetsText(assets)}`;
};

/** "1 asset", "20 assets". */
export const assetsText = (count: number): string =>
  `${count.toLocaleString("en-US")} ${count === 1 ? "asset" : "assets"}`;

/**
 * Why a node's scope chip says what it says, as the contract's one sentence
 * (`describeScopeState`): the node's own when it is a host or holds one asset, else the
 * nearest drawn ancestor's that has one — and that ancestor, so the sheet can name it.
 * A node whose several assets differ has no one sentence: each asset's card says its own.
 */
export const scopeReason = (
  node: GraphNode,
  ancestors: readonly GraphNode[],
): { readonly text: string; readonly from: GraphNode } | undefined => {
  const chain = [...ancestors, node];
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const each = chain[index];
    if (each === undefined) continue;
    if (each.level === "host")
      return each.hostScope === undefined
        ? undefined
        : { text: describeScopeState(each.hostScope), from: each };
    const first = each.assets[0];
    if (first === undefined) continue;
    return {
      text:
        each.scope === "mixed"
          ? "its assets differ: each says its own below"
          : describeScopeState(first.scope),
      from: each,
    };
  }
  return undefined;
};

/* ── Exclude and Include ────────────────────────────────────────────────── */

/** One scope label a control sets: what it says, and what it sends. */
export interface ScopeAction {
  readonly label: string;
  /** What the label reaches, for the control's title: the contract's own clause. */
  readonly subject: "host" | "asset";
  readonly draft: ScopeLabelDraft;
}

/**
 * The label a host's control sets: Exclude while the host is in scope, Include otherwise.
 * A host label covers every asset on that host, now and later.
 */
export const hostAction = (node: GraphNode): ScopeAction | undefined => {
  if (node.hostScope === undefined) return undefined;
  const excluding = node.hostScope.state === "in";
  return {
    label: excluding ? "Exclude" : "Include",
    subject: "host",
    draft: {
      subject: { _tag: "host", host: normaliseHost(node.host) },
      state: excluding ? "out" : "in",
    },
  };
};

/** The label one asset's control sets: that one asset, whatever its host says. */
export const assetAction = (asset: AssetView): ScopeAction => {
  const excluding = asset.scope.state === "in";
  return {
    label: excluding ? "Exclude" : "Include",
    subject: "asset",
    draft: {
      subject: { _tag: "asset", assetId: asset.assetId },
      state: excluding ? "out" : "in",
    },
  };
};

/**
 * The one control a row carries: a host's own, or — on a node holding exactly one asset —
 * that asset's. A node holding several (a template) has one per asset, in its sheet.
 */
export const rowAction = (node: GraphNode): ScopeAction | undefined => {
  if (node.level === "host") return hostAction(node);
  const only = node.assets.length === 1 ? node.assets[0] : undefined;
  return only === undefined ? undefined : assetAction(only);
};
