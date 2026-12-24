/**
 * The Surface graph page's model (SGP): the drawn tree, the counts a cell shows, the
 * query, and the first arrangement. DOM-free; the page itself is `dom/surfaceGraph.test.ts`.
 */
import { describe, expect, test } from "bun:test";

import type {
  AssetView,
  ScopeState,
  ScopeView,
  SurfaceNodeView,
} from "@bit/contracts";

import {
  COLLAPSE_HOSTS_PAST,
  WHOLE_TARGET,
  assetAction,
  assetLabel,
  assetsText,
  buildGraph,
  chipOf,
  constrainedPaths,
  countCell,
  defaultGoalOf,
  foundBy,
  hasToken,
  hostAction,
  hostScopeOf,
  initialExpanded,
  matchesOf,
  moreIdOf,
  nodeCountsOf,
  notYetSeen,
  observedText,
  parseQuery,
  rowAction,
  rowsOf,
  scopeReason,
  scopeTally,
  scopeToken,
  sightingsText,
  sizeText,
  toggleHas,
  toggleScope,
  type Graph,
} from "../src/lib/surfaceGraph";
import { assetView, emptyScope, goalView } from "./fakeServer";

const node = (
  nodeId: string,
  parentId: string | null,
  over: Partial<SurfaceNodeView> & Pick<SurfaceNodeView, "path" | "level">,
): SurfaceNodeView => ({
  nodeId,
  parentId,
  protocol: null,
  key: over.path,
  depth: 0,
  template: false,
  inferredTemplate: false,
  members: [],
  assets: 0,
  observations: 0,
  assetsBelow: 0,
  observationsBelow: 0,
  ...over,
});

const hosts = (count: number): SurfaceNodeView[] =>
  Array.from({ length: count }, (_, index) => [
    node(`h${String(index)}`, null, {
      path: `h${String(index)}.test:80`,
      level: "host",
    }),
    node(`o${String(index)}`, `h${String(index)}`, {
      path: `GET h${String(index)}.test:80/`,
      key: "GET",
      level: "operation",
      protocol: "rest",
    }),
  ]).flat();

describe("the first arrangement", () => {
  test(`up to ${String(COLLAPSE_HOSTS_PAST)} hosts start open; past that, all start closed`, () => {
    expect(initialExpanded(buildGraph(hosts(20))).size).toBe(20);
    expect(initialExpanded(buildGraph(hosts(21))).size).toBe(0);
  });

  test("the size line counts hosts, drawn nodes and the assets the tree holds", () => {
    expect(sizeText(buildGraph(hosts(80)))).toBe(
      "80 hosts · 160 nodes · 0 assets",
    );
    // The assets are each host's on-or-below total, as the tree read it: one host holding
    // one asset of its own and two below is three, never the sum of every row's figure.
    expect(
      sizeText(
        buildGraph([
          node("h", null, {
            path: "h.test:80",
            level: "host",
            assets: 1,
            assetsBelow: 3,
          }),
          node("o", "h", {
            path: "GET h.test:80/",
            key: "GET",
            level: "operation",
            protocol: "rest",
            assets: 2,
            assetsBelow: 2,
          }),
        ]),
      ),
    ).toBe("1 host · 2 nodes · 3 assets");
  });

  test("the default goal is the newest running one, else the newest, else the whole target", () => {
    expect(
      defaultGoalOf([
        goalView({ goalId: "a", status: "running", createdAt: 1 }),
        goalView({ goalId: "b", status: "paused", createdAt: 3 }),
        goalView({ goalId: "c", status: "running", createdAt: 2 }),
      ]),
    ).toBe("c");
    expect(
      defaultGoalOf([goalView({ goalId: "b", status: "ended", createdAt: 3 })]),
    ).toBe("b");
    expect(defaultGoalOf([])).toBe(WHOLE_TARGET);
  });
});

describe("a count cell", () => {
  const graph = buildGraph([
    node("h", null, {
      path: "h:80",
      level: "host",
      assets: 1,
      assetsBelow: 4,
    }),
  ]);
  const host = graph.nodes[0]!;
  const counts = nodeCountsOf([
    {
      path: "h:80",
      positives: 1,
      positivesBelow: 4,
      openQuestions: 2,
      openQuestionsBelow: 2,
      intents: 0,
      intentsBelow: 5,
    },
  ]);

  test("an open row shows its own; a closed one adds how many more are inside, for every column", () => {
    expect(countCell(host, "pos", counts, false)).toEqual({
      own: 1,
      inside: 0,
    });
    expect(countCell(host, "pos", counts, true)).toEqual({ own: 1, inside: 3 });
    expect(countCell(host, "q", counts, true)).toEqual({ own: 2, inside: 0 });
    expect(countCell(host, "int", counts, true)).toEqual({ own: 0, inside: 5 });
    expect(countCell(host, "assets", counts, true)).toEqual({
      own: 1,
      inside: 3,
    });
  });

  test("a node the counts do not name shows nothing", () => {
    expect(countCell(host, "pos", new Map(), true)).toEqual({
      own: 0,
      inside: 0,
    });
  });
});

describe("members with nothing on them", () => {
  const member = (id: string, path: string) =>
    node(id, "h", { path, level: "member", key: path.slice(5) });
  const TREE = [
    node("h", null, { path: "h:80", level: "host" }),
    member("m1", "h:80 cookie: a"),
    member("m2", "h:80 cookie: b"),
    member("m3", "h:80 cookie: c"),
    node("op", "h", { path: "GET h:80/x", key: "GET", level: "operation" }),
  ];
  const counts = (over: object) =>
    nodeCountsOf([
      {
        path: "h:80 cookie: b",
        positives: 0,
        positivesBelow: 0,
        openQuestions: 0,
        openQuestionsBelow: 0,
        intents: 0,
        intentsBelow: 0,
        ...over,
      },
    ]);
  const ids = (graph: Graph, open: string[], matches?: Set<string>) =>
    rowsOf(graph, new Set(open), matches).map((row) => row.id);

  test("a positive, an open question or an unfinished intent of its own keeps a member's row; an operation is never tucked away", () => {
    for (const over of [
      { positives: 1, positivesBelow: 1 },
      { openQuestions: 1, openQuestionsBelow: 1 },
      { intents: 1, intentsBelow: 1 },
    ])
      expect(ids(buildGraph(TREE, { counts: counts(over) }), ["h"])).toEqual([
        "h",
        "m2",
        "h+more",
        "op",
      ]);
    expect(ids(buildGraph(TREE, { counts: counts({}) }), ["h"])).toEqual([
      "h",
      "h+more",
      "op",
    ]);
  });

  test("open, the row is followed by what it held; a filter draws a member with no such row", () => {
    const graph = buildGraph(TREE, { counts: counts({}) });
    expect(ids(graph, ["h", moreIdOf("h")])).toEqual([
      "h",
      "h+more",
      "m1",
      "m2",
      "m3",
      "op",
    ]);
    expect(ids(graph, [], new Set(["m3"]))).toEqual(["h", "m3"]);
  });
});

describe("a folded namespace", () => {
  const TREE = [
    node("h", null, { path: "h:80", level: "host", key: "h:80" }),
    node("t", "h", {
      path: "h:80/o/{id}",
      key: "/{id}",
      level: "namespace",
      protocol: "rest",
      template: true,
      members: [{ segment: "7", assets: 1 }],
    }),
    node("op", "t", {
      path: "GET h:80/o/{id}",
      key: "GET",
      level: "operation",
      protocol: "rest",
    }),
  ];

  test("its template's segments are the endpoint's under it; drawn, they are its own and not the endpoint's", () => {
    const template = {
      path: "h:80/o/{id}",
      name: "/o/{id}",
      members: [{ segment: "7", assets: 1 }],
    };
    const folded = buildGraph(TREE);
    expect(folded.byId.get("t")).toBeUndefined();
    expect(folded.byId.get("op")?.templates).toEqual([template]);
    // A count on the namespace itself draws it: no number is lost with a folded row.
    const drawn = buildGraph(TREE, {
      counts: nodeCountsOf([
        {
          path: "h:80/o/{id}",
          positives: 1,
          positivesBelow: 1,
          openQuestions: 0,
          openQuestionsBelow: 0,
          intents: 0,
          intentsBelow: 0,
        },
      ]),
    });
    expect(drawn.byId.get("t")?.templates).toEqual([template]);
    expect(drawn.byId.get("op")?.templates).toEqual([]);
  });
});

describe("the query", () => {
  test("a key followed by a space takes the next word", () => {
    expect(
      parseQuery("kind: cookie order has:question").map((token) => [
        token.key,
        token.value,
      ]),
    ).toEqual([
      ["kind", "cookie"],
      ["text", "order"],
      ["has", "question"],
    ]);
  });

  test("a chip adds its token, and takes it out again", () => {
    expect(toggleHas("kind:cookie", "question")).toBe(
      "kind:cookie has:question",
    );
    expect(toggleHas("kind:cookie has:question", "question")).toBe(
      "kind:cookie",
    );
    expect(hasToken("has:Question", "question")).toBe(true);
  });
});

describe("constraints mark their nodes", () => {
  test("approved groups and waiting ones, never the whole target's", () => {
    expect([
      ...constrainedPaths({
        targetId: "t",
        revision: 0,
        waiting: [],
        approved: [
          { nodePath: null, constraints: [] },
          { nodePath: "h:80", constraints: [] },
        ],
        withButler: 0,
        nodePaths: [],
      }),
    ]).toEqual(["h:80"]);
  });
});

/* ── Scope and provenance on the graph (round estate) ───────────────────── */

const AT = 1_700_000_000_000;

const entryOf = (effect: "in" | "out", value: string) => ({
  entryId: `e_${value}`,
  effect,
  kind: "host" as const,
  value,
  source: "operator" as const,
  note: null,
  createdAt: AT,
});

/** Three hosts: one an entry puts in, one an entry puts out, one nothing covers. */
const SCOPE: ScopeView = emptyScope({
  entries: [entryOf("in", "shop.test"), entryOf("out", "admin.test")],
});

const IN: ScopeState = {
  state: "in",
  by: { _tag: "entry", entry: { ...entryOf("in", "shop.test"), targetId: "" } },
  overrode: null,
};
const OUT: ScopeState = {
  state: "out",
  by: {
    _tag: "entry",
    entry: { ...entryOf("out", "admin.test"), targetId: "" },
  },
  overrode: null,
};
const UNCOVERED: ScopeState = {
  state: "out",
  by: { _tag: "default" },
  overrode: null,
};
const BY_HAND_OUT: ScopeState = {
  state: "out",
  by: {
    _tag: "assetLabel",
    label: {
      assetId: "a_refund",
      state: "out",
      reason: null,
      setBy: "operator",
      setAt: AT,
    },
  },
  overrode: IN.by._tag === "entry" ? IN.by.entry : null,
};

const endpoint = (
  assetId: string,
  nodeId: string,
  path: string,
  over: Partial<AssetView> = {},
): AssetView =>
  assetView({
    assetId,
    nodeId,
    kind: "endpoint",
    identity: `GET https://shop.test${path}`,
    host: "shop.test",
    method: "GET",
    path,
    scope: IN,
    ...over,
  });

/**
 * shop.test (in): /orders (one asset, in), /orders/{id} (a template, two assets: one in,
 * one excluded by hand), /promo (one asset, imported and never seen). admin.test (out by
 * an entry) and stray.test (covered by nothing), a host asset each.
 */
const ESTATE_TREE: SurfaceNodeView[] = [
  node("shop", null, {
    path: "shop.test:443",
    level: "host",
    assets: 1,
    assetsBelow: 5,
  }),
  node("orders", "shop", {
    path: "GET shop.test:443/orders",
    key: "GET",
    level: "operation",
    protocol: "rest",
    assets: 1,
    assetsBelow: 1,
  }),
  node("order", "shop", {
    path: "GET shop.test:443/orders/{id}",
    key: "GET",
    level: "operation",
    protocol: "rest",
    template: true,
    assets: 2,
    assetsBelow: 2,
  }),
  node("promo", "shop", {
    path: "GET shop.test:443/promo",
    key: "GET",
    level: "operation",
    protocol: "rest",
    assets: 1,
    assetsBelow: 1,
  }),
  node("bare", "shop", {
    path: "GET shop.test:443/health",
    key: "GET",
    level: "operation",
    protocol: "rest",
  }),
  node("admin", null, {
    path: "admin.test:443",
    level: "host",
    assets: 1,
    assetsBelow: 1,
  }),
  node("stray", null, {
    path: "stray.test:80",
    level: "host",
    assets: 1,
    assetsBelow: 1,
  }),
];

const ESTATE_ASSETS: AssetView[] = [
  assetView({
    assetId: "a_shop",
    nodeId: "shop",
    identity: "shop.test:443",
    host: "shop.test",
    scope: IN,
  }),
  endpoint("a_orders", "orders", "/orders"),
  endpoint("a_order_1", "order", "/orders/1"),
  endpoint("a_refund", "order", "/orders/2", { scope: BY_HAND_OUT }),
  endpoint("a_promo", "promo", "/promo", {
    discoveries: 0,
    firstAttemptId: null,
    firstIntentId: null,
    lastDiscoveredAt: null,
    imports: 1,
    firstSourceUrl: "https://hackerone.com/shop/policy_scopes",
  }),
  assetView({
    assetId: "a_admin",
    nodeId: "admin",
    identity: "admin.test:443",
    host: "admin.test",
    scope: OUT,
  }),
  assetView({
    assetId: "a_stray",
    nodeId: "stray",
    identity: "stray.test:80",
    host: "stray.test",
    port: 80,
    scope: UNCOVERED,
  }),
  // An asset no node holds (a row from before the tree): counted, never drawn.
  assetView({ assetId: "a_loose", nodeId: null, scope: UNCOVERED }),
];

const estate = (options: { readonly unread?: boolean } = {}) =>
  buildGraph(ESTATE_TREE, {
    scope: options.unread === true ? undefined : SCOPE,
    assets: ESTATE_ASSETS,
  });
const at = (graph: ReturnType<typeof estate>, nodeId: string) => {
  const found = graph.byId.get(nodeId);
  if (found === undefined) throw new Error(`no node ${nodeId}`);
  return found;
};

describe("scope on the graph (round estate)", () => {
  test("the three states: in, excluded on purpose, covered by nothing", () => {
    expect(chipOf(IN)).toBe("in");
    expect(chipOf(OUT)).toBe("out");
    expect(chipOf(BY_HAND_OUT)).toBe("out");
    // Out by default is not "excluded": nobody decided it.
    expect(chipOf(UNCOVERED)).toBe("uncovered");
  });

  test("the tally counts assets, each under its own state, and adds up to all of them", () => {
    const tally = scopeTally(ESTATE_ASSETS);
    expect(tally).toEqual({ all: 8, in: 4, out: 2, uncovered: 2 });
    expect(tally.in + tally.out + tally.uncovered).toBe(tally.all);
  });

  test("a host reads its state off the entries and its own label", () => {
    expect(hostScopeOf("shop.test:443", SCOPE)?.state).toBe("in");
    expect(chipOf(hostScopeOf("admin.test:443", SCOPE)!)).toBe("out");
    expect(chipOf(hostScopeOf("stray.test:80", SCOPE)!)).toBe("uncovered");
    // A hand label on the host beats the entry.
    const labelled = emptyScope({
      entries: SCOPE.entries,
      hostLabels: [
        {
          host: "shop.test",
          state: "out",
          reason: null,
          setBy: "operator",
          setAt: AT,
        },
      ],
    });
    expect(hostScopeOf("shop.test:443", labelled)?.by._tag).toBe("hostLabel");
    expect(chipOf(hostScopeOf("shop.test:443", labelled)!)).toBe("out");
    // Until the scope is read there is nothing to say, and nothing is guessed.
    expect(hostScopeOf("shop.test:443", undefined)).toBeUndefined();
  });

  test("a node's chip: a host its own, a node its assets', a bare node its parent's", () => {
    const graph = estate();
    expect(at(graph, "shop").scope).toBe("in");
    expect(at(graph, "orders").scope).toBe("in");
    // A template holding one included and one excluded endpoint says neither.
    expect(at(graph, "order").scope).toBe("mixed");
    expect(at(graph, "bare").scope).toBe("in");
    expect(at(graph, "admin").scope).toBe("out");
    expect(at(graph, "stray").scope).toBe("uncovered");
    // Struck through only when excluded on purpose.
    expect(at(graph, "admin").outOfScope).toBe(true);
    expect(at(graph, "stray").outOfScope).toBe(false);
    expect(at(graph, "order").outOfScope).toBe(false);
  });

  test("the chip is drawn on every host and on a row that differs from its host", () => {
    const graph = estate();
    expect(
      graph.nodes.filter((each) => each.scopeShown).map((each) => each.nodeId),
    ).toEqual(["shop", "order", "admin", "stray"]);
  });

  test("a host says its own asset's state too, only when that differs from the host's", () => {
    expect(at(estate(), "shop").ownScope).toBeUndefined();
    expect(at(estate(), "admin").ownScope).toBeUndefined();
    const graph = buildGraph(ESTATE_TREE, {
      scope: SCOPE,
      assets: ESTATE_ASSETS.map((asset) =>
        asset.assetId === "a_shop" ? { ...asset, scope: BY_HAND_OUT } : asset,
      ),
    });
    const shop = at(graph, "shop");
    expect([shop.scope, shop.ownScope, shop.outOfScope]).toEqual([
      "in",
      "out",
      false,
    ]);
    // The filter that counts the asset finds the row that now says why.
    expect(
      matchesOf(graph, "scope:excluded", undefined, undefined)?.has("shop"),
    ).toBe(true);
    // Any other node says it in its one chip.
    expect(at(graph, "order").ownScope).toBeUndefined();
  });

  test("with no scope read, no row claims a state and no control is offered", () => {
    const graph = estate({ unread: true });
    expect(graph.nodes.every((each) => each.scope === undefined)).toBe(true);
    expect(graph.nodes.some((each) => each.scopeShown)).toBe(false);
    expect(hostAction(at(graph, "shop"))).toBeUndefined();
    expect(scopeReason(at(graph, "shop"), [])).toBeUndefined();
  });

  test("each node holds the assets that name it, and an asset with no node is nowhere", () => {
    const graph = estate();
    expect(at(graph, "order").assets.map((asset) => asset.assetId)).toEqual([
      "a_order_1",
      "a_refund",
    ]);
    expect(at(graph, "bare").assets).toEqual([]);
    expect(
      graph.nodes.flatMap((each) => each.assets.map((asset) => asset.assetId)),
    ).not.toContain("a_loose");
  });
});

describe("the scope filter (round estate)", () => {
  const namesFor = (query: string): string[] => {
    const graph = estate();
    // No goal's counts: a scope filter reads the target's assets, in either view.
    return [...(matchesOf(graph, query, undefined, undefined) ?? [])].sort();
  };

  test("scope: matches the nodes holding an asset in that state", () => {
    expect(namesFor("scope:in")).toEqual(["order", "orders", "promo", "shop"]);
    // The template is under both: it holds one of each.
    expect(namesFor("scope:excluded")).toEqual(["admin", "order"]);
    expect(namesFor("scope:uncovered")).toEqual(["stray"]);
  });

  test("a node with no asset of its own is under no scope filter", () => {
    for (const value of ["in", "excluded", "uncovered"])
      expect(namesFor(`scope:${value}`)).not.toContain("bare");
  });

  test("a value the page does not know matches nothing, rather than everything", () => {
    expect(namesFor("scope:nonsense")).toEqual([]);
    expect(scopeToken("scope:nonsense")).toBeUndefined();
  });

  test("it combines with the other tokens", () => {
    expect(namesFor("scope:in path:/promo")).toEqual(["promo"]);
    expect(namesFor("scope:uncovered host:shop")).toEqual([]);
  });

  test("a chip puts its token in, swaps another's out, and takes its own out again", () => {
    expect(toggleScope("", "uncovered")).toBe("scope:uncovered");
    expect(toggleScope("scope:uncovered", "uncovered")).toBe("");
    // One at a time: an asset is under exactly one, so two would match nothing.
    expect(toggleScope("scope:uncovered", "in")).toBe("scope:in");
    expect(toggleScope("kind:host scope:in has:obs", "excluded")).toBe(
      "kind:host has:obs scope:excluded",
    );
    expect(scopeToken("kind:host SCOPE:Excluded")).toBe("excluded");
    expect(scopeToken("kind:host")).toBeUndefined();
  });
});

describe("where an asset came from (round estate)", () => {
  const imported = ESTATE_ASSETS.find((each) => each.assetId === "a_promo")!;
  const seen = ESTATE_ASSETS.find((each) => each.assetId === "a_orders")!;

  test("imported and never met by a worker is not yet seen; found by a worker is not", () => {
    expect(notYetSeen(imported)).toBe(true);
    expect(notYetSeen(seen)).toBe(false);
    // Imported and since seen is seen.
    expect(notYetSeen({ ...imported, discoveries: 2 })).toBe(false);
    // No discovery and no import is an asset nothing accounts for, not an imported one.
    expect(notYetSeen({ ...imported, imports: 0 })).toBe(false);
  });

  test("a node is marked not yet seen only while none of its assets has been seen", () => {
    const graph = estate();
    expect(at(graph, "promo").notSeen).toBe(true);
    expect(at(graph, "orders").notSeen).toBe(false);
    expect(at(graph, "bare").notSeen).toBe(false);
    const mixed = buildGraph(ESTATE_TREE, {
      scope: SCOPE,
      assets: [...ESTATE_ASSETS, endpoint("a_promo_2", "promo", "/promo?x=1")],
    });
    expect(at(mixed, "promo").notSeen).toBe(false);
  });

  test("a host is not yet seen only while nothing on it or under it was seen", () => {
    const unseen = { ...imported, scope: IN };
    const host = (assets: readonly AssetView[]) =>
      at(buildGraph(ESTATE_TREE, { scope: SCOPE, assets }), "shop").notSeen;
    const own = { ...unseen, assetId: "a_shop", nodeId: "shop" };
    expect(host([own])).toBe(true);
    expect(host([own, unseen])).toBe(true);
    // A worker found an endpoint under it, whatever the host's own row says.
    expect(host([own, unseen, seen])).toBe(false);
    // What was seen on another host says nothing of this one.
    expect(host([own, { ...seen, nodeId: "admin" }])).toBe(true);
  });

  test("the sentence: the attempt that found it, else the page it was read off", () => {
    expect(foundBy(seen)).toBe("via attempt_1");
    expect(foundBy(imported)).toBe("imported from hackerone.com");
    expect(foundBy({ ...imported, firstSourceUrl: null })).toBe(
      "imported from the program page",
    );
    expect(foundBy({ ...imported, firstSourceUrl: "pasted text" })).toBe(
      "imported from pasted text",
    );
    // A worker's discovery wins over an import of the same asset.
    expect(foundBy({ ...imported, firstAttemptId: "attempt_9" })).toBe(
      "via attempt_9",
    );
    expect(foundBy({ ...imported, imports: 0, scope: BY_HAND_OUT })).toBe(
      "by hand",
    );
    expect(foundBy({ ...imported, imports: 0 })).toBe("no recorded provenance");
  });

  test("sightings: a number, or not yet seen — never a zero", () => {
    expect(sightingsText(seen)).toBe("1 sighting");
    expect(sightingsText({ ...seen, discoveries: 3 })).toBe("3 sightings");
    expect(sightingsText(imported)).toBe("not yet seen");
    expect(sightingsText({ ...imported, imports: 0 })).toBe("no sightings");
  });

  test("the observations that link it, and the name a card gives it", () => {
    expect(observedText(seen)).toBe("");
    expect(observedText({ ...seen, testedCount: 2, usedCount: 1 })).toBe(
      "tested by 2 · used by 1",
    );
    expect(observedText({ ...seen, usedCount: 4 })).toBe("used by 4");
    expect(assetLabel(seen)).toBe("GET /orders");
    expect(assetLabel(ESTATE_ASSETS[0]!)).toBe("shop.test:443");
    expect(assetsText(1)).toBe("1 asset");
    expect(assetsText(1200)).toBe("1,200 assets");
  });
});

describe("Exclude and Include from the graph (round estate)", () => {
  test("a host's control labels the host: Exclude while it is in, Include otherwise", () => {
    const graph = estate();
    expect(rowAction(at(graph, "shop"))).toEqual({
      label: "Exclude",
      subject: "host",
      draft: { subject: { _tag: "host", host: "shop.test" }, state: "out" },
    });
    expect(rowAction(at(graph, "admin"))).toEqual({
      label: "Include",
      subject: "host",
      draft: { subject: { _tag: "host", host: "admin.test" }, state: "in" },
    });
    // A host nothing covers is offered Include: the way to settle "not covered" by hand.
    expect(rowAction(at(graph, "stray"))?.label).toBe("Include");
    expect(rowAction(at(graph, "stray"))?.draft).toEqual({
      subject: { _tag: "host", host: "stray.test" },
      state: "in",
    });
  });

  test("a node holding one asset labels that asset; one holding several or none has no row control", () => {
    const graph = estate();
    expect(rowAction(at(graph, "orders"))).toEqual({
      label: "Exclude",
      subject: "asset",
      draft: { subject: { _tag: "asset", assetId: "a_orders" }, state: "out" },
    });
    expect(rowAction(at(graph, "order"))).toBeUndefined();
    expect(rowAction(at(graph, "bare"))).toBeUndefined();
  });

  test("an excluded asset is offered Include, by its own id", () => {
    const refund = ESTATE_ASSETS.find((each) => each.assetId === "a_refund")!;
    expect(assetAction(refund)).toEqual({
      label: "Include",
      subject: "asset",
      draft: { subject: { _tag: "asset", assetId: "a_refund" }, state: "in" },
    });
  });

  test("why: the node's own sentence, else the nearest ancestor's — and which", () => {
    const graph = estate();
    const shop = at(graph, "shop");
    expect(scopeReason(shop, [])).toEqual({
      text: "in scope: shop.test (that host only)",
      from: shop,
    });
    // A node with one asset says that asset's reason.
    expect(scopeReason(at(graph, "orders"), [shop])?.from.nodeId).toBe(
      "orders",
    );
    // A node holding nothing says its host's, and names the host.
    const bare = scopeReason(at(graph, "bare"), [shop]);
    expect(bare?.from.nodeId).toBe("shop");
    expect(bare?.text).toBe("in scope: shop.test (that host only)");
    // A mixed node has no one sentence.
    expect(scopeReason(at(graph, "order"), [shop])?.text).toBe(
      "its assets differ: each says its own below",
    );
    expect(scopeReason(at(graph, "stray"), [])?.text).toBe(
      "not covered by any in-scope entry; recorded for the operator to review",
    );
  });
});
