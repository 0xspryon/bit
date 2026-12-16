/**
 * The Surface graph page's model (SGP): the drawn tree, the counts a cell shows, the
 * query, and the first arrangement. DOM-free; the page itself is `dom/surfaceGraph.test.ts`.
 */
import { describe, expect, test } from "bun:test";

import type { SurfaceNodeView, SurfaceStructureNode } from "@bit/contracts";

import {
  COLLAPSE_HOSTS_PAST,
  WHOLE_TARGET,
  buildGraph,
  constrainedPaths,
  countCell,
  defaultGoalOf,
  goalCountsOf,
  hasToken,
  initialExpanded,
  parseQuery,
  sizeText,
  toggleHas,
} from "../src/lib/surfaceGraph";
import { goalView } from "./fakeServer";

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

  test("the size line counts hosts and drawn nodes", () => {
    expect(sizeText(buildGraph(hosts(80)))).toBe("80 hosts · 160 nodes");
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
  const tree = [
    node("h", null, {
      path: "h:80",
      level: "host",
      assets: 1,
      assetsBelow: 4,
      observations: 2,
      observationsBelow: 5,
    }),
  ];
  const graph = buildGraph(tree);
  const host = graph.nodes[0]!;
  const goal = goalCountsOf([
    {
      path: "h:80",
      depth: 0,
      level: "host",
      observations: 1,
      observationsBelow: 4,
      observationsUnder: 3,
      questions: 2,
      openQuestions: 1,
      intents: 1,
      intentsBelow: 5,
    } satisfies SurfaceStructureNode,
  ]);

  test("one goal: own numbers; below for Obs only, and only when collapsed", () => {
    expect(countCell(host, "obs", goal, true)).toEqual({ own: 1, below: 3 });
    expect(countCell(host, "obs", goal, false)).toEqual({ own: 1 });
    expect(countCell(host, "q", goal, true)).toEqual({ own: 1 });
    expect(countCell(host, "int", goal, true)).toEqual({ own: 1 });
  });

  test("one goal's below is the store's observationsUnder, as read", () => {
    // observationsBelow (4) − observations (1) would be 3 as well here; the next case
    // pulls them apart, so the figure can only be the field.
    const apart = goalCountsOf([
      {
        path: "h:80",
        depth: 0,
        level: "host",
        observations: 1,
        observationsBelow: 1,
        observationsUnder: 1,
        questions: 0,
        openQuestions: 0,
        intents: 0,
        intentsBelow: 0,
      } satisfies SurfaceStructureNode,
    ]);
    expect(countCell(host, "obs", apart, true)).toEqual({ own: 1, below: 1 });
  });

  test("the whole target: the tree's on-or-below total itself, in all — never total less own", () => {
    expect(countCell(host, "assets", undefined, true)).toEqual({
      own: 1,
      inAll: 4,
    });
    expect(countCell(host, "obs", undefined, true)).toEqual({
      own: 2,
      inAll: 5,
    });
    expect(countCell(host, "obs", undefined, false)).toEqual({ own: 2 });
  });

  test("an observation on an operation and on its member: the whole target shows 1 · 1 in all, one goal 1 · 1 below", () => {
    // The store counts the observation once in the operation's on-or-below total, so a
    // subtraction would say nothing is below it; each view shows its own field instead.
    const cart = buildGraph([
      node("h", null, { path: "h:80", level: "host" }),
      node("op", "h", {
        path: "GET h:80/api/cart",
        key: "GET",
        level: "operation",
        protocol: "rest",
        observations: 1,
        observationsBelow: 1,
      }),
      node("m", "op", {
        path: "GET h:80/api/cart query: ref",
        key: "query: ref",
        level: "member",
        observations: 1,
        observationsBelow: 1,
      }),
    ]).byId.get("op")!;
    expect(countCell(cart, "obs", undefined, true)).toEqual({
      own: 1,
      inAll: 1,
    });
    const goalCart = goalCountsOf([
      {
        path: "GET h:80/api/cart",
        depth: 1,
        level: "operation",
        observations: 1,
        observationsBelow: 1,
        observationsUnder: 1,
        questions: 0,
        openQuestions: 0,
        intents: 0,
        intentsBelow: 0,
      } satisfies SurfaceStructureNode,
    ]);
    expect(countCell(cart, "obs", goalCart, true)).toEqual({
      own: 1,
      below: 1,
    });
  });

  test("a collapsed row with nothing on or below it shows no roll-up", () => {
    const bare = buildGraph([node("e", null, { path: "e:80", level: "host" })])
      .nodes[0]!;
    expect(countCell(bare, "obs", undefined, true)).toEqual({ own: 0 });
    expect(countCell(bare, "assets", undefined, true)).toEqual({ own: 0 });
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
