/**
 * What was reached through a host, as the Surface graph draws it (round contexts3, design
 * A24): the services and file servers behind the target's hosts, as rows under their host.
 *
 * They are not nodes: they count in no node, host or asset figure, carry no Include or
 * Exclude, and the four present chips hide them. A host's own come after its endpoints under
 * a heading, "Reached through this host"; one that a service in front leads to comes right
 * after that service, under a heading of its own, "Reached through this service".
 *
 * **Nothing here works a status out.** It is the server's, by `contextStateOf`; a null one
 * says that only another goal's observations speak of it.
 *
 * Pure: no DOM, no Svelte.
 */
import {
  SERVICE_OPTION_LABELS,
  serviceScopeOf,
  type HeldPermission,
  type ObservationConnectionView,
  type ScopeView,
  type SurfaceContextView,
  type SurfaceContextsView,
  type WayInObservationView,
  type WayInView,
} from "@bit/contracts";

import { parseQuery, type Graph, type QueryToken } from "./surfaceGraph";

/** One service or file server as the page draws it. */
export interface ReachedThing {
  readonly id: string;
  readonly view: SurfaceContextView;
  /** The host's node its chain starts at. */
  readonly hostId: string;
  /** That host as the tree prints it, `host:port`. */
  readonly host: string;
  /** The service in front of it, or null for one reached through the host itself. */
  readonly frontId: string | null;
  /** 1 behind the host, 2 behind a service, and so on. */
  readonly level: number;
  /** What the operator's scope says of its address. Undefined: nothing, or no address. */
  readonly scope: "in" | "out" | undefined;
}

/** Every one of them by id, and in order under what they were reached through. */
export interface ReachedGraph {
  readonly byId: ReadonlyMap<string, ReachedThing>;
  /** By a host's node id or a service's id: what was reached through it, oldest first. */
  readonly under: ReadonlyMap<string, readonly ReachedThing[]>;
}

export const NOTHING_REACHED: ReachedGraph = {
  byId: new Map(),
  under: new Map(),
};

/** `POST lab.example:443/api/previews` as a row says it under its host: `POST /api/previews`. */
export const wayInText = (path: string): string => {
  const at = path.indexOf(" ");
  const method = /^[A-Z]+ /u.test(path) ? path.slice(0, at + 1) : "";
  const located = path.slice(method.length);
  const slash = located.search(/[/ ]/u);
  // A host as such is its own name: nothing is left once it is taken off.
  return slash === -1 ? path : `${method}${located.slice(slash).trimStart()}`;
};

/** The view as a graph under the tree's hosts. One whose host has no row is left out. */
export const buildReached = (
  view: SurfaceContextsView | undefined,
  graph: Graph,
  scope: ScopeView | undefined,
): ReachedGraph => {
  if (view === undefined || view.contexts.length === 0) return NOTHING_REACHED;
  const views = new Map(view.contexts.map((each) => [each.contextId, each]));
  // Matched by the rule every reader of an option goes by. One the scope says nothing of,
  // as nearly all of them, carries no label.
  const decisions = {
    entries: (scope?.entries ?? []).map((each) => ({ ...each, targetId: "" })),
    hostLabels: (scope?.hostLabels ?? []).map((each) => ({
      ...each,
      targetId: "",
    })),
  };
  const byId = new Map<string, ReachedThing>();
  const place = (
    each: SurfaceContextView,
    hops: number,
  ): ReachedThing | undefined => {
    const known = byId.get(each.contextId);
    if (known !== undefined || hops > views.size) return known;
    let front: ReachedThing | undefined;
    let hostId: string;
    let host: string;
    if ("path" in each.behind) {
      const node = graph.byPath.get(each.behind.path);
      if (node === undefined) return undefined;
      hostId = node.nodeId;
      host = node.host;
    } else {
      const next = views.get(each.behind.contextId);
      front = next === undefined ? undefined : place(next, hops + 1);
      if (front === undefined) return undefined;
      hostId = front.hostId;
      host = front.host;
    }
    const thing: ReachedThing = {
      id: each.contextId,
      view: each,
      hostId,
      host,
      frontId: front?.id ?? null,
      level: (front?.level ?? 0) + 1,
      scope: serviceScopeOf(each.address, decisions),
    };
    byId.set(thing.id, thing);
    return thing;
  };
  const under = new Map<string, ReachedThing[]>();
  for (const each of view.contexts) {
    const thing = place(each, 0);
    if (thing === undefined) continue;
    const key = thing.frontId ?? thing.hostId;
    const list = under.get(key) ?? [];
    list.push(thing);
    under.set(key, list);
  }
  return { byId, under };
};

/* ── The filter ─────────────────────────────────────────────────────────── */

/** The chip's token. It is written in the query as the other chips' are. */
export const REACHED_TOKEN = "has:reached";

const isReachedToken = (token: QueryToken): boolean =>
  token.key === "has" && token.value.toLowerCase() === "reached";

/** Whether the query asks for what was reached through hosts. */
export const reachedOn = (query: string): boolean =>
  parseQuery(query).some(isReachedToken);

/** The query with the chip's token added, or taken out when it is there. */
export const toggleReached = (query: string): string => {
  const tokens = parseQuery(query);
  const kept = tokens.filter((token) => !isReachedToken(token));
  return [
    ...kept.map((token) => token.text),
    ...(kept.length === tokens.length ? [REACHED_TOKEN] : []),
  ].join(" ");
};

const nameOfFront = (reached: ReachedGraph, way: WayInView): string =>
  "path" in way.from
    ? way.from.path
    : (reached.byId.get(way.from.contextId)?.view.name ?? "");

/** Whether one part of the query holds for one of them. */
const tokenHolds = (
  reached: ReachedGraph,
  thing: ReachedThing,
  token: QueryToken,
): boolean => {
  const value = token.value.toLowerCase();
  const { view } = thing;
  switch (token.key) {
    case "text":
      return [
        view.name,
        view.address ?? "",
        ...view.waysIn.flatMap((way) => {
          const name = nameOfFront(reached, way);
          return "path" in way.from ? [name, wayInText(name)] : [name];
        }),
      ].some((each) => each.toLowerCase().includes(value));
    case "host":
      return thing.host.toLowerCase().includes(value.replace(/\/+$/u, ""));
    case "has":
      return isReachedToken(token);
    // The rest ask about nodes and their assets, and these are neither.
    default:
      return false;
  }
};

/** Those the query matches, by id; undefined for an empty query. */
export const reachedMatches = (
  reached: ReachedGraph,
  query: string,
): ReadonlySet<string> | undefined => {
  const tokens = parseQuery(query);
  if (tokens.length === 0) return undefined;
  return new Set(
    [...reached.byId.values()]
      .filter((thing) =>
        tokens.every((token) => tokenHolds(reached, thing, token)),
      )
      .map((thing) => thing.id),
  );
};

/* ── Rows ───────────────────────────────────────────────────────────────── */

interface ReachedPlace {
  readonly id: string;
  readonly parentId: string | null;
  /** How far in it stands, in the tree's own steps. */
  readonly depth: number;
}

/** "Reached through this host 3", or "… this service 1". */
export interface HeadingRow extends ReachedPlace {
  readonly kind: "heading";
  /** Behind a host, whose heading also names the columns, or behind a service. */
  readonly behind: "host" | "service";
  /** How many follow it, those behind them not counted. */
  readonly count: number;
  readonly open: boolean;
}

/** One service or file server. */
export interface ReachedRow extends ReachedPlace {
  readonly kind: "reached";
  readonly thing: ReachedThing;
  readonly role: "match" | "context" | "plain";
  /** Never opened itself: what is behind it stands under a heading of its own. */
  readonly open: undefined;
}

/** The id of the heading under a host or a service, in the rows and among the open ids. */
export const headingIdOf = (id: string): string => `${id}+reached`;

/**
 * Whether a heading is open. A host's is until it is closed, a service's is closed until it
 * is opened: the open ids hold the headings that are **not** as they start, so what is
 * recorded while the page is open is shown like the rest.
 */
export const headingOpen = (
  expanded: ReadonlySet<string>,
  id: string,
  behind: HeadingRow["behind"],
): boolean => expanded.has(headingIdOf(id)) !== (behind === "host");

/**
 * The rows under one host or one service: its heading and, when that is open, each with what
 * is behind it. Under a filter only what matches, with the services in front of it, and
 * every heading on the way open.
 */
export const reachedRows = (
  reached: ReachedGraph,
  ownerId: string,
  expanded: ReadonlySet<string>,
  matches: ReadonlySet<string> | undefined,
): (HeadingRow | ReachedRow)[] => {
  /** Each match and the services in front of it. */
  const kept = new Set<string>();
  for (const id of matches ?? [])
    for (
      let at = reached.byId.get(id);
      at !== undefined && !kept.has(at.id);
      at = at.frontId === null ? undefined : reached.byId.get(at.frontId)
    )
      kept.add(at.id);
  const visit = (
    owner: string,
    behind: HeadingRow["behind"],
    parentId: string,
    depth: number,
  ): (HeadingRow | ReachedRow)[] => {
    const things = (reached.under.get(owner) ?? []).filter(
      (each) => matches === undefined || kept.has(each.id),
    );
    if (things.length === 0) return [];
    const headingId = headingIdOf(owner);
    const open = matches !== undefined || headingOpen(expanded, owner, behind);
    return [
      {
        kind: "heading",
        id: headingId,
        parentId,
        depth,
        behind,
        count: things.length,
        open,
      },
      ...(open
        ? things.flatMap((thing): (HeadingRow | ReachedRow)[] => [
            {
              kind: "reached",
              id: thing.id,
              parentId: headingId,
              depth: depth + 1,
              thing,
              role:
                matches === undefined
                  ? "plain"
                  : matches.has(thing.id)
                    ? "match"
                    : "context",
              open: undefined,
            },
            ...visit(thing.id, "service", thing.id, depth + 2),
          ])
        : []),
    ];
  };
  return visit(ownerId, "host", ownerId, 1);
};

/* ── Words ──────────────────────────────────────────────────────────────── */

export const KIND_WORDS: Readonly<Record<SurfaceContextView["kind"], string>> =
  { internal_service: "Internal service", file_server: "File server" };

export const STATUS_WORDS: Readonly<
  Record<NonNullable<SurfaceContextView["status"]>, string>
> = {
  observed: "Observed",
  disputed: "Disputed",
  suspected: "Suspected",
  "not reached": "Not reached",
  unproven: "Unproven",
};

export const IMPACT_WORDS: Readonly<
  Record<NonNullable<SurfaceContextView["impact"]>, string>
> = {
  demonstrated: "Impact demonstrated",
  disputed: "Impact disputed",
  unknown: "Impact unknown",
};

/** Said in place of a status and an impact, for one this goal has no observation of. */
export const OTHER_GOAL = "recorded by another goal";

/** What an observation showed of a way in, in the panel. */
export const SHOWS_WORDS: Readonly<
  Record<WayInObservationView["shows"], string>
> = {
  suggests: "Suggests it",
  reached: "Reached it",
  impact: "Showed impact",
  not_reached: "Did not reach it",
};

/** How an observation's own sentence starts: "Reached **print room** through …". */
export const CONNECTION_VERBS: Readonly<
  Record<ObservationConnectionView["shows"], string>
> = {
  suggests: "Suggests",
  reached: "Reached",
  impact: "Reached",
  not_reached: "Did not reach",
};

/** What holds for one of them, as the pages write it. */
export const heldLabel = (holds: HeldPermission): string =>
  holds === "in_scope" ? "In scope" : SERVICE_OPTION_LABELS[holds];

/** Why that holds, under it in the column. Nothing for one in scope: the word says it. */
export const whyHeld = (thing: ReachedThing, reached: ReachedGraph): string => {
  switch (thing.view.permission.because) {
    case "own":
      return "its own option";
    case "target":
      return "follows the target";
    case "scope_out":
      return "by the scope";
    case "scope_in":
      return "";
    case "front":
      return `limited by ${reached.byId.get(thing.frontId ?? "")?.view.name ?? "the service in front"}`;
  }
};

/** The ways in a row names: endpoints only, since a service's place says it (A24, R2). */
export const rowWaysIn = (
  thing: ReachedThing,
): { readonly named: readonly string[]; readonly more: readonly string[] } => {
  const paths = thing.view.waysIn.flatMap((way) =>
    "path" in way.from ? [way.from.path] : [],
  );
  return { named: paths.slice(0, 2), more: paths.slice(2) };
};
