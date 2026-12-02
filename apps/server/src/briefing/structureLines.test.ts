import { describe, expect, test } from "bun:test";

import type { SurfaceStructureNode } from "@bit/contracts";

import { STRUCTURE_MAX_LINES, structureLines } from "./goalBriefing";

/**
 * The API structure's two forms (ST2 review 1, L1), on hand-made trees: no store, because
 * what is asserted is which lines a given tree prints.
 */

const HOST = "shop.test:8080";

/** One node; `level` is not read by the renderer. */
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
});

/**
 * A tree this goal knows a corner of: one tested operation three levels down, an intent on
 * a sibling path, and two subtrees another goal mapped.
 */
const MIXED: readonly SurfaceStructureNode[] = [
  node(HOST, 0, { observationsBelow: 2 }),
  node(`${HOST}/admin`, 1),
  node(`${HOST}/admin/users`, 2),
  node(`GET ${HOST}/admin/users`, 3),
  node(`${HOST}/api`, 1, { observationsBelow: 2 }),
  node(`${HOST}/api/cart`, 2, { intents: 1 }),
  node(`POST ${HOST}/api/cart`, 3),
  node(`${HOST}/api/orders`, 2, { observationsBelow: 2 }),
  node(`${HOST}/api/orders/{id}`, 3, { observationsBelow: 2 }),
  node(`GET ${HOST}/api/orders/{id}`, 4, { observations: 2 }),
  node(`${HOST}/api/reports`, 2),
  node(`GET ${HOST}/api/reports`, 3),
  node(`${HOST}/static`, 1),
];

describe("the API structure's lines (surface tree ST2)", () => {
  test("read_surface's form prints every node", () => {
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
    expect(structureLines(mapped, { briefing: true })).toEqual([
      `- ${HOST} · no observations`,
      `- … 3600 more nodes under ${HOST}, no observations of this goal`,
      `- other.test · no observations`,
    ]);
    expect(structureLines(mapped)).toHaveLength(3602);
  });

  test("the briefing's form stops at 150 lines, and its last line says how many were left out and names read_surface", () => {
    const tested = (count: number): SurfaceStructureNode[] => [
      node(HOST, 0, { observationsBelow: count }),
      ...Array.from({ length: count }, (_, index) =>
        node(`GET ${HOST}/item-${String(index).padStart(3, "0")}`, 1, {
          observations: 1,
        }),
      ),
    ];
    // The host and 149 nodes: exactly the cap, nothing cut.
    const full = structureLines(tested(STRUCTURE_MAX_LINES - 1), {
      briefing: true,
    });
    expect(full).toHaveLength(STRUCTURE_MAX_LINES);
    expect(full.join("\n")).not.toContain("left out");

    // The host and 200: 201 lines, of which the first 150 and one that counts the rest.
    const cut = structureLines(tested(200), { briefing: true });
    expect(cut).toHaveLength(STRUCTURE_MAX_LINES + 1);
    expect(cut[0]).toBe(`- ${HOST} · no observations here, 200 below`);
    expect(cut[STRUCTURE_MAX_LINES - 1]).toBe(
      `- GET ${HOST}/item-148 · 1 observation`,
    );
    expect(cut.at(-1)).toBe(
      "- … 51 more lines left out: this section stops at 150. read_surface(path, depth) lists any part of the tree.",
    );
    // read_surface's own form is not cut.
    expect(structureLines(tested(200))).toHaveLength(201);
  });

  test("an empty tree says so in either form", () => {
    expect(structureLines([], { briefing: true })).toEqual(structureLines([]));
    expect(structureLines([])[0]).toContain("nothing is recorded");
  });
});
