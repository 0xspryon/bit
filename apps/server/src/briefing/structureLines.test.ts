import { describe, expect, test } from "bun:test";

import type { SurfaceStructureNode } from "@bit/contracts";

import {
  STRUCTURE_MAX_LINES,
  structureLines,
  structureListing,
  structurePage,
} from "./goalBriefing";

/**
 * The API structure's two forms (ST2 review 1, L1) and the page of one level (surface tree
 * ST3a), on hand-made trees: no store, because what is asserted is which lines a given
 * tree prints.
 */

const HOST = "shop.test:8080";

/** One node; `level` is not read by the renderer. `intentsBelow` is filled by {@link tree}. */
const node = (
  path: string,
  depth: number,
  counts: Partial<
    Pick<
      SurfaceStructureNode,
      | "observations"
      | "observationsBelow"
      | "questions"
      | "openQuestions"
      | "intents"
    >
  > = {},
): SurfaceStructureNode => ({
  path,
  depth,
  level: depth === 0 ? "host" : "namespace",
  observations: counts.observations ?? 0,
  observationsBelow: counts.observationsBelow ?? counts.observations ?? 0,
  observationsUnder: 0,
  questions: counts.questions ?? 0,
  openQuestions: counts.openQuestions ?? counts.questions ?? 0,
  intents: counts.intents ?? 0,
  intentsBelow: counts.intents ?? 0,
});

/**
 * A list of nodes, parents before their children, as the store hands it over: each node's
 * `intentsBelow` and `observationsBelow` taken from what is under it, so a test says only
 * where the goal's own things are.
 */
const tree = (
  nodes: readonly SurfaceStructureNode[],
): readonly SurfaceStructureNode[] => {
  const out = nodes.map((each) => ({
    ...each,
    observationsBelow: each.observations,
    observationsUnder: 0,
    intentsBelow: each.intents,
  }));
  const open: number[] = [];
  const parentOf: number[] = [];
  for (const [index, each] of out.entries()) {
    while ((out[open.at(-1) ?? -1]?.depth ?? -1) >= each.depth) open.pop();
    parentOf.push(open.at(-1) ?? -1);
    open.push(index);
  }
  for (let index = out.length - 1; index >= 0; index -= 1) {
    const parent = out[parentOf[index] ?? -1];
    const own = out[index];
    if (parent === undefined || own === undefined) continue;
    parent.observationsBelow += own.observationsBelow;
    parent.observationsUnder += own.observationsBelow;
    parent.intentsBelow += own.intentsBelow;
  }
  return out;
};

/**
 * A tree this goal knows a corner of: one tested operation three levels down, an intent on
 * a sibling path, and two subtrees another goal mapped.
 */
const MIXED = tree([
  node(HOST, 0),
  node(`${HOST}/admin`, 1),
  node(`${HOST}/admin/users`, 2),
  node(`GET ${HOST}/admin/users`, 3),
  node(`${HOST}/api`, 1),
  node(`${HOST}/api/cart`, 2, { intents: 1 }),
  node(`POST ${HOST}/api/cart`, 3),
  node(`${HOST}/api/orders`, 2),
  node(`${HOST}/api/orders/{id}`, 3),
  node(`GET ${HOST}/api/orders/{id}`, 4, { observations: 2 }),
  node(`${HOST}/api/reports`, 2),
  node(`GET ${HOST}/api/reports`, 3),
  node(`${HOST}/static`, 1),
]);

/** `count` operations directly under `parent`, none of them the goal's. */
const unmapped = (parent: string, count: number): SurfaceStructureNode[] =>
  Array.from({ length: count }, (_, index) =>
    node(`GET ${parent}/item-${String(index).padStart(3, "0")}`, 1),
  );

describe("the API structure's lines (surface tree ST2)", () => {
  test("read_surface's form prints every node of a tree that fits", () => {
    const lines = structureLines(MIXED);
    expect(lines).toHaveLength(MIXED.length);
    expect(lines[1]).toBe(`- ${HOST}/admin · no observations`);
  });

  test("a member with questions and no observation counts its questions, not no observations (fun, R1-n1)", () => {
    const lines = structureLines(
      tree([
        node(HOST, 0),
        node(`${HOST} cookie: session`, 1, { questions: 2 }),
        node(`${HOST} cookie: theme`, 1, { observations: 1, questions: 1 }),
        node(`${HOST} header: x-trace`, 1),
        // Open and answered apart (fun fix 1, n2).
        node(`${HOST} header: x-csrf`, 1, { questions: 3, openQuestions: 1 }),
        node(`${HOST} header: x-flag`, 1, { questions: 2, openQuestions: 0 }),
      ]),
    );
    expect(lines.slice(1)).toEqual([
      `- ${HOST} cookie: session · 2 open questions`,
      `- ${HOST} cookie: theme · 1 observation · 1 open question`,
      `- ${HOST} header: x-trace · no observations`,
      `- ${HOST} header: x-csrf · 3 questions (1 open)`,
      `- ${HOST} header: x-flag · 2 questions (none open)`,
    ]);
  });

  test("the briefing's form prints the hosts, the nodes the goal has an observation or an unfinished intent on and the nodes above them, and counts every other subtree in one line under its parent", () => {
    expect(structureLines(MIXED, { briefing: true })).toEqual([
      `- ${HOST} · no observations here, 2 below`,
      // /api has two printed children, so it does not only lead somewhere.
      `- ${HOST}/api · no observations here, 2 below`,
      // Named by an intent: printed, and what is under it is counted.
      `- ${HOST}/api/cart · no observations · 1 intent`,
      `- … 1 more node under ${HOST}/api/cart, no observations`,
      // /api/orders and /api/orders/{id} only lead to the operation: left out.
      `- GET ${HOST}/api/orders/{id} · 2 observations`,
      // /api/reports and its operation, after everything printed under /api.
      `- … 2 more nodes under ${HOST}/api, no observations`,
      // /admin with its two, and /static: one line for the host, last.
      `- … 4 more nodes under ${HOST}, no observations`,
    ]);
  });

  test("a target another goal mapped is one line a host and one count under it, in either form", () => {
    const mapped: SurfaceStructureNode[] = [node(HOST, 0)];
    for (let index = 0; index < 1200; index += 1) {
      mapped.push(node(`${HOST}/p${String(index)}`, 1));
      mapped.push(node(`${HOST}/p${String(index)}/x`, 2));
      mapped.push(node(`GET ${HOST}/p${String(index)}/x`, 3));
    }
    mapped.push(node("other.test", 0));
    expect(structureLines(tree(mapped), { briefing: true })).toEqual([
      `- ${HOST} · no observations`,
      `- … 3600 more nodes under ${HOST}, no observations`,
      `- other.test · no observations`,
    ]);
    // read_surface's own form: the 1,200 under the host are one level, which does not fit.
    const listing = structureListing(tree(mapped));
    expect(listing.lines).toEqual([
      `- ${HOST} · no observations`,
      `- … 1200 nodes under ${HOST}, no observations below: read_surface(${HOST}, depth 1) lists them`,
      `- other.test · no observations`,
    ]);
    expect(listing.leftOut).toBe(3600);
  });

  test("an empty tree says so in either form", () => {
    expect(structureLines([], { briefing: true })).toEqual(structureLines([]));
    expect(structureLines([])[0]).toContain("nothing is recorded");
  });
});

describe("a listing never shows a level in part (surface tree ST3a, rulings 6 and 7)", () => {
  /** The line that stands for a level that did not fit. */
  const counted = (path: string, width: number, below = "no observations") =>
    `- … ${String(width)} node${width === 1 ? "" : "s"} under ${path}, ${below} below: read_surface(${path}, depth 1) lists ${width === 1 ? "it" : "them"}`;

  test("read_surface: a level that fits is listed whole; one node more and the whole level is one line under its parent that counts it and names the call that lists it", () => {
    // The host and 149 nodes: exactly the cap, nothing collapsed.
    const full = structureListing(
      tree([node(HOST, 0), ...unmapped(HOST, STRUCTURE_MAX_LINES - 1)]),
    );
    expect(full.lines).toHaveLength(STRUCTURE_MAX_LINES);
    expect(full.leftOut).toBe(0);
    expect(full.lines.join("\n")).not.toContain("…");

    // One more, and none of the 150 is listed: not the first 149 of them.
    const cut = structureListing(
      tree([node(HOST, 0), ...unmapped(HOST, STRUCTURE_MAX_LINES)]),
    );
    expect(cut.lines).toEqual([
      `- ${HOST} · no observations`,
      counted(HOST, STRUCTURE_MAX_LINES),
    ]);
    expect(cut.leftOut).toBe(STRUCTURE_MAX_LINES);
  });

  const LATE = "zz-late.test:80";
  /** A first host with a level of 300, then a second host whose levels are narrow. */
  const WIDE_THEN_NARROW = tree([
    node(HOST, 0),
    ...unmapped(HOST, 300),
    node(LATE, 0),
    node(`${LATE}/api`, 1),
    node(`${LATE}/api/cart`, 2),
    node(`POST ${LATE}/api/cart`, 3, { intents: 1 }),
    node(`${LATE}/api/orders`, 2),
    node(`GET ${LATE}/api/orders`, 3, { observations: 2 }),
    node(`${LATE}/static`, 1),
    node(`GET ${LATE}/static`, 2),
  ]);

  test("read_surface: the parent of a collapsed level keeps its line, and so does everything after it — a wide level does not take the room of the narrow ones that follow", () => {
    const listing = structureListing(WIDE_THEN_NARROW);
    expect(listing.lines).toEqual([
      `- ${HOST} · no observations`,
      counted(HOST, 300),
      `- ${LATE} · no observations here, 2 below`,
      `- ${LATE}/api · no observations here, 2 below`,
      `- ${LATE}/api/cart · no observations`,
      `- POST ${LATE}/api/cart · no observations · 1 intent`,
      `- ${LATE}/api/orders · no observations here, 2 below`,
      `- GET ${LATE}/api/orders · 2 observations`,
      `- ${LATE}/static · no observations`,
      `- GET ${LATE}/static · no observations`,
    ]);
    expect(listing.leftOut).toBe(300);
  });

  /** Three branches of `width` operations each: nothing, an intent, an observation. */
  const branches = (width: number): readonly SurfaceStructureNode[] => {
    const under = (name: string, counts: Parameters<typeof node>[2]) => [
      node(`${HOST}/${name}`, 1),
      ...Array.from({ length: width }, (_, index) =>
        node(
          `GET ${HOST}/${name}/item-${String(index).padStart(3, "0")}`,
          2,
          index === width - 1 ? counts : {},
        ),
      ),
    ];
    return tree([
      node(HOST, 0),
      ...under("a-nothing", {}),
      ...under("b-intent", { intents: 1 }),
      ...under("c-observed", { observations: 1 }),
    ]);
  };

  test("the room goes to the levels that lead to an unfinished intent, then to those that lead to the goal's observations, then to the others — whichever comes first in the tree", () => {
    // Three levels of 60 under a host: 1 + 3 lines above them, 180 below. Two fit.
    const listing = structureListing(branches(60));
    expect(listing.lines).toHaveLength(1 + 3 + 1 + 60 + 60);
    expect(listing.lines.slice(0, 3)).toEqual([
      `- ${HOST} · no observations here, 1 below`,
      // First in the tree, and the one that is collapsed: nothing of the goal's is in it.
      `- ${HOST}/a-nothing · no observations`,
      counted(`${HOST}/a-nothing`, 60),
    ]);
    expect(listing.lines).toContain(
      `- GET ${HOST}/b-intent/item-059 · no observations · 1 intent`,
    );
    expect(listing.lines).toContain(
      `- GET ${HOST}/c-observed/item-059 · 1 observation`,
    );
    expect(listing.leftOut).toBe(60);

    // Three levels of 74: only one fits, and it is the intent's, not the observed one.
    const one = structureListing(branches(74));
    expect(one.lines).toContain(counted(`${HOST}/a-nothing`, 74));
    expect(one.lines).toContain(
      counted(`${HOST}/c-observed`, 74, "1 observation"),
    );
    expect(one.lines).toContain(
      `- GET ${HOST}/b-intent/item-073 · no observations · 1 intent`,
    );
    expect(one.leftOut).toBe(148);
  });

  test("among levels of the same kind the one nearer the top gets the room, though a deeper one comes first in the tree; and a level under a collapsed one takes none", () => {
    const ops = (under: string, depth: number, count: number) =>
      Array.from({ length: count }, (_, index) =>
        node(`GET ${under}/op${String(index).padStart(3, "0")}`, depth),
      );
    // /a/deep's 100 operations come first in the tree; /b's 100 are one level higher.
    const nearer = structureListing(
      tree([
        node(HOST, 0),
        node(`${HOST}/a`, 1),
        node(`${HOST}/a/deep`, 2),
        ...ops(`${HOST}/a/deep`, 3, 100),
        node(`${HOST}/b`, 1),
        ...ops(`${HOST}/b`, 2, 100),
      ]),
    );
    expect(nearer.lines.slice(0, 5)).toEqual([
      `- ${HOST} · no observations`,
      `- ${HOST}/a · no observations`,
      `- ${HOST}/a/deep · no observations`,
      counted(`${HOST}/a/deep`, 100),
      `- ${HOST}/b · no observations`,
    ]);
    expect(nearer.lines).toHaveLength(105);
    expect(nearer.leftOut).toBe(100);

    // /a's 200 nodes are one line, so the two operations under each of them are not
    // listed and are not charged either: /b/x's 100 operations still fit.
    const under = structureListing(
      tree([
        node(HOST, 0),
        node(`${HOST}/a`, 1),
        ...Array.from({ length: 200 }, (_, index) => {
          const child = `${HOST}/a/c${String(index).padStart(3, "0")}`;
          return [
            node(child, 2),
            node(`GET ${child}`, 3),
            node(`POST ${child}`, 3),
          ];
        }).flat(),
        node(`${HOST}/b`, 1),
        node(`${HOST}/b/x`, 2),
        ...ops(`${HOST}/b/x`, 3, 100),
      ]),
    );
    expect(under.lines.slice(0, 6)).toEqual([
      `- ${HOST} · no observations`,
      `- ${HOST}/a · no observations`,
      counted(`${HOST}/a`, 200),
      `- ${HOST}/b · no observations`,
      `- ${HOST}/b/x · no observations`,
      `- GET ${HOST}/b/x/op000 · no observations`,
    ]);
    expect(under.lines).toHaveLength(105);
    expect(under.leftOut).toBe(600);
  });

  test("an unfinished intent's node inside a level that does not fit is collapsed with it: the listing holds no part of that level, in either form (ruling 7)", () => {
    const wide = tree([
      node(HOST, 0),
      node(`${HOST}/api`, 1),
      ...unmapped(`${HOST}/api`, 200).map((each) => ({ ...each, depth: 2 })),
      node(`${HOST}/api/zz-orders`, 2, { intents: 1, observations: 3 }),
    ]);
    const expected = [
      `- ${HOST} · no observations here, 3 below`,
      `- ${HOST}/api · no observations here, 3 below`,
      counted(`${HOST}/api`, 201, "3 observations"),
    ];
    const listing = structureListing(wide);
    expect(listing.lines).toEqual(expected);
    expect(listing.leftOut).toBe(201);
    // What the line counts is below the parent: the parent's own observations are on the
    // parent's own line, and not counted a second time.
    const own = tree([
      node(HOST, 0),
      node(`${HOST}/api`, 1, { observations: 2 }),
      ...unmapped(`${HOST}/api`, 200).map((each) => ({ ...each, depth: 2 })),
      node(`${HOST}/api/zz-orders`, 2, { observations: 3 }),
    ]);
    expect(structureListing(own).lines.slice(1)).toEqual([
      `- ${HOST}/api · 2 observations here, 5 with those below`,
      counted(`${HOST}/api`, 201, "3 observations"),
    ]);
    // The briefing prints one node of that level and counts the 200 others: 2 lines, which
    // fit. With 160 such nodes they do not, and the level is the same one line.
    const worked = tree([
      node(HOST, 0),
      node(`${HOST}/api`, 1),
      ...Array.from({ length: 160 }, (_, index) =>
        node(`${HOST}/api/r${String(index).padStart(3, "0")}`, 2, {
          observations: 1,
          intents: index === 159 ? 1 : 0,
        }),
      ),
    ]);
    const briefing = structureListing(worked, { briefing: true });
    expect(briefing.lines).toEqual([
      `- ${HOST} · no observations here, 160 below`,
      `- ${HOST}/api · no observations here, 160 below`,
      counted(`${HOST}/api`, 160, "160 observations"),
      "- … this section stops at 150 lines: 1 level that did not fit is one line above, with the read_surface call that lists it. A level is the nodes directly under one node; read_surface(path, depth 1) lists one whole, and its after continues a level longer than one answer.",
    ]);
    expect(briefing.leftOut).toBe(160);
  });

  test("read_surface started at one node: its level that does not fit is one line under it; a level of one node is never that line — the node is printed, with what is under it counted on its own line (ST3a review 1, F6)", () => {
    // read_surface(<host>/api) on a wide level, as the store hands it over: the node, what
    // is under it, each with what it has below it in the whole tree.
    const under = [
      { ...node(`${HOST}/api`, 1), intentsBelow: 1 },
      ...unmapped(`${HOST}/api`, 200).map((each) => ({ ...each, depth: 2 })),
    ];
    expect(structureLines(under)).toEqual([
      `- ${HOST}/api · no observations`,
      counted(`${HOST}/api`, 200),
    ]);
    // A chain that leaves no room below: 150 nodes one under another, and one more.
    const chain = Array.from({ length: STRUCTURE_MAX_LINES + 1 }, (_, index) =>
      node(`${HOST}${"/x".repeat(index)}`, index),
    );
    const listing = structureListing(tree(chain));
    expect(listing.lines).toHaveLength(STRUCTURE_MAX_LINES);
    // The 150th line is the 150th node, not a count of it; the one node under that has
    // no line left, and is counted there in the collapsed line's own words.
    expect(listing.lines.at(-1)).toBe(
      `- ${HOST}${"/x".repeat(149)} · no observations · … 1 node under ${HOST}${"/x".repeat(149)}, no observations below: read_surface(${HOST}${"/x".repeat(149)}, depth 1) lists it`,
    );
    expect(listing.leftOut).toBe(1);
    // No line of a listing counts a level of one node: that line is always the node's.
    expect(listing.lines.join("\n")).not.toMatch(/^- … 1 node under/mu);
  });

  test("a collapsed level counts the goal's observations on the nodes strictly below, each once — also one recorded on the node itself and under it (ST3a review 1, F1)", () => {
    // One observation recorded on /api and on a node under it: on-or-below is 1 and so
    // is strictly below. The difference of the two said "no observations … below".
    const under = [
      {
        ...node(`${HOST}/api`, 1, { observations: 1, observationsBelow: 1 }),
        observationsUnder: 1,
      },
      ...unmapped(`${HOST}/api`, 200).map((each) => ({ ...each, depth: 2 })),
    ];
    expect(structureLines(under)).toEqual([
      `- ${HOST}/api · 1 observation`,
      counted(`${HOST}/api`, 200, "1 observation"),
    ]);
  });

  /** `count` resources this goal tested one operation of, each with one it did not. */
  const worked = (count: number): SurfaceStructureNode[] => {
    const nodes: SurfaceStructureNode[] = [node(HOST, 0)];
    for (let index = 0; index < count; index += 1) {
      const resource = `${HOST}/r${String(index).padStart(3, "0")}`;
      nodes.push(
        node(resource, 1),
        node(`GET ${resource}`, 2, { observations: 1 }),
        node(`POST ${resource}`, 2),
      );
    }
    return nodes;
  };

  test("the briefing's section: the levels that fit are whole, each of the others is one line, and the closing line says how many and points at read_surface; at the cap exactly nothing is collapsed", () => {
    // 70 worked resources. The host's level is 70 lines and a line under each: 141 with
    // the host. A resource's level is its tested operation and the count of the other,
    // one line more than collapsed: nine of them fit.
    const listing = structureListing(tree(worked(70)), { briefing: true });
    expect(listing.lines).toHaveLength(STRUCTURE_MAX_LINES + 1);
    expect(listing.lines.slice(0, 7)).toEqual([
      `- ${HOST} · no observations here, 70 below`,
      `- ${HOST}/r000 · no observations here, 1 below`,
      `- GET ${HOST}/r000 · 1 observation`,
      `- … 1 more node under ${HOST}/r000, no observations`,
      `- ${HOST}/r001 · no observations here, 1 below`,
      `- GET ${HOST}/r001 · 1 observation`,
      `- … 1 more node under ${HOST}/r001, no observations`,
    ]);
    // The tenth resource on: its own line, and one line for its level of two.
    expect(listing.lines.slice(28, 32)).toEqual([
      `- ${HOST}/r009 · no observations here, 1 below`,
      counted(`${HOST}/r009`, 2, "1 observation"),
      `- ${HOST}/r010 · no observations here, 1 below`,
      counted(`${HOST}/r010`, 2, "1 observation"),
    ]);
    // Every resource has its line: the host's level is whole.
    expect(
      listing.lines.filter((line) => line.startsWith(`- ${HOST}/r`)),
    ).toHaveLength(70);
    expect(listing.leftOut).toBe(61);
    expect(listing.lines.at(-1)).toStartWith(
      "- … this section stops at 150 lines: 61 levels that did not fit are each one line above, with the read_surface call that lists it. ",
    );

    // 49 resources are 1 + 98 + 49 = 148 lines: all of it, and no closing line.
    const whole = structureListing(tree(worked(49)), { briefing: true });
    expect(whole.leftOut).toBe(0);
    expect(whole.lines).toHaveLength(148);
    expect(whole.lines.join("\n")).not.toContain("read_surface");
  });

  test("a level of nodes that all hold the goal's observations is collapsed too when it does not fit — no node of it is printed before another — and a second host after it keeps its lines, in both forms", () => {
    const nodes = tree([
      ...worked(160),
      node(LATE, 0),
      node(`${LATE}/cart`, 1, { intents: 1 }),
      node(`${LATE}/docs`, 1),
    ]);
    const briefing = structureListing(nodes, { briefing: true });
    expect(briefing.lines).toEqual([
      `- ${HOST} · no observations here, 160 below`,
      counted(HOST, 160, "160 observations"),
      `- ${LATE} · no observations`,
      `- ${LATE}/cart · no observations · 1 intent`,
      `- … 1 more node under ${LATE}, no observations`,
      "- … this section stops at 150 lines: 1 level that did not fit is one line above, with the read_surface call that lists it. A level is the nodes directly under one node; read_surface(path, depth 1) lists one whole, and its after continues a level longer than one answer.",
    ]);
    // The 160 resources and their 160 tested operations.
    expect(briefing.leftOut).toBe(320);

    // read_surface's form needs no closing line: the level's own line says it all.
    const listing = structureListing(nodes);
    expect(listing.lines).toEqual([
      `- ${HOST} · no observations here, 160 below`,
      counted(HOST, 160, "160 observations"),
      `- ${LATE} · no observations`,
      `- ${LATE}/cart · no observations · 1 intent`,
      `- ${LATE}/docs · no observations`,
    ]);
    expect(listing.leftOut).toBe(480);
  });

  test("the briefing counts a collapsed level by the nodes really under its parent, also where the printed ones are reached through nodes that only lead to them", () => {
    // Under /api: 100 resources, each a chain of two nodes that only lead to a tested
    // operation. The briefing prints the operations; the level is /api's 100 children.
    const nodes: SurfaceStructureNode[] = [
      node(HOST, 0),
      node(`${HOST}/api`, 1),
    ];
    for (let index = 0; index < 100; index += 1) {
      const resource = `${HOST}/api/r${String(index).padStart(3, "0")}`;
      nodes.push(
        node(resource, 2),
        node(`${resource}/{id}`, 3),
        node(`GET ${resource}/{id}`, 4, { observations: 1 }),
      );
    }
    nodes.push(node(`${HOST}/api/zzz`, 2));
    // 100 operations and the count of /api/zzz: 101 lines under /api, which fit.
    const fits = structureListing(tree(nodes), { briefing: true });
    expect(fits.lines).toHaveLength(1 + 1 + 100 + 1);
    expect(fits.leftOut).toBe(0);
    // 60 more such resources: 161 lines, which do not.
    for (let index = 100; index < 160; index += 1) {
      const resource = `${HOST}/api/s${String(index)}`;
      nodes.push(
        node(resource, 2),
        node(`${resource}/{id}`, 3),
        node(`GET ${resource}/{id}`, 4, { observations: 1 }),
      );
    }
    const collapsed = structureListing(tree(nodes), { briefing: true });
    expect(collapsed.lines.slice(0, 3)).toEqual([
      `- ${HOST} · no observations here, 160 below`,
      `- ${HOST}/api · no observations here, 160 below`,
      // 161 nodes directly under /api: what read_surface(…/api, depth 1) lists.
      counted(`${HOST}/api`, 161, "160 observations"),
    ]);
    expect(collapsed.lines).toHaveLength(4);
  });

  test("the hosts are listed whole (ST2 review 3, R1, left for v2): when a line under each does not fit either, the hosts are printed alone and the last line says nothing under them is listed", () => {
    const hosts = (count: number) =>
      Array.from({ length: count }, (_, index) => {
        const host = `h${String(index).padStart(3, "0")}.test:80`;
        return [
          node(host, 0),
          node(`${host}/api`, 1),
          node(`GET ${host}/api`, 2),
        ];
      }).flat();
    for (const briefing of [false, true]) {
      // 400 hosts: 401 lines, as before this slice.
      const many = structureListing(tree(hosts(400)), { briefing });
      expect(many.lines).toHaveLength(401);
      expect(many.lines[399]).toBe("- h399.test:80 · no observations");
      expect(many.lines.at(-1)).toBe(
        `- … nothing under these hosts is listed or counted: ${briefing ? "this section" : "a listing"} has room for 150 lines, and its hosts leave none for a line under each. read_surface(host, depth 1) lists the nodes directly under one host.`,
      );
      expect(many.leftOut).toBe(briefing ? 0 : 800);
    }
    // 75 hosts with a line under each are 150 lines. The line under a host is its one
    // node, not a count of it (ST3a review 1, F6), with the node's own level counted on it.
    const some = structureListing(tree(hosts(75)));
    expect(some.lines).toHaveLength(150);
    expect(some.lines.slice(0, 2)).toEqual([
      "- h000.test:80 · no observations",
      "- h000.test:80/api · no observations · … 1 node under h000.test:80/api, no observations below: read_surface(h000.test:80/api, depth 1) lists it",
    ]);
    expect(some.leftOut).toBe(75);
    expect(some.lines.join("\n")).not.toContain("nothing under these hosts");
    // The hosts alone, as `depth 0` lists them: nothing under them was asked for, so
    // past the cap no line says anything was left out (ST3a review 1, F3).
    const alone = structureListing(
      tree(hosts(151).filter((each) => each.depth === 0)),
    );
    expect(alone.lines).toHaveLength(151);
    expect(alone.lines.at(-1)).toBe("- h150.test:80 · no observations");
    expect(alone.leftOut).toBe(0);
    // 76 are 152: the hosts alone.
    expect(structureListing(tree(hosts(76))).lines).toHaveLength(77);
  });
});

describe("one level, a page at a time: read_surface(path, depth 1, after) (surface tree ST3a)", () => {
  const MUTATION = `POST ${HOST}/graphql graphql:Mutation`;
  /** A GraphQL Mutation type with `count` fields, as the store hands one level over. */
  const level = (
    count: number,
    observed: readonly number[] = [],
  ): readonly SurfaceStructureNode[] => [
    {
      ...node(MUTATION, 3),
      observationsBelow: observed.length,
    },
    ...Array.from({ length: count }, (_, index) =>
      node(`${MUTATION}.field${String(index).padStart(3, "0")}`, 4, {
        observations: observed.includes(index) ? 1 : 0,
      }),
    ),
  ];
  const field = (index: number) =>
    `${MUTATION}.field${String(index).padStart(3, "0")}`;

  test("a level 400 wide is three pages in plain tree order: the first starts with the node's own line, the others list only what is under it, each names the next, and together they are every node once", () => {
    // Observations far down the level: they do not come first.
    const wide = level(400, [390, 399]);
    const first = structurePage(wide);
    expect(first.levelTotal).toBe(400);
    expect(first.returned).toBe(149);
    expect(first.leftOut).toBe(251);
    expect(first.nextAfter).toBe(field(148));
    expect(first.lines).toHaveLength(STRUCTURE_MAX_LINES + 1);
    expect(first.lines[0]).toBe(
      `- ${MUTATION} · no observations here, 2 below`,
    );
    expect(first.lines[1]).toBe(`- ${field(0)} · no observations`);
    expect(first.lines[149]).toBe(`- ${field(148)} · no observations`);
    expect(first.lines.at(-1)).toBe(
      `- … 251 more nodes under ${MUTATION} after this page: call read_surface again with the same path and depth 1, and after set to the last path above (next_after)`,
    );

    const second = structurePage(wide, first.nextAfter ?? undefined);
    expect(second.returned).toBe(150);
    expect(second.leftOut).toBe(101);
    expect(second.nextAfter).toBe(field(298));
    // No line of the node itself, and none of the first page's.
    expect(second.lines[0]).toBe(`- ${field(149)} · no observations`);
    expect(second.lines).toHaveLength(STRUCTURE_MAX_LINES + 1);

    const third = structurePage(wide, second.nextAfter ?? undefined);
    expect(third.returned).toBe(101);
    expect(third.leftOut).toBe(0);
    expect(third.nextAfter).toBeNull();
    expect(third.lines).toHaveLength(101);
    expect(third.lines.at(-1)).toBe(`- ${field(399)} · 1 observation`);
    expect(third.lines.at(-10)).toBe(`- ${field(390)} · 1 observation`);

    const listed = [first, second, third].flatMap((page) =>
      page.lines.filter((line) => line.includes(".field")),
    );
    expect(listed).toHaveLength(400);
    expect(new Set(listed).size).toBe(400);
    expect(first.returned + second.returned + third.returned).toBe(
      first.levelTotal,
    );
  });

  test("after is compared as a string, not looked up: a path that is no node any more continues the listing where it stood, and one past the end says there is nothing after it", () => {
    const wide = level(400);
    // Merged away since the page before: no such node, and the page starts after it.
    const gone = structurePage(wide, `${field(148)}-old`);
    expect(gone.lines[0]).toBe(`- ${field(149)} · no observations`);
    expect(gone.returned).toBe(150);
    // Its own path exactly: the node itself is not listed again.
    expect(structurePage(wide, field(398)).lines).toEqual([
      `- ${field(399)} · no observations`,
    ]);
    const past = structurePage(wide, `${MUTATION}.zzz`);
    expect(past.returned).toBe(0);
    expect(past.nextAfter).toBeNull();
    expect(past.lines).toEqual([
      `- … none of the 400 nodes under ${MUTATION} comes after that path: leave after out to list them from the first`,
    ]);
  });

  test("a level that fits is one page with no next; a node with nothing under it is its own line", () => {
    const small = structurePage(level(8));
    expect(small.lines).toHaveLength(9);
    expect(small.levelTotal).toBe(8);
    expect(small.returned).toBe(8);
    expect(small.nextAfter).toBeNull();
    expect(small.leftOut).toBe(0);
    // Exactly a page: the node and 149.
    const exact = structurePage(level(149));
    expect(exact.lines).toHaveLength(STRUCTURE_MAX_LINES);
    expect(exact.nextAfter).toBeNull();
    const leaf = structurePage(level(0));
    expect(leaf.lines).toEqual([`- ${MUTATION} · no observations`]);
    expect(leaf.levelTotal).toBe(0);
    expect(structurePage(level(0), field(1)).lines).toEqual([
      `- … no node is under ${MUTATION}`,
    ]);
  });
});
