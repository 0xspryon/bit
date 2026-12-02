import { describe, expect, test } from "bun:test";

import type { SurfaceStructureNode } from "@bit/contracts";

import {
  STRUCTURE_MAX_LINES,
  structureLines,
  structureListing,
} from "./goalBriefing";

/**
 * The API structure's two forms (ST2 review 1, L1), on hand-made trees: no store, because
 * what is asserted is which lines a given tree prints.
 */

const HOST = "shop.test:8080";

/** One node; `level` is not read by the renderer. `intentsBelow` is filled by {@link tree}. */
const node = (
  path: string,
  depth: number,
  counts: Partial<
    Pick<SurfaceStructureNode, "observations" | "observationsBelow" | "intents">
  > = {},
): SurfaceStructureNode => ({
  path,
  depth,
  level: depth === 0 ? "host" : "namespace",
  observations: counts.observations ?? 0,
  observationsBelow: counts.observationsBelow ?? counts.observations ?? 0,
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

  test("the briefing's form prints the hosts, the nodes the goal has an observation or an unfinished intent on and the nodes above them, and counts every other subtree in one line under its parent", () => {
    expect(structureLines(MIXED, { briefing: true })).toEqual([
      `- ${HOST} · no observations here, 2 below`,
      // /api has two printed children, so it does not only lead somewhere.
      `- ${HOST}/api · no observations here, 2 below`,
      // Named by an intent: printed, and what is under it is counted.
      `- ${HOST}/api/cart · no observations · 1 intent`,
      `- … 1 more node under ${HOST}/api/cart, no observations of this goal`,
      // /api/orders and /api/orders/{id} only lead to the operation: left out.
      `- GET ${HOST}/api/orders/{id} · 2 observations`,
      // /api/reports and its operation, after everything printed under /api.
      `- … 2 more nodes under ${HOST}/api, no observations of this goal`,
      // /admin with its two, and /static: one line for the host, last.
      `- … 4 more nodes under ${HOST}, no observations of this goal`,
    ]);
  });

  test("a target another goal mapped is one line a host and one count under it", () => {
    const mapped: SurfaceStructureNode[] = [node(HOST, 0)];
    for (let index = 0; index < 1200; index += 1) {
      mapped.push(node(`${HOST}/p${String(index)}`, 1));
      mapped.push(node(`${HOST}/p${String(index)}/x`, 2));
      mapped.push(node(`GET ${HOST}/p${String(index)}/x`, 3));
    }
    mapped.push(node("other.test", 0));
    expect(structureLines(tree(mapped), { briefing: true })).toEqual([
      `- ${HOST} · no observations`,
      `- … 3600 more nodes under ${HOST}, no observations of this goal`,
      `- other.test · no observations`,
    ]);
    // read_surface's own form stops too: 150 lines of the 3,602 and the line for the rest.
    expect(structureLines(tree(mapped))).toHaveLength(STRUCTURE_MAX_LINES + 1);
  });

  test("read_surface's form stops at 150 lines: the first of the tree, and a last line that says how many nodes were left out and to narrow with path and depth (ST2 review 2, F2)", () => {
    // The host and 149 nodes: exactly the cap, nothing cut.
    const full = structureListing(
      tree([node(HOST, 0), ...unmapped(HOST, STRUCTURE_MAX_LINES - 1)]),
    );
    expect(full.lines).toHaveLength(STRUCTURE_MAX_LINES);
    expect(full.leftOut).toBe(0);
    expect(full.lines.join("\n")).not.toContain("left out");

    // The host and 3,600: the host, the first 149 in tree order, and the line for the rest.
    const cut = structureListing(
      tree([node(HOST, 0), ...unmapped(HOST, 3600)]),
    );
    expect(cut.leftOut).toBe(3600 - (STRUCTURE_MAX_LINES - 1));
    expect(cut.lines).toHaveLength(STRUCTURE_MAX_LINES + 1);
    expect(cut.lines[0]).toBe(`- ${HOST} · no observations`);
    expect(cut.lines[STRUCTURE_MAX_LINES - 1]).toBe(
      `- GET ${HOST}/item-148 · no observations`,
    );
    expect(cut.lines.at(-1)).toBe(
      "- … 3451 more nodes left out: a listing stops at 150 lines. It keeps the hosts and the nodes an unfinished intent names, with the nodes above them; then the nodes with this goal's observations; then the others, each in tree order. Narrow it with path and depth: read_surface(path, depth 1) lists what is directly under one node.",
    );
    // One node left out is one node, in the singular.
    expect(
      structureListing(
        tree([node(HOST, 0), ...unmapped(HOST, STRUCTURE_MAX_LINES)]),
      ).lines.at(-1),
    ).toStartWith("- … 1 more node left out: ");
  });

  /**
   * A tree whose first 300 lines are nothing of this goal's, and whose own things all come
   * after them: a second host, a node an unfinished intent names, a node holding an
   * observation, and the nodes above the last two.
   */
  const LATE = "zz-late.test:80";
  const PAST_THE_CUT = tree([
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

  test("read_surface's cut keeps a host, an unfinished intent's node and a node holding the goal's observations, with the nodes above them, wherever they are in the tree; it drops the others, from where its room ends (ST2 review 2, F3)", () => {
    // Before the fix the cut was the first 150 lines: none of these was in it.
    const listing = structureListing(PAST_THE_CUT);
    const always = [
      // A host, past the cut.
      `- ${LATE} · no observations here, 2 below`,
      // The nodes above the intent's, and the intent's own.
      `- ${LATE}/api · no observations here, 2 below`,
      `- ${LATE}/api/cart · no observations`,
      `- POST ${LATE}/api/cart · no observations · 1 intent`,
      // The node above the observations', and the node that holds them.
      `- ${LATE}/api/orders · no observations here, 2 below`,
      `- GET ${LATE}/api/orders · 2 observations`,
    ];
    for (const line of always) expect(listing.lines).toContain(line);
    // The first host, and the others in tree order as far as the room goes: 150 lines less
    // the seven that are always printed (the first host is one of them).
    expect(listing.lines[0]).toBe(`- ${HOST} · no observations`);
    expect(listing.lines.slice(1, 144)).toEqual(
      unmapped(HOST, 143).map((each) => `- ${each.path} · no observations`),
    );
    expect(listing.lines.slice(144, 150)).toEqual(always);
    // What the goal has nothing on is what went: the rest of the first host's, and the
    // two nodes of the second host's that lead to nothing of this goal's.
    expect(listing.lines.join("\n")).not.toContain(`${LATE}/static`);
    expect(listing.leftOut).toBe(300 - 143 + 2);
    expect(listing.lines).toHaveLength(STRUCTURE_MAX_LINES + 1);
    expect(listing.lines.at(-1)).toStartWith("- … 159 more nodes left out: ");
  });

  test("read_surface's cut keeps a node that leads to an intent's which depth left out of the listing, and the node the listing starts from", () => {
    // read_surface(<host>/api, depth 1) on a wide level: the store hands over the node and
    // what is directly under it, each with what it has below it in the whole tree.
    const under = [
      { ...node(`${HOST}/api`, 1), intentsBelow: 1 },
      ...unmapped(`${HOST}/api`, 200).map((each) => ({ ...each, depth: 2 })),
      // The intent's own node is two levels further down, not in this listing.
      { ...node(`${HOST}/api/zz-orders`, 2), intentsBelow: 1 },
    ];
    const listing = structureListing(under);
    expect(listing.lines[0]).toBe(`- ${HOST}/api · no observations`);
    expect(listing.lines).toContain(
      `- ${HOST}/api/zz-orders · no observations`,
    );
    expect(listing.lines).toHaveLength(STRUCTURE_MAX_LINES + 1);
    expect(listing.leftOut).toBe(202 - STRUCTURE_MAX_LINES);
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

  test("when the nodes holding the goal's observations alone do not fit, the cut drops them last and from the end of the tree, never a host or an unfinished intent's node — in both forms, with a last line that says how many of each went (ST2 review 2, F3)", () => {
    // 160 worked resources, then a second host with an intent on one node of it: per
    // resource a line above the operation, the operation's own, and in the briefing a
    // count line.
    const nodes = tree([
      ...worked(160),
      node(LATE, 0),
      node(`${LATE}/cart`, 1, { intents: 1 }),
      node(`${LATE}/docs`, 1),
    ]);
    const briefing = structureListing(nodes, { briefing: true });
    // Three lines are always printed: the two hosts and the intent's node. The other 147
    // go to the worked nodes from the top of the tree: 73 resources and the line above
    // the 74th's operation.
    expect(briefing.lines).toHaveLength(STRUCTURE_MAX_LINES + 1);
    expect(briefing.lines[0]).toBe(
      `- ${HOST} · no observations here, 160 below`,
    );
    expect(briefing.lines.slice(1, 148)).toEqual(
      worked(160)
        .slice(1)
        .filter((each) => !each.path.startsWith("POST "))
        .slice(0, 147)
        .map((each) =>
          each.path.startsWith("GET ")
            ? `- ${each.path} · 1 observation`
            : `- ${each.path} · no observations here, 1 below`,
        ),
    );
    expect(briefing.lines[147]).toBe(
      `- ${HOST}/r073 · no observations here, 1 below`,
    );
    // Past the cut in tree order, and printed: the second host and the intent's node.
    expect(briefing.lines.slice(148, 150)).toEqual([
      `- ${LATE} · no observations`,
      `- ${LATE}/cart · no observations · 1 intent`,
    ]);
    expect(briefing.lines.slice(0, -1).join("\n")).not.toContain("more node");
    // 173 worked lines and the 161 count lines.
    expect(briefing.leftOut).toBe(173 + 161);
    expect(briefing.lines.at(-1)).toBe(
      "- … 334 more lines left out, 173 of them nodes with this goal's observations on or under them: this section stops at 150 lines. It keeps the hosts and the nodes an unfinished intent names, with the nodes above them; then the nodes with this goal's observations; then the lines that count other nodes, each in tree order. read_surface(path, depth) lists any part of the tree.",
    );

    // read_surface's form: the same three, the same 147, and none of the 162 other nodes.
    const listing = structureListing(nodes);
    expect(listing.lines.slice(0, 150)).toEqual(briefing.lines.slice(0, 150));
    expect(listing.leftOut).toBe(173 + 160 + 1);
    expect(listing.lines.at(-1)).toBe(
      "- … 334 more nodes left out, 173 of them with this goal's observations on or under them: a listing stops at 150 lines. It keeps the hosts and the nodes an unfinished intent names, with the nodes above them; then the nodes with this goal's observations; then the others, each in tree order. Narrow it with path and depth: read_surface(path, depth 1) lists what is directly under one node.",
    );
  });

  test("more hosts and intent nodes than the cap are all printed, and nothing else is", () => {
    const hosts = Array.from({ length: 160 }, (_, index) =>
      node(`h${String(index).padStart(3, "0")}.test:80`, 0),
    );
    const listing = structureListing(
      tree([...worked(3), ...hosts.flatMap((host) => [host])]),
    );
    expect(listing.lines).toHaveLength(161 + 1);
    expect(listing.leftOut).toBe(9);
    expect(listing.lines.at(-1)).toStartWith(
      "- … 9 more nodes left out, 6 of them with this goal's observations on or under them: ",
    );
  });

  test("the briefing's cut prints every node holding the goal's observations when they fit, and gives the room that is left to the count lines in tree order", () => {
    // 70 worked resources: the host, 140 lines of worked nodes, and 70 count lines of
    // which nine fit under the cap.
    const listing = structureListing(tree(worked(70)), { briefing: true });
    expect(listing.lines).toHaveLength(STRUCTURE_MAX_LINES + 1);
    expect(listing.leftOut).toBe(61);
    expect(listing.lines.at(-1)).toStartWith(
      "- … 61 more lines left out: this section stops at 150 lines. ",
    );
    const counts = listing.lines.filter((line) => line.includes("more node"));
    expect(counts).toHaveLength(9);
    expect(counts[0]).toBe(
      `- … 1 more node under ${HOST}/r000, no observations of this goal`,
    );
    expect(counts[8]).toBe(
      `- … 1 more node under ${HOST}/r008, no observations of this goal`,
    );
    // Every worked operation is printed, the last one too.
    expect(listing.lines).toContain(`- GET ${HOST}/r069 · 1 observation`);

    // At the cap exactly nothing is cut: 49 resources are 1 + 98 + 49 = 148 lines.
    const whole = structureListing(tree(worked(49)), { briefing: true });
    expect(whole.leftOut).toBe(0);
    expect(whole.lines).toHaveLength(148);
  });

  test("an empty tree says so in either form", () => {
    expect(structureLines([], { briefing: true })).toEqual(structureLines([]));
    expect(structureLines([])[0]).toContain("nothing is recorded");
  });
});
