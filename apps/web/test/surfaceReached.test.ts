/** What was reached through a host, as rows: order, levels, the filter and the labels. */
import { describe, expect, test } from "bun:test";

import type { ScopeView } from "@bit/contracts";

import { buildGraph, matchesOf, rowsOf } from "../src/lib/surfaceGraph";
import {
  buildReached,
  headingIdOf,
  reachedMatches,
  reachedOn,
  rowWaysIn,
  toggleReached,
  wayInText,
} from "../src/lib/surfaceReached";
import { emptyScope } from "./fakeServer";
import {
  LAB,
  REACHED,
  REACHED_TREE,
  USERS,
  thing,
  viewOf,
  way,
} from "./reachedFixtures";

const GRAPH = buildGraph(REACHED_TREE, {
  goal: undefined,
  counts: new Map(),
  scope: undefined,
  constraintPaths: new Set(),
  assets: undefined,
});
const built = (contexts = REACHED, scope?: ScopeView) =>
  buildReached(viewOf("goal_1", contexts), GRAPH, scope);
const HOSTS_OPEN = new Set(["n_lab", "n_shop"]);
const rows = (
  query = "",
  expanded: ReadonlySet<string> = HOSTS_OPEN,
  contexts = REACHED,
) => {
  const reached = built(contexts);
  return rowsOf(
    GRAPH,
    expanded,
    matchesOf(GRAPH, query, undefined, undefined),
    reached,
    reachedMatches(reached, query),
  );
};
const line = (row: ReturnType<typeof rows>[number]): string =>
  `${"  ".repeat(row.depth)}${
    row.kind === "heading"
      ? `[${row.behind} ${String(row.count)}]`
      : row.kind === "reached"
        ? row.thing.view.name
        : row.id
  }`;

describe("the rows", () => {
  test("after a host's endpoints, under a heading; a service's own start closed", () => {
    expect(rows().map(line)).toEqual([
      "n_lab",
      "  n_previews",
      "  n_out",
      "  n_users",
      "  [host 3]",
      "    print room",
      "      [service 1]",
      "    backend",
      "    app files",
      "n_shop",
      "  n_status",
      "  [host 3]",
      "    status board",
      "    mail relay",
      "    image store",
    ]);
  });

  test("a heading opened, one closed, a host closed", () => {
    const open = new Set(["n_lab", headingIdOf("ctx_print")]);
    expect(rows("", open).map(line).slice(5, 9)).toEqual([
      "    print room",
      "      [service 1]",
      "        database",
      "    backend",
    ]);
    // A host's heading starts open: named among the open ids, it is closed.
    const closed = new Set(["n_lab", headingIdOf("n_lab")]);
    expect(rows("", closed).map(line).slice(4)).toEqual([
      "  [host 3]",
      "n_shop",
    ]);
  });

  test("none at all leaves the tree as it is", () => {
    expect(rows("", HOSTS_OPEN, [])).toEqual(
      rowsOf(GRAPH, HOSTS_OPEN, undefined),
    );
  });

  test("three levels, and a chain that names itself or an unknown host is left out", () => {
    const deep = built([
      thing("a", "one"),
      thing("b", "two", { behind: { contextId: "a" } }),
      thing("c", "three", { behind: { contextId: "b" } }),
      thing("x", "circle", { behind: { contextId: "y" } }),
      thing("y", "circle", { behind: { contextId: "x" } }),
      thing("z", "nowhere", { behind: { path: "gone.example:443" } }),
    ]);
    expect(
      [...deep.byId.values()].map((each) => [each.id, each.level]),
    ).toEqual([
      ["a", 1],
      ["b", 2],
      ["c", 3],
    ]);
    expect(deep.byId.get("c")?.hostId).toBe("n_lab");
  });
});

describe("the filter", () => {
  test("the chip's token leaves only what was reached, every level shown", () => {
    expect(rows("has:reached", new Set()).map(line)).toEqual([
      "n_lab",
      "  [host 3]",
      "    print room",
      "      [service 1]",
      "        database",
      "    backend",
      "    app files",
      "n_shop",
      "  [host 3]",
      "    status board",
      "    mail relay",
      "    image store",
    ]);
    expect(reachedOn("host:lab has:reached")).toBe(true);
    expect(toggleReached("host:lab has:reached")).toBe("host:lab");
    expect(toggleReached("host:lab")).toBe("host:lab has:reached");
  });

  test("a filter for nodes or assets leaves them out, beside their chip too", () => {
    for (const query of [
      "has:question",
      "has:untouched",
      "method:GET",
      "kind:cookie",
      "scope:in",
      "has:reached method:GET",
      "print has:observations",
    ])
      expect(
        rows(query).flatMap((row) => (row.kind === "node" ? [] : [row.id])),
      ).toEqual([]);
  });

  test("text finds one by its name, its address or a way in, and keeps its host", () => {
    expect(rows("backend").map(line)).toEqual([
      "n_lab",
      "  [host 1]",
      "    backend",
    ]);
    expect(rows("5432").map(line)).toEqual([
      "n_lab",
      "  [host 1]",
      "    print room",
      "      [service 1]",
      "        database",
    ]);
    expect(rows("/api/previews").map(line)).toEqual([
      "n_lab",
      "  n_previews",
      "  [host 1]",
      "    print room",
    ]);
    const host = rows("backend")[0];
    expect(host?.kind === "node" && [host.role, host.open]).toEqual([
      "context",
      true,
    ]);
  });

  test.each(["question", "intent", "observation", "nothing"])(
    "has:%s hides them",
    (has) => {
      expect(reachedMatches(built(), `has:${has}`)?.size).toBe(0);
    },
  );
});

describe("the words", () => {
  test("a way in is said without its host", () => {
    expect(wayInText(USERS)).toBe("GET /api/users/{id}");
    expect(wayInText(LAB)).toBe(LAB);
    expect(wayInText(`POST ${LAB}/graphql graphql:Query.order`)).toBe(
      "POST /graphql graphql:Query.order",
    );
  });

  test("a row names two ways in and counts the rest; a service in front is none", () => {
    const paths = Array.from(
      { length: 20 },
      (_, at) => `GET ${LAB}/${String(at)}`,
    );
    const many = built([
      thing("a", "one", { waysIn: paths.map((path) => way(path, { path })) }),
      thing("b", "two", {
        behind: { contextId: "a" },
        waysIn: [way("r", { contextId: "a" })],
      }),
    ]);
    const ways = rowWaysIn(many.byId.get("a")!);
    expect([ways.named, ways.more.length]).toEqual([paths.slice(0, 2), 18]);
    expect(rowWaysIn(many.byId.get("b")!).named).toEqual([]);
  });

  test("the operator's scope labels an address, and never a loopback one", () => {
    const entry = (value: string, effect: "in" | "out") => ({
      entryId: value,
      effect,
      kind: "host" as const,
      value,
      source: "operator" as const,
      note: null,
      createdAt: 0,
    });
    const scope = emptyScope({
      entries: [
        entry("10.0.0.12", "in"),
        entry("10.0.0.25", "out"),
        entry("127.0.0.1", "out"),
      ],
    });
    const labels = [...built(REACHED, scope).byId.values()].map((each) => [
      each.view.name,
      each.scope,
    ]);
    expect(labels).toEqual([
      ["print room", undefined],
      ["database", undefined],
      ["backend", undefined],
      ["app files", undefined],
      ["status board", "in"],
      ["mail relay", "out"],
      ["image store", undefined],
    ]);
  });
});
