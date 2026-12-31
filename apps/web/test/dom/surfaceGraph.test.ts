/**
 * The Surface graph page (SGP), mounted against a real `App` over the hand-written control
 * plane: which numbers a row shows in each view, the filter, the sheet in each view, the
 * page's place in the URL, and its empty, loading and failed states. Asserted on strings,
 * never on nodes.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  ASSET_LABEL_REACH,
  GoalNotFound,
  HOST_LABEL_REACH,
  INCONCLUSIVE_REASON_LABELS,
  INCONCLUSIVE_REASON_MEANINGS,
  ScopeRefused,
  SURFACE_MERGED_HEADLINE,
  SurfaceChangeRefused,
  TargetUnavailable,
  type AssetObservationView,
  type AssetView,
  type ConstraintView,
  type ScopeLabelDraft,
  type ScopeState,
  type ScopeView,
  type SurfaceNodeCounts,
  type SurfaceNodeView,
  type SurfaceStructureNode,
  type TargetCounts,
} from "@bit/contracts";

import { App, ASSETS_REFRESH_MS } from "../../src/lib/app.svelte";
import Sidebar from "../../src/lib/components/Sidebar.svelte";
import { navItems } from "../../src/lib/mock";
import { applyPlace, parsePath, pathOf, placeOf } from "../../src/lib/place";
import { WHOLE_TARGET } from "../../src/lib/surfaceGraph";
import SurfaceGraph from "../../src/lib/screens/SurfaceGraph.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  assetView,
  emptyScope,
  goalView,
  liveCursor,
  liveItem,
  ok,
  refused,
  targetSummary,
  targetView,
} from "../fakeServer";

import {
  click,
  clickOn,
  focused,
  mountInto,
  press,
  settle,
  type Mounted,
} from "./dom";

const AT = 1_795_000_000_000;

const HOST = "shop.test:8080";
const API = `${HOST}/api`;
const ORDER = `GET ${HOST}/api/orders/{id}`;
const COOKIE = `${ORDER} cookie: session`;
const GQL = `POST ${HOST}/graphql`;
const GQL_TYPE = `${GQL} graphql:Query`;
const GQL_FIELD = `${GQL} graphql:Query.order`;
const ADMIN = "admin.shop.test:443";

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

/**
 * The whole target's tree. The order's numbers differ from either goal's (4 observations
 * against goal 1's 2), so a row that read the wrong tree says so.
 */
const TREE: SurfaceNodeView[] = [
  node("n_host", null, {
    path: HOST,
    key: HOST,
    level: "host",
    assets: 1,
    assetsBelow: 6,
    observationsBelow: 6,
  }),
  node("n_api", "n_host", {
    path: API,
    key: "api",
    level: "namespace",
    protocol: "rest",
    depth: 1,
    assetsBelow: 2,
    observationsBelow: 5,
  }),
  node("n_order", "n_api", {
    path: ORDER,
    key: "GET",
    level: "operation",
    protocol: "rest",
    depth: 2,
    assets: 1,
    assetsBelow: 2,
    observations: 4,
    observationsBelow: 5,
  }),
  node("n_cookie", "n_order", {
    path: COOKIE,
    key: "cookie: session",
    level: "member",
    depth: 3,
    assets: 1,
    assetsBelow: 1,
    observations: 1,
    observationsBelow: 1,
  }),
  node("n_gql", "n_host", {
    path: GQL,
    key: "POST",
    level: "transport",
    protocol: "rest",
    depth: 1,
    assets: 1,
    assetsBelow: 3,
    observationsBelow: 1,
  }),
  node("n_gql_type", "n_gql", {
    path: GQL_TYPE,
    key: "Query",
    level: "namespace",
    protocol: "graphql",
    depth: 2,
    assets: 1,
    assetsBelow: 2,
    observationsBelow: 1,
  }),
  node("n_gql_field", "n_gql_type", {
    path: GQL_FIELD,
    key: "order",
    level: "operation",
    protocol: "graphql",
    depth: 3,
    assets: 1,
    assetsBelow: 1,
    observations: 1,
    observationsBelow: 1,
  }),
  node("n_admin", null, {
    path: ADMIN,
    key: ADMIN,
    level: "host",
    assets: 1,
    assetsBelow: 1,
  }),
];

const line = (
  path: string,
  level: SurfaceStructureNode["level"],
  over: Partial<SurfaceStructureNode> = {},
): SurfaceStructureNode => ({
  path,
  depth: 0,
  level,
  observations: 0,
  observationsBelow: 0,
  observationsUnder: 0,
  questions: 0,
  openQuestions: 0,
  intents: 0,
  intentsBelow: 0,
  ...over,
});

/** Goal 1's tree: the order holds an open question, an intent and two observations. */
const GOAL_1: SurfaceStructureNode[] = [
  line(HOST, "host", {
    observationsBelow: 3,
    observationsUnder: 3,
    intentsBelow: 1,
  }),
  line(API, "namespace", {
    observationsBelow: 3,
    observationsUnder: 3,
    intentsBelow: 1,
  }),
  line(ORDER, "operation", {
    observations: 2,
    observationsBelow: 3,
    observationsUnder: 1,
    questions: 1,
    openQuestions: 1,
    intents: 1,
    intentsBelow: 1,
  }),
  line(COOKIE, "member", { observations: 1, observationsBelow: 1 }),
  line(GQL, "transport"),
  line(GQL_TYPE, "namespace"),
  line(GQL_FIELD, "operation"),
  line(ADMIN, "host"),
];

/** One node's counts: own and on-or-below, for positives, questions and intents. */
const counted = (
  path: string,
  pos: readonly [number, number] = [0, 0],
  q: readonly [number, number] = [0, 0],
  int: readonly [number, number] = [0, 0],
): SurfaceNodeCounts => ({
  path,
  positives: pos[0],
  positivesBelow: pos[1],
  openQuestions: q[0],
  openQuestionsBelow: q[1],
  intents: int[0],
  intentsBelow: int[1],
});

/** Every goal's together: other figures than either goal's, so a wrong read shows. */
const WHOLE_COUNTS = [
  counted(HOST, [0, 5], [0, 3], [0, 2]),
  counted(API, [0, 4], [0, 2], [0, 2]),
  counted(ORDER, [3, 4], [2, 2], [2, 2]),
  counted(COOKIE, [1, 1]),
  counted(GQL, [0, 1], [0, 1]),
  counted(GQL_TYPE, [0, 1], [0, 1]),
  counted(GQL_FIELD, [1, 1], [1, 1]),
  counted(ADMIN),
];
/** One goal's: `positives` on the order, one more on its cookie. */
const goalCounts = (positives: number, questions: number, intents: number) => [
  counted(HOST, [0, positives + 1], [0, questions], [0, intents]),
  counted(API, [0, positives + 1], [0, questions], [0, intents]),
  counted(
    ORDER,
    [positives, positives + 1],
    [questions, questions],
    [intents, intents],
  ),
  counted(COOKIE, [1, 1]),
  counted(GQL),
  counted(GQL_TYPE),
  counted(GQL_FIELD),
  counted(ADMIN),
];
const NOTHING_COUNTED = { counts: [], unplacedPositives: 0 };

const constraint = (
  id: string,
  nodePath: string,
  over: Partial<ConstraintView> = {},
): ConstraintView => ({
  id,
  kind: "behavioural",
  status: "approved",
  rule: `Rule ${id}.`,
  why: null,
  nodePath,
  proposer: null,
  evidence: [],
  remark: null,
  sentBy: null,
  duplicateOf: null,
  decidedBy: "operator",
  decidedAt: AT,
  createdAt: AT,
  editedAt: null,
  blocked: [],
  runningReached: 0,
  ...over,
});

let mounted: Mounted | undefined;
afterEach(() => {
  mounted?.destroy();
  mounted = undefined;
});

const clean = (words: string | null | undefined): string =>
  (words ?? "").replace(/\s+/g, " ").trim();
const text = (selector = "body"): string =>
  clean(document.querySelector(selector)?.textContent);
const all = (selector: string): string[] =>
  [...document.querySelectorAll(selector)].map((each) =>
    clean(each.textContent),
  );
const button = (words: string, within = "body"): HTMLButtonElement => {
  const found = [
    ...document.querySelectorAll<HTMLButtonElement>(`${within} button`),
  ].find((each) => clean(each.textContent) === words);
  if (found === undefined) throw new Error(`no button "${words}"`);
  return found;
};
const rowOf = (nodeId: string): HTMLElement => {
  const found = document.querySelector<HTMLElement>(
    `.row[data-node="${nodeId}"]`,
  );
  if (found === null) throw new Error(`no row ${nodeId}`);
  return found;
};
/** A row's cells after its name, as the operator reads them. */
const cells = (nodeId: string): string[] =>
  [...rowOf(nodeId).querySelectorAll(".cell.num")].map((cell) =>
    clean(cell.textContent),
  );
const rowNames = (): string[] => all(".row .name");
/** The empty lines of the goal's records in the sheet: not Scope's or Assets', which are the target's. */
const RECORD_EMPTIES =
  "aside section:not([aria-label='Scope']):not([aria-label='Assets']) .empty";
const type = async (words: string) => {
  const field = document.querySelector<HTMLInputElement>(
    'input[aria-label="Filter nodes"]',
  );
  if (field === null) throw new Error("no filter box");
  field.value = words;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
};
const pickGoal = async (label: string) => {
  click(document.querySelector('.picker button[aria-haspopup="menu"]')!);
  await settle();
  const item = [
    ...document.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]'),
  ].find((each) => clean(each.querySelector(".label")?.textContent) === label);
  if (item === undefined) throw new Error(`no goal "${label}"`);
  click(item);
  await settle();
};

const fakeWith = (setup: (fake: FakeServer) => void = () => {}) => {
  const fake = new FakeServer();
  fake.surfaceTree = {
    nodes: TREE,
    counts: WHOLE_COUNTS,
    unplacedPositives: 0,
  };
  fake.onGoals = () =>
    ok({
      goals: [
        goalView({
          goalId: "goal_1",
          title: "IDOR across customers",
          status: "running",
          createdAt: AT,
        }),
        goalView({
          goalId: "goal_old",
          title: "Session handling",
          status: "paused",
          createdAt: AT + 10,
        }),
      ],
    });
  fake.goalSurfaces.set("goal_1", {
    goalId: "goal_1",
    nodes: GOAL_1,
    counts: goalCounts(2, 1, 1),
    unplacedPositives: 0,
  });
  fake.goalSurfaces.set("goal_old", {
    goalId: "goal_old",
    counts: goalCounts(7, 0, 1),
    unplacedPositives: 0,
    nodes: GOAL_1.map((each) =>
      each.path === ORDER
        ? { ...each, observations: 7, openQuestions: 0 }
        : each,
    ),
  });
  fake.onScope = () =>
    ok(
      emptyScope({
        entries: [
          {
            entryId: "e1",
            effect: "out",
            kind: "host",
            value: "admin.shop.test",
            source: "operator",
            note: null,
            createdAt: AT,
          },
        ],
      }),
    );
  fake.constraintsPage = {
    targetId: "acme-corp",
    revision: 1,
    waiting: [
      constraint("wait", ORDER, {
        status: "operator_review",
        rule: "Never replay a refund.",
      }),
    ],
    approved: [
      {
        nodePath: HOST,
        constraints: [
          constraint("host", HOST, { rule: "One request a second." }),
        ],
      },
      {
        nodePath: ORDER,
        constraints: [
          constraint("order", ORDER, { rule: "Only read orders." }),
        ],
      },
    ],
    withButler: 0,
    nodePaths: [],
  };
  fake.surfaceRecords.set(`goal_1 ${ORDER}`, {
    goalId: "goal_1",
    path: ORDER,
    observations: [
      {
        observationId: "obs_1",
        sequence: 1,
        claim: "A request without a session is refused with 401.",
        outcome: "positive",
        inconclusiveReason: null,
        requestIds: ["338"],
        recordedAt: Date.now() - 31 * 60_000,
        goalId: "goal_1",
        goalTitle: "IDOR across customers",
      },
      {
        observationId: "obs_2",
        sequence: 2,
        claim: "An order is returned only to its owner.",
        outcome: "negative",
        inconclusiveReason: null,
        requestIds: ["344", "345"],
        recordedAt: Date.now() - 14 * 60_000,
        goalId: "goal_1",
        goalTitle: "IDOR across customers",
      },
      {
        observationId: "obs_3",
        sequence: 3,
        claim: "Order ids can be walked.",
        outcome: "inconclusive",
        inconclusiveReason: "rate_limited",
        workerRefused: true,
        requestIds: [],
        recordedAt: Date.now() - 5 * 60_000,
        goalId: "goal_1",
        goalTitle: "IDOR across customers",
      },
    ],
    questions: [
      {
        address: "obs_1#u1",
        text: "Does the id belong to the session's customer?",
        goalId: "goal_1",
        goalTitle: "IDOR across customers",
      },
    ],
    intents: [
      {
        intentId: "int_1",
        status: "claimed",
        text: "Read another customer's order.",
        kind: "verification",
        goalId: "goal_1",
        goalTitle: "IDOR across customers",
      },
    ],
  });
  setup(fake);
  return fake;
};

const open = async (setup?: (fake: FakeServer) => void) => {
  const fake = fakeWith((each) => {
    each.onTarget = (_baseUrl, targetId) =>
      ok(targetView(targetSummary({ id: targetId, name: targetId })));
    setup?.(each);
  });
  const clock = new FakeCountdown();
  const app = new App(fake, clock);
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  return { app, fake, clock };
};

const show = async (setup?: (fake: FakeServer) => void) => {
  const { app, fake, clock } = await open(setup);
  app.toSection("surface");
  await settle();
  mounted = mountInto(SurfaceGraph, { app });
  await settle();
  await settle();
  return { app, fake, clock };
};

describe("the Surface graph rail item", () => {
  test("it sits right after Goals", () => {
    const ids = navItems.map((item) => item.id);
    expect(ids[ids.indexOf("goals") + 1]).toBe("surface");
    const item = navItems.find((each) => each.id === "surface");
    expect(item?.label).toBe("Surface graph");
  });
});

describe("one goal's view", () => {
  test("it opens on the most recent running goal, with Q, Positives and Int", async () => {
    await show();
    expect(text(".picker .trigger-goal")).toBe("IDOR across customers");
    expect(all(".head [role='columnheader']")).toEqual([
      "Node IDOR across customers",
      "Q",
      "Positives",
      "Int",
    ]);
    expect(text(".size")).toBe("2 hosts · 7 nodes · 7 assets");
  });

  test("every count is the node's own; a closed row adds how many more are inside", async () => {
    await show();
    // Hosts start open (two hosts); the order starts closed, over its cookie.
    expect(cells("n_host")).toEqual(["·", "·", "·"]);
    expect(cells("n_order")).toEqual(["1", "2 +1", "1"]);
    expect(rowOf("n_order").querySelector(".own.warn")?.textContent).toBe("1");
    // Opened, the order's own number stands alone and the cookie shows its own.
    click(rowOf("n_order").querySelector(".chevron button")!);
    await settle();
    expect(cells("n_order")).toEqual(["1", "2", "1"]);
    expect(cells("n_cookie")).toEqual(["·", "1", "·"]);
  });

  test("a closed host counts what is inside it: questions, positives and intents alike", async () => {
    await show();
    click(rowOf("n_host").querySelector(".chevron button")!);
    await settle();
    expect(cells("n_host")).toEqual(["+1", "+3", "+1"]);
    expect(
      rowOf("n_host").querySelector(".inside")?.getAttribute("aria-label"),
    ).toBe("1 more inside");
  });

  test("REST namespaces that hold nothing fold away; GraphQL nests under its transport", async () => {
    await show();
    expect(rowNames()).toEqual([HOST, "/api/orders/{id}", "/graphql", ADMIN]);
    expect(text(`.row[data-node="n_gql"] .carries`)).toBe("graphql");
    click(rowOf("n_gql").querySelector(".chevron button")!);
    await settle();
    click(rowOf("n_gql_type").querySelector(".chevron button")!);
    await settle();
    expect(text(`.row[data-node="n_gql_type"] .badge`)).toBe("gql type");
    expect(text(`.row[data-node="n_gql_field"] .name`)).toBe("Query.order");
    expect(rowOf("n_gql_field").getAttribute("aria-level")).toBe("4");
  });

  test("an excluded host is marked excluded and keeps its place", async () => {
    await show();
    expect(rowOf("n_admin").className).toContain("out");
    expect(text(`.row[data-node="n_admin"] .scope`)).toBe("excluded");
    expect(rowNames().at(-1)).toBe(ADMIN);
    // The host no entry covers is not struck through: nobody excluded it.
    expect(rowOf("n_host").className.split(" ")).not.toContain("out");
    expect(text(`.row[data-node="n_host"] .scope`)).toBe("not covered");
  });

  test("another goal reads its own numbers", async () => {
    await show();
    await pickGoal("Session handling");
    expect(cells("n_order")).toEqual(["·", "7 +1", "1"]);
  });
});

describe("the whole target", () => {
  test("its columns are the goal's three with Assets before them, over every goal, by the same rules", async () => {
    await show();
    await pickGoal("Whole target");
    expect(all(".head [role='columnheader']")).toEqual([
      "Node whole target",
      "Assets",
      "Q",
      "Positives",
      "Int",
    ]);
    expect(cells("n_order")).toEqual(["1 +1", "2", "3 +1", "2"]);
    expect(cells("n_host")).toEqual(["1", "·", "·", "·"]);
    click(rowOf("n_host").querySelector(".chevron button")!);
    await settle();
    expect(cells("n_host")).toEqual(["1 +5", "+3", "+5", "+2"]);
  });

  test("the legend and the columns' titles say what the numbers are", async () => {
    await show();
    const legend =
      "Q open questions Positives each at its main place Int unfinished intents +N more inside a closed row";
    const scope = "Scope on each host, and on a row that differs from it";
    expect(text(".legend .legend-text")).toBe(`${scope} ${legend}`);
    expect(
      document
        .querySelector(".head [role='columnheader'].pos")
        ?.getAttribute("title"),
    ).toBe(
      "Positives, each counted once, where its worker placed the claim. One still being checked counts; a dismissed one does not. +N on a closed row: that many more inside it.",
    );
    await pickGoal("Whole target");
    expect(text(".legend .legend-text")).toBe(
      `${scope} Assets hosts and endpoints ${legend}`,
    );
  });

  test("every quick filter works in both views, questions and intents included", async () => {
    await show();
    const CHIPS = [
      "?Open question",
      "Unfinished intent",
      "Has observations",
      "Untouched",
      "Reached through hosts 0",
      "In scope 0",
      "Excluded 0",
      "Not covered 0",
    ];
    expect(all(".chip")).toEqual(CHIPS);
    await pickGoal("Whole target");
    expect(all(".chip")).toEqual(CHIPS);
    await type("has:question");
    expect(rowNames()).toEqual([
      HOST,
      "/api/orders/{id}",
      "/graphql",
      "Query",
      "Query.order",
    ]);
  });
});

/** The order with four parameters: the cookie has a positive, one field a question, two nothing. */
const EMAIL = `${ORDER} query: email`;
const PAGE = `${ORDER} query: page`;
const SORT = `${ORDER} query: sort`;
const withParameters = (fake: FakeServer) => {
  const member = (id: string, path: string, key: string) =>
    node(id, "n_order", { path, key, level: "member", depth: 3 });
  const at = TREE.findIndex((each) => each.nodeId === "n_cookie") + 1;
  fake.surfaceTree = {
    ...fake.surfaceTree,
    nodes: [
      ...TREE.slice(0, at),
      member("n_email", EMAIL, "query: email"),
      member("n_page", PAGE, "query: page"),
      member("n_sort", SORT, "query: sort"),
      ...TREE.slice(at),
    ],
  };
  const one = fake.goalSurfaces.get("goal_1");
  if (one !== undefined)
    fake.goalSurfaces.set("goal_1", {
      ...one,
      counts: [...one.counts, counted(EMAIL, [0, 0], [1, 1])],
    });
};
const MORE = "n_order+more";
const orderNames = () =>
  [...document.querySelectorAll(".row")]
    .filter((each) => each.getAttribute("aria-level") === "3")
    .map((each) => clean(each.querySelector(".name, .more-text")?.textContent));
const key = async (name: string) => {
  press(name);
  await settle();
  await settle();
};

describe("parameters with nothing on them are tucked away (round graphids)", () => {
  test("one with a positive, a question or an intent of its own stays; the rest are behind +N more, which a press opens and closes", async () => {
    await show(withParameters);
    click(rowOf("n_order").querySelector(".chevron button")!);
    await settle();
    expect(orderNames()).toEqual(["session", "email", "+2 more parameters"]);
    expect(rowOf(MORE).getAttribute("aria-expanded")).toBe("false");
    click(rowOf(MORE));
    await settle();
    expect(orderNames()).toEqual([
      "session",
      "email",
      "+2 more parameters",
      "page",
      "sort",
    ]);
    expect(rowOf(MORE).getAttribute("aria-expanded")).toBe("true");
    // It is no node: no sheet opened for it.
    expect(document.querySelector("aside.sheet")).toBeNull();
    click(rowOf(MORE));
    await settle();
    expect(orderNames()).toEqual(["session", "email", "+2 more parameters"]);
  });

  test("the whole target tucks by its own counts: the question is one goal's, and here every goal's say", async () => {
    await show(withParameters);
    await pickGoal("Whole target");
    click(rowOf("n_order").querySelector(".chevron button")!);
    await settle();
    expect(orderNames()).toEqual(["session", "+3 more parameters"]);
  });

  test("a filter shows a tucked parameter itself", async () => {
    await show(withParameters);
    await type("sort");
    expect(rowNames()).toEqual([HOST, "/api/orders/{id}", "sort"]);
    expect(document.querySelector(".row.more")).toBeNull();
  });

  test("a link to a tucked parameter opens what it is behind", async () => {
    const { app } = await open(withParameters);
    await applyPlace(app, {
      kind: "surface",
      targetId: "acme-corp",
      node: SORT,
    });
    await settle();
    mounted = mountInto(SurfaceGraph, { app });
    await settle();
    await settle();
    expect(rowOf("n_sort").getAttribute("aria-selected")).toBe("true");
    expect(text("aside h2")).toBe("sort");
  });

  test("the keyboard reaches them: ↓ onto the row, → opens it, ↓ onto the first, ← closes it again", async () => {
    await show(withParameters);
    click(rowOf("n_order").querySelector(".chevron button")!);
    await settle();
    rowOf("n_email").focus();
    await key("ArrowDown");
    expect(focusedRow()).toBe(MORE);
    await key("ArrowRight");
    expect(orderNames()).toHaveLength(5);
    await key("ArrowDown");
    expect(focusedRow()).toBe("n_page");
    await key("ArrowUp");
    await key("ArrowLeft");
    expect(orderNames()).toHaveLength(3);
    expect(focusedRow()).toBe(MORE);
  });

  test("with the sheet open, moving onto the row leaves the sheet on its node", async () => {
    await show(withParameters);
    click(rowOf("n_order").querySelector(".chevron button")!);
    await settle();
    click(rowOf("n_email"));
    await settle();
    await settle();
    await key("ArrowDown");
    expect(focusedRow()).toBe(MORE);
    expect(text("aside h2")).toBe("email");
  });

  test("the open node keeps its row when a goal it holds nothing for is chosen", async () => {
    await show(withParameters);
    click(rowOf("n_order").querySelector(".chevron button")!);
    await settle();
    click(rowOf("n_email"));
    await settle();
    await pickGoal("Session handling");
    await settle();
    expect(orderNames()).toContain("email");
    expect(text("aside h2")).toBe("email");
  });
});

describe("a positive on no row (round graphids)", () => {
  test("it is said under the rows, with a way to it; with none, nothing is said", async () => {
    await show((fake) => {
      const one = fake.goalSurfaces.get("goal_1");
      if (one !== undefined)
        fake.goalSurfaces.set("goal_1", { ...one, unplacedPositives: 2 });
    });
    expect(text(".unplaced")).toBe(
      "2 positives are on no row: they have no main place on the graph. Open Observations",
    );
    expect(document.querySelector(".unplaced a")?.getAttribute("href")).toBe(
      "/t/acme-corp/observations",
    );
    await pickGoal("Whole target");
    expect(document.querySelector(".unplaced")).toBeNull();
  });
});

describe("taking a segment out of a template (round graphids)", () => {
  const TEMPLATE = `${API}/orders/{id}`;
  const LITERAL = `${API}/orders/ord_9`;
  /** `/api/orders/{id}` as a folded namespace over the order, holding two raw segments. */
  const withTemplate = (fake: FakeServer) => {
    fake.surfaceTree = {
      ...fake.surfaceTree,
      nodes: TREE.flatMap((each) =>
        each.nodeId === "n_order"
          ? [
              node("n_tpl", "n_api", {
                path: TEMPLATE,
                key: "/{id}",
                level: "namespace",
                protocol: "rest",
                template: true,
                members: [
                  { segment: "ord_7", assets: 1 },
                  { segment: "ord_9", assets: 2 },
                ],
              }),
              { ...each, parentId: "n_tpl" },
            ]
          : [each],
      ),
    };
  };
  const openOrder = async () => {
    click(rowOf("n_order"));
    await settle();
    await settle();
  };

  test("the sheet of the endpoint under it lists its raw segments; any other node has no such list", async () => {
    await show(withTemplate);
    await openOrder();
    expect(all(".segment-list li")).toEqual([
      "ord_7 1 asset Take out",
      "ord_9 2 assets Take out",
    ]);
    expect(text(".segments .empty")).toBe("/api/orders/{id} stands for these.");
    click(rowOf("n_host"));
    await settle();
    expect(document.querySelector(".segments")).toBeNull();
  });

  test("it asks first, saying what moves and what stays; Cancel sends nothing; Take out sends the one segment and reads the tree again", async () => {
    const { fake } = await show(withTemplate);
    await openOrder();
    const reads = fake.countOf("surface");
    const take = () =>
      click(
        document.querySelector(
          'button[aria-label="Take ord_9 out of /api/orders/{id}"]',
        )!,
      );
    take();
    await settle();
    const asked = text("[role='dialog']");
    expect(asked).toContain("Take ord_9 out?");
    expect(asked).toContain(
      "/api/orders/ord_9 becomes a node of its own beside /api/orders/{id}, with the 2 assets recorded under it and what was observed there.",
    );
    expect(asked).toContain("the butler will not merge it again");
    expect(asked).toContain(
      "Questions, intents, constraints and facts stay on /api/orders/{id}. Only where nothing else is left on a node do its questions and intents move along.",
    );
    click(button("Cancel", "[role='dialog']"));
    await settle();
    const sent = () =>
      fake.calls.filter((call) => call.method === "splitSurfaceTemplate");
    expect(sent()).toHaveLength(0);
    take();
    await settle();
    fake.onSplitSurfaceTemplate = () => ok({ paths: [LITERAL], nodes: [] });
    click(button("Take out", "[role='dialog']"));
    await settle();
    await settle();
    expect(sent().map((call) => call.args[2])).toEqual([
      { path: TEMPLATE, segments: ["ord_9"] },
    ]);
    expect(document.querySelector("[role='dialog']")).toBeNull();
    expect(fake.countOf("surface")).toBe(reads + 1);
  });

  test("a refusal is said in the sheet, and nothing is read again", async () => {
    const { fake } = await show(withTemplate);
    await openOrder();
    const reads = fake.countOf("surface");
    fake.onSplitSurfaceTemplate = () =>
      refused(new SurfaceChangeRefused({ detail: "No asset has it." }));
    click(document.querySelector('button[aria-label^="Take ord_7 out"]')!);
    await settle();
    click(button("Take out", "[role='dialog']"));
    await settle();
    await settle();
    expect(text("aside .refusal")).toBe("No asset has it.");
    expect(fake.countOf("surface")).toBe(reads);
  });
});

describe("a merge while the page is open (round graphids)", () => {
  test("the butler's merge in the live record re-reads the tree and the goal's counts, once", async () => {
    const { fake, clock } = await show();
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    const before = [fake.countOf("surface"), fake.countOf("goalSurface")];
    fake.watch.send(
      liveItem({
        id: "record:m1",
        sequence: 1,
        kind: "record.other",
        headline: SURFACE_MERGED_HEADLINE,
      }),
    );
    await settle();
    for (const each of clock.live.filter((one) => one.ms === ASSETS_REFRESH_MS))
      each.fire();
    await settle();
    await settle();
    expect([fake.countOf("surface"), fake.countOf("goalSurface")]).toEqual(
      before.map((count) => count + 1),
    );
  });

  test("a link from before a merge opens the node that holds the path now", async () => {
    const OLD = `GET ${API}/orders/ord_9`;
    const { app } = await open((fake) => {
      const read = fake.onGoalSurfaceNode;
      fake.onGoalSurfaceNode = (...args) =>
        args[3] === OLD
          ? read(args[0], args[1], args[2], ORDER)
          : read(...args);
    });
    await applyPlace(app, {
      kind: "surface",
      targetId: "acme-corp",
      node: OLD,
    });
    await settle();
    mounted = mountInto(SurfaceGraph, { app });
    await settle();
    await settle();
    expect(app.surfaceGraph.selected).toBe(ORDER);
    expect(rowOf("n_order").getAttribute("aria-selected")).toBe("true");
  });

  /** The order's node under another path, in every read that names it. */
  const renameOrder = (fake: FakeServer, to: string) => {
    const moved = <N extends { readonly path: string }>(node: N): N =>
      node.path === ORDER ? { ...node, path: to } : node;
    fake.surfaceTree = {
      ...fake.surfaceTree,
      nodes: fake.surfaceTree.nodes.map(moved),
      counts: fake.surfaceTree.counts.map(moved),
    };
    const goal = fake.onGoalSurface;
    fake.onGoalSurface = (...args) => {
      const answer = goal(...args);
      return answer._tag === "Ok"
        ? ok({
            ...answer.value,
            nodes: answer.value.nodes.map(moved),
            counts: answer.value.counts.map(moved),
          })
        : answer;
    };
    const records = fake.onGoalSurfaceNode;
    fake.onGoalSurfaceNode = (...args) => {
      const answer = records(args[0], args[1], args[2], ORDER);
      return answer._tag === "Ok" ? ok({ ...answer.value, path: to }) : answer;
    };
    const node = fake.onSurfaceNode;
    fake.onSurfaceNode = (...args) =>
      node(args[0], args[1], args[2] === ORDER ? to : args[2]);
  };
  const RENAMED = ORDER.replace("{id}", "{order}");

  test("a merge while the feed was down: back again, the goal keeps its counts and the sheet stays open (R1-M1)", async () => {
    const { app, fake, clock } = await show();
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    click(rowOf("n_order"));
    await settle();
    const before = cells("n_order");
    expect(before).toEqual(["1", "2 +1", "1"]);
    fake.watch.close({ _tag: "ended" });
    await settle();
    renameOrder(fake, RENAMED);
    clock.latest.fire();
    await settle();
    fake.watch.send(
      liveItem({
        id: "record:m1",
        sequence: 1,
        kind: "record.other",
        headline: SURFACE_MERGED_HEADLINE,
      }),
    );
    fake.watch.send(liveCursor({ sequence: 1, caughtUp: true }));
    await settle();
    await settle();
    expect(cells("n_order")).toEqual(before);
    expect(app.surfaceGraph.selected).toBe(RENAMED);
    expect(rowOf("n_order").getAttribute("aria-selected")).toBe("true");
  });

  test("in the whole target too, the open sheet follows a merge, and a link from before one opens (R1-L1)", async () => {
    const { app, fake, clock } = await show();
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    await pickGoal("Whole target");
    click(rowOf("n_order"));
    await settle();
    renameOrder(fake, RENAMED);
    fake.watch.send(
      liveItem({
        id: "record:m1",
        sequence: 1,
        kind: "record.other",
        headline: SURFACE_MERGED_HEADLINE,
      }),
    );
    await settle();
    for (const each of clock.live.filter((one) => one.ms === ASSETS_REFRESH_MS))
      each.fire();
    await settle();
    await settle();
    expect(app.surfaceGraph.selected).toBe(RENAMED);
    expect(document.querySelector("aside")).not.toBeNull();
    app.surfaceGraph.selected = "";
    await settle();
    await applyPlace(app, {
      kind: "surface",
      targetId: "acme-corp",
      goal: WHOLE_TARGET,
      node: ORDER,
    });
    await settle();
    await settle();
    expect(app.surfaceGraph.selected).toBe(RENAMED);
    // A path nothing holds opens nothing, and is asked for once.
    const asked = fake.countOf("surfaceNode");
    app.surfaceGraph.arrive("acme-corp", { goal: WHOLE_TARGET, node: "gone" });
    await settle();
    await settle();
    expect(fake.countOf("surfaceNode")).toBe(asked + 1);
    expect(document.querySelector("aside")).toBeNull();
  });
});

describe("switching goal (SGP fix 1, M1)", () => {
  /** Every figure the order's row and the sheet show, as one string. */
  const orderCells = () => cells("n_order").join(" | ");

  test("while the new goal's tree loads, its name is up and its cells show loading, not the last view's figures", async () => {
    const { fake } = await show();
    expect(orderCells()).toBe("1 | 2 +1 | 1");
    const release = fake.hold("goalSurface");
    await pickGoal("Session handling");
    expect(text(".picker .trigger-goal")).toBe("Session handling");
    expect(text(".head .goal-chip")).toBe("Session handling");
    // No figure at all: neither IDOR's nor the whole target's (4 on the order).
    expect(rowOf("n_order").querySelectorAll(".cell.num.pending").length).toBe(
      3,
    );
    expect(cells("n_order")).toEqual(["", "", ""]);
    expect(rowOf("n_order").querySelector(".own, .inside, .zero")).toBeNull();
    expect(rowOf("n_admin").querySelector(".own, .inside, .zero")).toBeNull();
    release();
    await settle();
    await settle();
    expect(rowOf("n_order").querySelector(".cell.pending")).toBeNull();
    expect(orderCells()).toBe("· | 7 +1 | 1");
  });

  test("a switch that fails keeps the last view under its own name and says the switch failed", async () => {
    const { app, fake } = await show((each) => {
      const read = each.onGoalSurface;
      each.onGoalSurface = (...args) =>
        args[2] === "goal_old"
          ? refused(
              new GoalNotFound({
                targetId: "acme-corp",
                goalId: "goal_old",
                detail: "The goal is gone.",
              }),
            )
          : read(...args);
    });
    const release = fake.hold("goalSurface");
    await pickGoal("Session handling");
    expect(text(".picker .trigger-goal")).toBe("Session handling");
    release();
    await settle();
    await settle();
    expect(app.surfaceGraph.goal).toBe("goal_1");
    expect(text(".picker .trigger-goal")).toBe("IDOR across customers");
    expect(text(".head .goal-chip")).toBe("IDOR across customers");
    expect(orderCells()).toBe("1 | 2 +1 | 1");
    expect(text(".switch-bar")).toBe(
      "Switching to Session handling didn't work: bit's server answered 404. The goal is gone. The numbers below are still for IDOR across customers. Copy error details",
    );
    expect(text("body")).not.toContain("from the last read");
    // The next switch that works clears the bar.
    await pickGoal("Whole target");
    expect(document.querySelector(".switch-bar")).toBeNull();
  });

  test("with the sheet open, the records wait for the new goal, and come back as they were when the switch fails", async () => {
    let fail = false;
    const { fake } = await show((each) => {
      const read = each.onGoalSurface;
      each.onGoalSurface = (...args) =>
        fail && args[2] === "goal_old"
          ? refused(
              new TargetUnavailable({
                reason: "schema_unavailable",
                targetId: "acme-corp",
                detail: "Busy.",
              }),
            )
          : read(...args);
    });
    click(rowOf("n_order"));
    await settle();
    await settle();
    const idorSheet = all("aside .section-head").join(" | ");
    expect(idorSheet).toBe(
      "Scope | Assets 0 | Questions 1 | Intents 1 | Observations 3 | Constraints 2",
    );
    // Held: IDOR's records are not shown under Session handling's name.
    let release = fake.hold("goalSurface");
    await pickGoal("Session handling");
    expect(text("aside")).not.toContain("A request without a session");
    expect(all("aside .section-head")).toEqual([
      "Scope",
      "Assets 0",
      "Questions",
      "Intents",
      "Observations",
      "Constraints 2",
    ]);
    expect(all(RECORD_EMPTIES).slice(0, 3)).toEqual([
      "Reading…",
      "Reading…",
      "Reading…",
    ]);
    release();
    await settle();
    await settle();
    await settle();
    // Session handling's own records on the order: none.
    expect(all("aside .section-head").join(" | ")).toBe(
      "Scope | Assets 0 | Questions 0 | Intents 0 | Observations 0 | Constraints 2",
    );
    // Back to IDOR, then a switch that fails: IDOR's records stay, under IDOR's name.
    await pickGoal("IDOR across customers");
    await settle();
    await settle();
    expect(all("aside .section-head").join(" | ")).toBe(idorSheet);
    fail = true;
    release = fake.hold("goalSurface");
    await pickGoal("Session handling");
    expect(text("aside")).not.toContain("A request without a session");
    release();
    await settle();
    await settle();
    await settle();
    expect(text(".picker .trigger-goal")).toBe("IDOR across customers");
    expect(all("aside .section-head").join(" | ")).toBe(idorSheet);
    expect(text("aside")).toContain("A request without a session");
  });
});

describe("a goal switch's edges (fuq, L1, L2)", () => {
  const orderCells = () => cells("n_order").join(" | ");
  const IDOR = "1 | 2 +1 | 1";
  const SESSION = "· | 7 +1 | 1";
  const RATE = "· | 3 +1 | ·";

  /** A third goal, "Rate limits", whose order holds three observations and nothing else. */
  const rateLimits = (each: FakeServer) => {
    each.onGoals = () =>
      ok({
        goals: [
          goalView({
            goalId: "goal_1",
            title: "IDOR across customers",
            status: "running",
            createdAt: AT,
          }),
          goalView({
            goalId: "goal_old",
            title: "Session handling",
            status: "paused",
            createdAt: AT + 10,
          }),
          goalView({
            goalId: "goal_c",
            title: "Rate limits",
            status: "paused",
            createdAt: AT + 20,
          }),
        ],
      });
    each.goalSurfaces.set("goal_c", {
      goalId: "goal_c",
      counts: goalCounts(3, 0, 0),
      unplacedPositives: 0,
      nodes: GOAL_1.map((line) =>
        line.path === ORDER
          ? {
              ...line,
              observations: 3,
              questions: 0,
              openQuestions: 0,
              intents: 0,
            }
          : line,
      ),
    });
  };
  /** One goal's tree read is refused while `when` says so, as it is answered. */
  const refusing =
    (goalId: string, when: () => boolean) => (each: FakeServer) => {
      const read = each.onGoalSurface;
      each.onGoalSurface = (...args) =>
        when() && args[2] === goalId
          ? refused(
              new TargetUnavailable({
                reason: "schema_unavailable",
                targetId: "acme-corp",
                detail: "Busy.",
              }),
            )
          : read(...args);
    };
  /** The page is on one goal: its name over its own figures, no cell loading. */
  const settledOn = (title: string, figures: string) => {
    expect(text(".picker .trigger-goal")).toBe(title);
    expect(text(".head .goal-chip")).toBe(title);
    expect(document.querySelectorAll(".cell.num.pending").length).toBe(0);
    expect(document.querySelector(".cell-bone")).toBeNull();
    expect(orderCells()).toBe(figures);
  };

  test("a Refresh during a held switch reads the new goal's tree; the switch then failing leaves the page on that goal, with its figures and no bar", async () => {
    let fail = false;
    const { app, fake } = await show(refusing("goal_old", () => fail));
    const release = fake.holdOne("goalSurface");
    await pickGoal("Session handling");
    expect(rowOf("n_order").querySelectorAll(".cell.num.pending").length).toBe(
      3,
    );
    click(button("Refresh"));
    await settle();
    await settle();
    // Refresh's own read of Session handling landed: its figures, under its name.
    settledOn("Session handling", SESSION);
    fail = true;
    release();
    await settle();
    await settle();
    expect(app.surfaceGraph.goal).toBe("goal_old");
    settledOn("Session handling", SESSION);
    // The numbers on screen are Session handling's: no bar says otherwise.
    expect(document.querySelector(".switch-bar")).toBeNull();
  });

  test("A → B → A → B: the first B lands, the second fails; the page stays on B with B's figures and no bar", async () => {
    let fail = false;
    const { app, fake } = await show(refusing("goal_old", () => fail));
    const first = fake.holdOne("goalSurface");
    await pickGoal("Session handling");
    // IDOR's tree is still in hand: back on it at once, with its figures.
    await pickGoal("IDOR across customers");
    settledOn("IDOR across customers", IDOR);
    const second = fake.holdOne("goalSurface");
    await pickGoal("Session handling");
    first();
    await settle();
    await settle();
    settledOn("Session handling", SESSION);
    fail = true;
    second();
    await settle();
    await settle();
    expect(app.surfaceGraph.goal).toBe("goal_old");
    settledOn("Session handling", SESSION);
    expect(document.querySelector(".switch-bar")).toBeNull();
  });

  test("a failed switch goes back to the goal whose tree is in hand, and its bar names that goal", async () => {
    let fail = false;
    const { app, fake } = await show((each) => {
      rateLimits(each);
      refusing("goal_c", () => fail)(each);
    });
    // A → B held; a Refresh brings B's tree; then → C, which fails. A's tree is gone.
    const toB = fake.holdOne("goalSurface");
    await pickGoal("Session handling");
    click(button("Refresh"));
    await settle();
    await settle();
    const toC = fake.holdOne("goalSurface");
    await pickGoal("Rate limits");
    fail = true;
    toC();
    await settle();
    await settle();
    expect(app.surfaceGraph.goal).toBe("goal_old");
    settledOn("Session handling", SESSION);
    expect(text(".switch-bar")).toBe(
      "Switching to Rate limits didn't work: bit's server answered 409. Busy. The numbers below are still for Session handling. Copy error details",
    );
    // B's own late answer changes nothing.
    toB();
    await settle();
    await settle();
    settledOn("Session handling", SESSION);
  });

  test("A → B → C fast, C lands, then B late: C's figures stay under C's name", async () => {
    const { app, fake } = await show(rateLimits);
    const toB = fake.holdOne("goalSurface");
    await pickGoal("Session handling");
    const toC = fake.holdOne("goalSurface");
    await pickGoal("Rate limits");
    expect(rowOf("n_order").querySelectorAll(".cell.num.pending").length).toBe(
      3,
    );
    toC();
    await settle();
    await settle();
    settledOn("Rate limits", RATE);
    // B's tree lands for a goal no longer chosen: it is dropped, not kept in hand.
    toB();
    await settle();
    await settle();
    expect(app.surfaceGraph.goal).toBe("goal_c");
    expect(app.surfaceGraph.goalTree?.goalId).toBe("goal_c");
    settledOn("Rate limits", RATE);
  });

  test("A → B → C fast, C lands, then B fails late: the page stays on C, and no bar speaks of B", async () => {
    let fail = false;
    const { app, fake } = await show((each) => {
      rateLimits(each);
      refusing("goal_old", () => fail)(each);
    });
    const toB = fake.holdOne("goalSurface");
    await pickGoal("Session handling");
    const toC = fake.holdOne("goalSurface");
    await pickGoal("Rate limits");
    toC();
    await settle();
    await settle();
    settledOn("Rate limits", RATE);
    // A superseded switch's failure is dropped: it is not the switch the operator asked for last.
    fail = true;
    toB();
    await settle();
    await settle();
    expect(app.surfaceGraph.goal).toBe("goal_c");
    settledOn("Rate limits", RATE);
    expect(document.querySelector(".switch-bar")).toBeNull();
  });

  test("with the sheet open, the new goal's tree landed and its node read held: the sheet reads, and shows none of the last goal's records", async () => {
    const { fake } = await show();
    click(rowOf("n_order"));
    await settle();
    await settle();
    expect(all("aside .section-head").join(" | ")).toBe(
      "Scope | Assets 0 | Questions 1 | Intents 1 | Observations 3 | Constraints 2",
    );
    const release = fake.hold("goalSurfaceNode");
    await pickGoal("Session handling");
    await settle();
    // The tree is in: the row shows Session handling's figures. The records are not.
    settledOn("Session handling", SESSION);
    expect(text("aside")).not.toContain("A request without a session");
    expect(text("aside")).not.toContain("Does the id belong");
    expect(text("aside")).not.toContain("Read another customer's order");
    expect(all("aside .section-head").join(" | ")).toBe(
      "Scope | Assets 0 | Questions | Intents | Observations | Constraints 2",
    );
    expect(all(RECORD_EMPTIES).slice(0, 3).join(" | ")).toBe(
      "Reading… | Reading… | Reading…",
    );
    release();
    await settle();
    await settle();
    expect(all("aside .section-head").join(" | ")).toBe(
      "Scope | Assets 0 | Questions 0 | Intents 0 | Observations 0 | Constraints 2",
    );
  });
});

describe("the sheet's Questions (SGP fix 1, L1)", () => {
  test("its count is the row's Q: the server lists the open questions only, each marked open", async () => {
    await show();
    expect(cells("n_order")[0]).toBe("1");
    click(rowOf("n_order"));
    await settle();
    await settle();
    expect(all("aside .section-head")[2]).toBe(
      `Questions ${cells("n_order")[0] ?? ""}`,
    );
    expect(all("aside section[aria-label='Questions'] .pill")).toEqual([
      "?open",
    ]);
  });
});

describe("the treegrid with only the rows on screen drawn (SGP fix 1, L2)", () => {
  const many = (count: number): SurfaceNodeView[] =>
    Array.from({ length: count }, (_, index) =>
      node(`h${String(index)}`, null, {
        path: `h${String(index).padStart(3, "0")}.test:80`,
        level: "host",
        assets: 1,
        assetsBelow: 1,
      }),
    );

  test("the focused row stays drawn when it scrolls out of the window, and ↑ ↓ go on from it; every drawn row keeps its place among all its siblings", async () => {
    const { app } = await show((fake) => {
      fake.surfaceTree = { nodes: many(120), ...NOTHING_COUNTED };
      fake.goalSurfaces.set("goal_1", {
        goalId: "goal_1",
        nodes: [],
        ...NOTHING_COUNTED,
      });
    });
    rowOf("h0").focus();
    expect(document.activeElement?.getAttribute("data-node")).toBe("h0");
    const scroller = document.querySelector<HTMLElement>(".scroller")!;
    scroller.scrollTop = 100 * 32;
    scroller.dispatchEvent(new Event("scroll"));
    await settle();
    // The window is far below, and the focused row is still in the DOM, still focused.
    expect(document.querySelector('.row[data-node="h1"]')).toBeNull();
    expect(rowOf("h0").className).toContain("away");
    expect(rowOf("h0").getAttribute("aria-rowindex")).toBe("2");
    expect(document.activeElement?.getAttribute("data-node")).toBe("h0");
    // Each drawn row's place is counted from the whole list, not from the few rows drawn
    // (fuq, n1): h0 is still 1 of 120, and a row of the window keeps its own place.
    const places = [...document.querySelectorAll(".row[data-node]")].map(
      (row) =>
        [
          row.getAttribute("data-node"),
          row.getAttribute("aria-posinset"),
          row.getAttribute("aria-setsize"),
        ].join(" "),
    );
    expect(places.length).toBeGreaterThan(1);
    expect(places).toEqual(
      places.map((place) => {
        const id = place.split(" ")[0] ?? "";
        return `${id} ${String(Number(id.slice(1)) + 1)} 120`;
      }),
    );
    press("ArrowDown");
    await settle();
    expect(document.activeElement?.getAttribute("data-node")).toBe("h1");
    expect(app.surfaceGraph.selected).toBe("");
  });

  test("rows carry their place among their siblings; the header row is row 1; the legend is outside the grid", async () => {
    await show();
    expect(
      document
        .querySelector("[role='treegrid'] .head")
        ?.getAttribute("aria-rowindex"),
    ).toBe("1");
    const place = (id: string) =>
      [
        rowOf(id).getAttribute("aria-level"),
        rowOf(id).getAttribute("aria-posinset"),
        rowOf(id).getAttribute("aria-setsize"),
      ].join(" ");
    // Two hosts; the shop host holds the order and the GraphQL transport.
    expect(place("n_host")).toBe("1 1 2");
    expect(place("n_order")).toBe("2 1 2");
    expect(place("n_gql")).toBe("2 2 2");
    expect(place("n_admin")).toBe("1 2 2");
    expect(document.querySelector("[role='treegrid'] footer")).toBeNull();
    expect(document.querySelector("[role='treegrid'] .legend")).toBeNull();
    expect(document.querySelector(".table > footer.legend")).not.toBeNull();
  });
});

describe("the filter", () => {
  test("a chip writes its token, and the token lights the chip", async () => {
    const { app } = await show();
    click(button("?Open question"));
    await settle();
    expect(app.surfaceGraph.query).toBe("has:question");
    expect(button("?Open question").getAttribute("aria-pressed")).toBe("true");
    expect(rowNames()).toEqual([HOST, "/api/orders/{id}"]);
    expect(text(".summary")).toBe("1 node matches · 1 filter");
  });

  test("a match keeps full contrast with a dot; its ancestors are dimmed context", async () => {
    await show();
    await type("kind:cookie");
    expect(rowNames()).toEqual([HOST, "/api/orders/{id}", "session"]);
    expect(rowOf("n_cookie").className).toContain("match");
    expect(rowOf("n_cookie").querySelector(".match-dot")).not.toBeNull();
    expect(rowOf("n_host").className).toContain("context");
    expect(rowOf("n_order").className).toContain("context");
  });

  test("each key reads the node itself", async () => {
    await show();
    await type("method:POST");
    expect(all(".row.match .name")).toEqual([
      "/graphql",
      "Query",
      "Query.order",
    ]);
    await type("protocol:graphql kind:operation");
    expect(all(".row.match .name")).toEqual(["Query.order"]);
    await type("host:admin");
    expect(all(".row.match .name")).toEqual([ADMIN]);
    await type("path:orders has:intent");
    expect(all(".row.match .name")).toEqual(["/api/orders/{id}"]);
    expect(text(".summary")).toBe("1 node matches · 2 filters");
    await type("has:nothing");
    expect(all(".row.match .name")).toEqual([
      "/graphql",
      "Query",
      "Query.order",
      ADMIN,
    ]);
    await type("zzz");
    expect(text(".no-match")).toBe(
      "No node matches this filter. Clear filters Esc",
    );
  });

  test("keys are drawn muted and values in full contrast", async () => {
    await show();
    await type("kind:cookie sess");
    expect(all(".mirror .key")).toEqual(["kind:"]);
    expect(text(".mirror")).toBe("kind:cookie sess");
  });

  test("Esc clears the filter when no sheet is open", async () => {
    const { app } = await show();
    await type("kind:cookie");
    document
      .querySelector<HTMLInputElement>("input[aria-label='Filter nodes']")!
      .focus();
    press("Escape");
    await settle();
    expect(app.surfaceGraph.query).toBe("");
  });
});

describe("the sheet", () => {
  test("one goal: breadcrumb, node, path, then the node's own records and constraints", async () => {
    const { fake } = await show();
    click(rowOf("n_order"));
    await settle();
    await settle();
    expect(text("aside .crumbs")).toBe(`${HOST} / GET /api/orders/{id}`);
    expect(text("aside h2")).toBe("/api/orders/{id}");
    expect(text("aside .path code")).toBe(ORDER);
    expect(all("aside .section-head")).toEqual([
      "Scope",
      "Assets 0",
      "Questions 1",
      "Intents 1",
      "Observations 3",
      "Constraints 2",
    ]);
    // Newest first; an inconclusive one says why, and its meaning is the tooltip.
    expect(all("aside section[aria-label='Observations'] .pill")).toEqual([
      "?inconclusive · Rate-limited",
      "−claim refuted",
      "+claim held",
    ]);
    expect(
      document
        .querySelector("aside section[aria-label='Observations'] .pill")
        ?.getAttribute("title"),
    ).toBe(INCONCLUSIVE_REASON_MEANINGS.rate_limited);
    expect(
      text("aside section[aria-label='Observations'] li:nth-child(2) .meta"),
    ).toBe("#344 #345 · 14 min ago · IDOR across customers");
    // One whose worker was refused says so; the others do not.
    expect(
      all("aside section[aria-label='Observations'] li").map((line) =>
        line.includes("Does not count: its worker was refused"),
      ),
    ).toEqual([true, false, false]);
    expect(text("aside section[aria-label='Questions'] li")).toBe(
      "?open Does the id belong to the session's customer? obs_1#u1 · IDOR across customers",
    );
    expect(text("aside section[aria-label='Intents'] li")).toBe(
      "▸running Read another customer's order. verification · IDOR across customers",
    );
    // The order's own constraints: the host's is not repeated here.
    expect(all("aside section[aria-label='Constraints'] li")).toEqual([
      "approved Only read orders.",
      "awaiting your review Never replay a refund.",
    ]);
    // There is nothing to press on a record.
    expect(
      document.querySelectorAll(
        "aside .cards button, aside .constraints button",
      ).length,
    ).toBe(0);
    expect(
      fake.calls
        .filter((call) => call.method === "goalSurfaceNode")
        .map((call) => JSON.stringify(call.args.slice(1))),
    ).toEqual([JSON.stringify(["acme-corp", "goal_1", ORDER])]);
  });

  test("a child does not show its parent's constraint; an empty section is one sentence", async () => {
    await show();
    click(rowOf("n_order").querySelector(".chevron button")!);
    await settle();
    click(rowOf("n_cookie"));
    await settle();
    await settle();
    expect(text("aside section[aria-label='Constraints']")).toBe(
      "Constraints 0 None.",
    );
    expect(text("aside section[aria-label='Questions']")).toBe(
      "Questions 0 No open questions on this node.",
    );
    expect(text("aside section[aria-label='Intents']")).toBe(
      "Intents 0 No unfinished intents on this node.",
    );
    expect(text("aside section[aria-label='Observations']")).toBe(
      "Observations 0 Nothing recorded on this node yet.",
    );
  });

  test("the whole target: tiles, constraints and a line pointing at the picker — no records", async () => {
    const { fake } = await show();
    await pickGoal("Whole target");
    click(rowOf("n_order"));
    await settle();
    expect(all("aside .tile")).toEqual([
      "Assets 1 +1 inside",
      "Open questions 2 +0 inside",
      "Positives 3 +1 inside",
      "Unfinished intents 2 +0 inside",
    ]);
    expect(all("aside .section-head")).toEqual([
      "Scope",
      "Assets 0",
      "Constraints 2",
    ]);
    expect(text("aside .per-goal")).toBe(
      "Questions, intents and observations are listed one goal at a time. Pick a goal to see them here. Pick a goal",
    );
    expect(
      document.querySelector("aside section[aria-label='Observations']"),
    ).toBeNull();
    expect(fake.calls.some((call) => call.method === "goalSurfaceNode")).toBe(
      false,
    );
    // Pick a goal opens the picker; the node stays selected.
    click(button("Pick a goal"));
    await settle();
    expect(document.querySelector("[role='menu']")).not.toBeNull();
    expect(rowOf("n_order").getAttribute("aria-selected")).toBe("true");
  });

  test("arrows swap the sheet's node; Esc closes it and the focus returns to the row", async () => {
    const { app } = await show();
    rowOf("n_host").focus();
    press("Enter");
    await settle();
    expect(app.surfaceGraph.selected).toBe(HOST);
    press("ArrowDown");
    await settle();
    expect(app.surfaceGraph.selected).toBe(ORDER);
    expect(text("aside h2")).toBe("/api/orders/{id}");
    press("Escape");
    await settle();
    expect(document.querySelector("aside")).toBeNull();
    expect(document.activeElement?.getAttribute("data-node")).toBe("n_order");
  });

  test("a pressed row takes the focus, so ↓ goes on from it", async () => {
    const { app } = await show();
    click(rowOf("n_host"));
    await settle();
    expect(document.activeElement?.getAttribute("data-node")).toBe("n_host");
    press("ArrowDown");
    await settle();
    expect(app.surfaceGraph.selected).toBe(ORDER);
  });

  test("→ and ← open and close a node", async () => {
    await show();
    rowOf("n_order").focus();
    press("ArrowRight");
    await settle();
    expect(rowNames()).toContain("session");
    rowOf("n_order").focus();
    press("ArrowLeft");
    await settle();
    expect(rowNames()).not.toContain("session");
  });
});

describe("the page's place", () => {
  test("goal, query and node live in the URL and come back from it", async () => {
    const { app } = await show();
    await type("kind:cookie");
    click(rowOf("n_cookie"));
    await settle();
    const path = pathOf(placeOf(app));
    expect(
      path.startsWith("/t/acme-corp/surface?goal=goal_1&q=kind%3Acookie&node="),
    ).toBe(true);
    expect(new URL(path, "http://bit.test").searchParams.get("node")).toBe(
      COOKIE,
    );
    const place = parsePath(path);
    expect(place).toEqual({
      kind: "surface",
      targetId: "acme-corp",
      goal: "goal_1",
      query: "kind:cookie",
      node: COOKIE,
    });
  });

  test("a link opens the asked-for goal, filter and node", async () => {
    const { app } = await open();
    mounted = mountInto(SurfaceGraph, { app });
    await applyPlace(
      app,
      parsePath(
        `/t/acme-corp/surface?goal=whole&q=${encodeURIComponent("has:observation")}&node=${encodeURIComponent(ORDER)}`,
      ),
    );
    await settle();
    await settle();
    expect(app.surfaceGraph.goal).toBe("whole");
    expect(app.surfaceGraph.query).toBe("has:observation");
    expect(text("aside h2")).toBe("/api/orders/{id}");
    expect(all("aside .tile")[2]).toBe("Positives 3 +1 inside");
  });
});

describe("states", () => {
  test("an empty target says how nodes arrive and offers Go to Goals", async () => {
    const { app } = await show((fake) => {
      fake.surfaceTree = { nodes: [], ...NOTHING_COUNTED };
    });
    expect(text(".empty h2")).toBe("Nothing on acme-corp yet");
    expect(all(".ghost")).toEqual([
      "host your-target:443",
      "GET /an/operation",
      "cookie a member",
    ]);
    click(button("Go to Goals"));
    await settle();
    expect(app.navItem).toBe("goals");
  });

  test("while the tree loads, skeleton host rows stand in", async () => {
    const { app, fake } = await open();
    const release = fake.hold("surface");
    app.toSection("surface");
    mounted = mountInto(SurfaceGraph, { app });
    await settle();
    expect(text(".loading")).toBe("Loading hosts");
    expect(document.querySelectorAll(".skeleton").length).toBe(8);
    release();
    await settle();
    await settle();
    expect(document.querySelectorAll(".skeleton").length).toBe(0);
    expect(rowNames()[0]).toBe(HOST);
  });

  test("a failed read is a danger panel with Try again", async () => {
    let fail = true;
    const { fake } = await show((each) => {
      each.onSurface = () =>
        fail
          ? refused(
              new TargetUnavailable({
                reason: "schema_unavailable",
                targetId: "acme-corp",
                detail: "The target's database could not be opened.",
              }),
            )
          : ok({ nodes: TREE, ...NOTHING_COUNTED });
    });
    expect(text(".failed h2")).toBe("The surface graph didn't load");
    expect(text(".failed p")).toBe(
      "bit's server answered 409 while reading the graph for acme-corp. Agents keep running; their records are saved and will show once the page loads.",
    );
    expect(text(".size")).toBe("acme-corp");
    fail = false;
    click(button("Try again"));
    await settle();
    await settle();
    expect(document.querySelector(".failed")).toBeNull();
    expect(rowNames()[0]).toBe(HOST);
    expect(fake.countOf("surface")).toBe(2);
  });

  test("a failed Refresh keeps the tree and says so above it", async () => {
    let fail = false;
    await show((each) => {
      each.onSurface = () =>
        fail
          ? refused(
              new TargetUnavailable({
                reason: "schema_unavailable",
                targetId: "acme-corp",
                detail: "Busy.",
              }),
            )
          : ok({ nodes: TREE, ...NOTHING_COUNTED });
    });
    fail = true;
    click(button("Refresh"));
    await settle();
    await settle();
    expect(text(".refresh-bar")).toContain(
      "Refresh didn't work: bit's server answered 409.",
    );
    expect(rowNames()[0]).toBe(HOST);
  });
});

/* ── What the Assets page's Estate tab held (round estate, UAT items 1 and 6) ── */

const STRAY = "stray.test:80";

const entry = (effect: "in" | "out", value: string) => ({
  entryId: `e_${value}`,
  effect,
  kind: "host" as const,
  value,
  source: "operator" as const,
  note: null,
  createdAt: AT,
});
const byEntry = (effect: "in" | "out", value: string): ScopeState => ({
  state: effect,
  by: { _tag: "entry", entry: { ...entry(effect, value), targetId: "" } },
  overrode: null,
});
const UNCOVERED: ScopeState = {
  state: "out",
  by: { _tag: "default" },
  overrode: null,
};
const byHostLabel = (state: "in" | "out", host: string): ScopeState => ({
  state,
  by: {
    _tag: "hostLabel",
    label: {
      targetId: "",
      host,
      state,
      reason: null,
      setBy: "operator",
      setAt: AT,
    },
  },
  overrode: null,
});
const byAssetLabel = (state: "in" | "out", assetId: string): ScopeState => ({
  state,
  by: {
    _tag: "assetLabel",
    label: { assetId, state, reason: null, setBy: "operator", setAt: AT },
  },
  overrode: null,
});

const SHOP_IN = byEntry("in", "shop.test");

const endpoint = (
  assetId: string,
  nodeId: string,
  method: string,
  path: string,
  over: Partial<AssetView> = {},
): AssetView =>
  assetView({
    assetId,
    nodeId,
    kind: "endpoint",
    identity: `${method} http://${HOST}${path}`,
    host: "shop.test",
    port: 8080,
    method,
    path,
    scope: SHOP_IN,
    ...over,
  });

/**
 * A target as the Estate tab listed it, on the graph's own tree plus one host nothing
 * covers. shop.test is in by an entry; its order was found by a worker; /graphql was read
 * off the program's page and no worker has been there; the Query.order field holds two
 * assets, one of them excluded by hand. admin.shop.test is out by an entry.
 */
class Estate {
  scope: ScopeView = emptyScope({
    entries: [entry("in", "shop.test"), entry("out", "admin.shop.test")],
  });
  tree: SurfaceNodeView[] = [
    ...TREE,
    node("n_stray", null, {
      path: STRAY,
      key: STRAY,
      level: "host",
      assets: 1,
      assetsBelow: 1,
    }),
  ];
  assets: AssetView[] = [
    assetView({
      assetId: "a_host",
      nodeId: "n_host",
      identity: HOST,
      host: "shop.test",
      port: 8080,
      scope: SHOP_IN,
    }),
    endpoint("a_order", "n_order", "GET", "/api/orders/7", {
      discoveries: 3,
      firstAttemptId: "att_01HZX9ABCDEFGH",
      observations: [],
      testedCount: 2,
      usedCount: 1,
    }),
    endpoint("a_gql", "n_gql", "POST", "/graphql", {
      discoveries: 0,
      firstAttemptId: null,
      firstIntentId: null,
      lastDiscoveredAt: null,
      imports: 1,
      firstSourceUrl: "https://hackerone.com/shop/policy_scopes",
    }),
    endpoint("a_field_1", "n_gql_field", "POST", "/graphql#Query.order"),
    endpoint("a_field_2", "n_gql_field", "POST", "/graphql#Query.order2", {
      scope: byAssetLabel("out", "a_field_2"),
    }),
    assetView({
      assetId: "a_admin",
      nodeId: "n_admin",
      identity: ADMIN,
      host: "admin.shop.test",
      scope: byEntry("out", "admin.shop.test"),
    }),
    assetView({
      assetId: "a_stray",
      nodeId: "n_stray",
      identity: STRAY,
      host: "stray.test",
      port: 80,
      scope: UNCOVERED,
    }),
  ];
  counts: Partial<TargetCounts> = { assets: 7, uncoveredAssets: 1 };
  /** Every label the page sent, in order. */
  labels: ScopeLabelDraft[] = [];

  /** Wires a fake server to answer from this, as it stands when asked. */
  on = (fake: FakeServer): void => {
    fake.onSurface = () => ok({ nodes: this.tree, ...NOTHING_COUNTED });
    fake.onAssets = () => ok({ assets: this.assets });
    fake.onScope = () => ok(this.scope);
    fake.onTarget = (_baseUrl, targetId) =>
      ok(
        targetView(
          targetSummary({ id: targetId, name: targetId }),
          this.counts,
        ),
      );
    fake.onLabelScope = (_baseUrl, _targetId, draft) => {
      this.labels.push(draft);
      this.apply(draft);
      return ok(this.scope);
    };
  };

  /** What the server does with a label, as far as these tests look: enough to be seen. */
  apply = (draft: ScopeLabelDraft): void => {
    if (draft.subject._tag === "host") {
      const host = draft.subject.host;
      if (draft.state === "cleared") {
        this.scope = { ...this.scope, hostLabels: [] };
        return;
      }
      const state = draft.state;
      this.scope = {
        ...this.scope,
        hostLabels: [
          { host, state, reason: null, setBy: "operator", setAt: AT },
        ],
      };
      this.assets = this.assets.map((asset) =>
        asset.host === host && asset.scope.by._tag !== "assetLabel"
          ? { ...asset, scope: byHostLabel(state, host) }
          : asset,
      );
      return;
    }
    const assetId = draft.subject.assetId;
    const state = draft.state;
    this.assets = this.assets.map((asset) =>
      asset.assetId !== assetId
        ? asset
        : {
            ...asset,
            scope: state === "cleared" ? SHOP_IN : byAssetLabel(state, assetId),
          },
    );
  };
}

const showEstate = async (
  setup?: (fake: FakeServer, estate: Estate) => void,
) => {
  const estate = new Estate();
  const shown = await show((fake) => {
    estate.on(fake);
    setup?.(fake, estate);
  });
  return { ...shown, estate };
};

const scopeChip = (value: string): HTMLButtonElement => {
  const found = document.querySelector<HTMLButtonElement>(
    `.scope-chips button[data-scope="${value}"]`,
  );
  if (found === null) throw new Error(`no scope chip ${value}`);
  return found;
};
const tallies = (): string[] => all(".scope-chips button");
const openRow = async (nodeId: string) => {
  click(rowOf(nodeId).querySelector(".chevron button")!);
  await settle();
};
const openSheet = async (nodeId: string) => {
  click(rowOf(nodeId));
  await settle();
  await settle();
};
const sheet = (label: string): string =>
  text(`aside section[aria-label='${label}']`);
const reads = (fake: FakeServer) => ({
  surface: fake.countOf("surface"),
  assets: fake.countOf("assets"),
  scope: fake.countOf("scope"),
  target: fake.countOf("target"),
});

describe("scope on the graph's rows (round estate)", () => {
  test("every host says its scope; a row says it only where it differs from its host", async () => {
    await showEstate();
    expect(text(`.row[data-node="n_host"] .scope`)).toBe("in scope");
    expect(text(`.row[data-node="n_admin"] .scope`)).toBe("excluded");
    expect(text(`.row[data-node="n_stray"] .scope`)).toBe("not covered");
    // An in-scope host's rows do not each repeat it.
    expect(rowOf("n_order").querySelector(".scope")).toBeNull();
    expect(rowOf("n_gql").querySelector(".scope")).toBeNull();
    // The field holding one included and one excluded asset says so.
    await openRow("n_gql");
    await openRow("n_gql_type");
    expect(text(`.row[data-node="n_gql_field"] .scope`)).toBe("mixed scope");
  });

  test("only what was excluded on purpose is struck through", async () => {
    await showEstate();
    expect(rowOf("n_admin").className.split(" ")).toContain("out");
    expect(rowOf("n_stray").className.split(" ")).not.toContain("out");
    expect(rowOf("n_host").className.split(" ")).not.toContain("out");
  });

  test("each host row carries its asset count, and the header the target's", async () => {
    await showEstate();
    expect(text(`.row[data-node="n_host"] .host-assets`)).toBe("6 assets");
    expect(text(`.row[data-node="n_admin"] .host-assets`)).toBe("1 asset");
    expect(text(`.row[data-node="n_stray"] .host-assets`)).toBe("1 asset");
    expect(rowOf("n_order").querySelector(".host-assets")).toBeNull();
    expect(text(".size")).toBe("3 hosts · 8 nodes · 8 assets");
  });

  test("an imported asset no worker has seen is a node, marked not yet seen", async () => {
    await showEstate();
    expect(rowNames()).toContain("/graphql");
    expect(text(`.row[data-node="n_gql"] .not-seen`)).toBe("not yet seen");
    // A node a worker has been to carries no such mark, and neither does one holding
    // nothing.
    expect(rowOf("n_order").querySelector(".not-seen")).toBeNull();
    expect(rowOf("n_host").querySelector(".not-seen")).toBeNull();
  });

  test("with no assets read the rows still say their host's scope", async () => {
    // The default double: a scope with one excluded host and no asset at all.
    await show();
    expect(all(".row .scope")).toEqual(["not covered", "excluded"]);
    expect(document.querySelector(".row .not-seen")).toBeNull();
    expect(tallies()).toEqual(["In scope 0", "Excluded 0", "Not covered 0"]);
  });
});

describe("the scope filters (round estate)", () => {
  test("three chips, each with the count of assets under it", async () => {
    await showEstate();
    expect(tallies()).toEqual(["In scope 4", "Excluded 2", "Not covered 1"]);
    expect(
      document.querySelector(".scope-chips")?.getAttribute("aria-label"),
    ).toBe("Scope filters");
  });

  test("Not covered leaves the nodes whose assets nothing covers", async () => {
    const { app } = await showEstate();
    click(scopeChip("uncovered"));
    await settle();
    expect(app.surfaceGraph.query).toBe("scope:uncovered");
    expect(scopeChip("uncovered").getAttribute("aria-pressed")).toBe("true");
    expect(rowNames()).toEqual([STRAY]);
    expect(text(".summary")).toBe("1 node matches · 1 filter");
  });

  test("Excluded leaves the excluded host and the field holding an excluded asset", async () => {
    await showEstate();
    click(scopeChip("excluded"));
    await settle();
    expect(all(".row.match .name")).toEqual(["Query.order", ADMIN]);
  });

  test("In scope leaves what holds an in-scope asset, the mixed field among it", async () => {
    await showEstate();
    click(scopeChip("in"));
    await settle();
    expect(all(".row.match .name")).toEqual([
      HOST,
      "/api/orders/{id}",
      "/graphql",
      "Query.order",
    ]);
    expect(rowNames()).not.toContain(ADMIN);
    expect(rowNames()).not.toContain(STRAY);
  });

  test("one scope filter at a time; the same chip again clears it", async () => {
    const { app } = await showEstate();
    click(scopeChip("uncovered"));
    await settle();
    click(scopeChip("in"));
    await settle();
    expect(app.surfaceGraph.query).toBe("scope:in");
    expect(scopeChip("uncovered").getAttribute("aria-pressed")).toBe("false");
    click(scopeChip("in"));
    await settle();
    expect(app.surfaceGraph.query).toBe("");
    expect(rowNames()).toContain(STRAY);
  });

  test("typed into the box, the token lights its chip and joins the others", async () => {
    await showEstate();
    await type("scope:in method:POST");
    expect(scopeChip("in").getAttribute("aria-pressed")).toBe("true");
    expect(all(".row.match .name")).toEqual(["/graphql", "Query.order"]);
  });

  test("the filter is in the page's address, and the Estate tab's old address opens it", async () => {
    const { app } = await showEstate();
    click(scopeChip("uncovered"));
    await settle();
    expect(pathOf(placeOf(app))).toBe(
      "/t/acme-corp/surface?goal=goal_1&q=scope%3Auncovered",
    );
    await applyPlace(app, parsePath("/t/acme-corp/assets/estate?filter=out"));
    await settle();
    await settle();
    expect(app.navItem).toBe("surface");
    expect(scopeChip("excluded").getAttribute("aria-pressed")).toBe("true");
    expect(all(".row.match .name")).toContain(ADMIN);
  });
});

describe("Exclude and Include from a row (round estate)", () => {
  test("a host row's button labels the host, and says how far that reaches", async () => {
    const { estate } = await showEstate();
    const act = rowOf("n_host").querySelector<HTMLButtonElement>(".row-act")!;
    expect(clean(act.textContent)).toBe("Exclude");
    expect(act.getAttribute("title")).toBe(
      `Exclude ${HOST}: ${HOST_LABEL_REACH}`,
    );
    click(act);
    await settle();
    await settle();
    expect(estate.labels).toEqual([
      { subject: { _tag: "host", host: "shop.test" }, state: "out" },
    ]);
  });

  test("the graph reads the answer: the chip, the counts and the button all move", async () => {
    const { fake } = await showEstate();
    const before = reads(fake);
    click(rowOf("n_host").querySelector(".row-act")!);
    await settle();
    await settle();
    expect(text(`.row[data-node="n_host"] .scope`)).toBe("excluded");
    expect(rowOf("n_host").className.split(" ")).toContain("out");
    // The asset its own label excluded keeps that label; the other three follow the host.
    expect(tallies()).toEqual(["In scope 0", "Excluded 6", "Not covered 1"]);
    expect(clean(rowOf("n_host").querySelector(".row-act")?.textContent)).toBe(
      "Include",
    );
    // One read of each, behind the rows: no loading state, nothing collapsed.
    const after = reads(fake);
    expect(after.surface - before.surface).toBe(1);
    expect(after.assets - before.assets).toBe(1);
    expect(after.scope - before.scope).toBe(1);
    expect(after.target - before.target).toBe(1);
    expect(document.querySelector(".loading")).toBeNull();
    expect(rowNames()).toContain("/api/orders/{id}");
  });

  test("an excluded host is offered Include; a host nothing covers too", async () => {
    const { estate } = await showEstate();
    expect(clean(rowOf("n_admin").querySelector(".row-act")?.textContent)).toBe(
      "Include",
    );
    click(rowOf("n_stray").querySelector(".row-act")!);
    await settle();
    await settle();
    expect(estate.labels).toEqual([
      { subject: { _tag: "host", host: "stray.test" }, state: "in" },
    ]);
    expect(text(`.row[data-node="n_stray"] .scope`)).toBe("in scope");
    expect(tallies()).toEqual(["In scope 5", "Excluded 2", "Not covered 0"]);
  });

  test("a row holding one asset labels that asset alone, and does not open the sheet", async () => {
    const { estate } = await showEstate();
    const act = rowOf("n_order").querySelector<HTMLButtonElement>(".row-act")!;
    expect(clean(act.textContent)).toBe("Exclude");
    expect(act.getAttribute("title")).toBe(
      `Exclude GET /api/orders/{id}: ${ASSET_LABEL_REACH}`,
    );
    click(act);
    await settle();
    await settle();
    expect(estate.labels).toEqual([
      { subject: { _tag: "asset", assetId: "a_order" }, state: "out" },
    ]);
    expect(document.querySelector("aside h2")).toBeNull();
    // It differs from its host now, so the row says so.
    expect(text(`.row[data-node="n_order"] .scope`)).toBe("excluded");
    expect(text(`.row[data-node="n_host"] .scope`)).toBe("in scope");
  });

  test("a row holding several assets, or none, has no button of its own", async () => {
    await showEstate();
    await openRow("n_gql");
    await openRow("n_gql_type");
    expect(rowOf("n_gql_field").querySelector(".row-act")).toBeNull();
    expect(rowOf("n_gql_type").querySelector(".row-act")).toBeNull();
  });

  test("a refused label says so above the rows, in the server's words, and re-reads nothing", async () => {
    const { fake } = await showEstate((each) => {
      each.onLabelScope = () =>
        refused(
          new ScopeRefused({
            reason: "contradiction",
            detail: "shop.test is listed in scope; remove that entry first.",
          }),
        );
    });
    const before = reads(fake);
    click(rowOf("n_host").querySelector(".row-act")!);
    await settle();
    await settle();
    expect(text(".scope-refusal")).toContain(
      "shop.test is listed in scope; remove that entry first.",
    );
    expect(
      document.querySelector(".scope-refusal")?.className.split(" "),
    ).toContain("contradiction");
    expect(text(`.row[data-node="n_host"] .scope`)).toBe("in scope");
    expect(reads(fake)).toEqual(before);
  });

  test("while a label is out, no second one can be sent", async () => {
    const { fake, estate } = await showEstate();
    const release = fake.hold("labelScope");
    click(rowOf("n_host").querySelector(".row-act")!);
    await settle();
    // Said, not `disabled`: a disabled button drops the focus it holds.
    const waiting = rowOf("n_admin").querySelector(".row-act");
    expect(waiting?.getAttribute("aria-disabled")).toBe("true");
    expect(waiting?.hasAttribute("disabled")).toBe(false);
    click(rowOf("n_admin").querySelector(".row-act")!);
    await settle();
    release();
    await settle();
    await settle();
    expect(estate.labels).toHaveLength(1);
  });
});

/** The node id of the row holding the keyboard focus, or what holds it instead. */
const focusedRow = (): string =>
  (document.activeElement as HTMLElement | null)?.dataset["node"] ?? focused();
/** A press as a hand makes it: the button takes the focus, then the click. */
const pressButton = async (element: HTMLElement) => {
  element.focus();
  click(element);
  await settle();
  await settle();
};
const rowAct = (nodeId: string): HTMLButtonElement =>
  rowOf(nodeId).querySelector<HTMLButtonElement>(".row-act")!;

describe("the keyboard focus after a label (estate fix 1, L1)", () => {
  test("a row's Exclude and Include leave it on that row, and ↓ goes on from there", async () => {
    await showEstate();
    await pressButton(rowAct("n_order"));
    expect(text(`.row[data-node="n_order"] .scope`)).toBe("excluded");
    expect(focusedRow()).toBe("n_order");
    await pressButton(rowAct("n_order"));
    expect(focusedRow()).toBe("n_order");
    press("ArrowDown");
    await settle();
    expect(focusedRow()).toBe("n_gql");
    press("ArrowUp");
    await settle();
    expect(focusedRow()).toBe("n_order");
  });

  test("a row that leaves the filter with its label hands the focus to the row after it", async () => {
    const { app } = await showEstate();
    click(scopeChip("excluded"));
    await settle();
    // The excluded field under its ancestors, then the excluded host.
    expect(all(".row.match .name").at(-1)).toBe(ADMIN);
    click(scopeChip("in"));
    await settle();
    const names = rowNames();
    expect(names.slice(0, 3)).toEqual([HOST, "/api/orders/{id}", "/graphql"]);
    await pressButton(rowAct("n_order"));
    expect(app.surfaceGraph.query).toBe("scope:in");
    expect(rowNames()).not.toContain("/api/orders/{id}");
    expect(focusedRow()).toBe("n_gql");
    press("ArrowUp");
    await settle();
    expect(focusedRow()).toBe("n_host");
  });

  test("the last row leaving hands it to Clear filters", async () => {
    await showEstate();
    click(scopeChip("uncovered"));
    await settle();
    expect(rowNames()).toEqual([STRAY]);
    await pressButton(rowAct("n_stray"));
    expect(rowNames()).toEqual([]);
    expect(clean(document.activeElement?.textContent)).toBe(
      "Clear filters Esc",
    );
  });

  test("a row that leaves without the focus takes none from where it is", async () => {
    await showEstate();
    await openSheet("n_order");
    click(rowOf("n_order"));
    await settle();
    await type("path:nothing-here");
    const field = document.querySelector<HTMLInputElement>(
      'input[aria-label="Filter nodes"]',
    )!;
    field.focus();
    await type("");
    await type("scope:excluded");
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Filter nodes",
    );
  });

  test("the sheet's Exclude host keeps it; Clear label, going, hands it to that button", async () => {
    await showEstate();
    await openSheet("n_host");
    await pressButton(button("Exclude host", "aside"));
    expect(clean(document.activeElement?.textContent)).toBe("Include host");
    await pressButton(
      button("Clear label", "aside section[aria-label='Scope']"),
    );
    expect(sheet("Scope")).not.toContain("Clear label");
    expect(clean(document.activeElement?.textContent)).toBe("Exclude host");
  });

  test("an asset's control keeps it through Exclude and Clear label, and ↓ moves the sheet on", async () => {
    await showEstate();
    await openSheet("n_order");
    await pressButton(button("Exclude this asset", "aside"));
    expect(clean(document.activeElement?.textContent)).toBe("Clear label");
    await pressButton(document.activeElement as HTMLElement);
    expect(clean(document.activeElement?.textContent)).toBe(
      "Exclude this asset",
    );
    press("ArrowDown");
    await settle();
    await settle();
    expect(text("aside h2")).toBe("/graphql");
    expect(focusedRow()).toBe("n_gql");
  });

  test("↓ from the sheet, after its node left the filter, takes the row that followed it", async () => {
    await showEstate();
    click(scopeChip("in"));
    await settle();
    await openSheet("n_order");
    await pressButton(button("Exclude this asset", "aside"));
    expect(rowNames()).not.toContain("/api/orders/{id}");
    // The sheet keeps its node, and its control the focus, until the operator moves on.
    expect(text("aside h2")).toBe("/api/orders/{id}");
    expect(clean(document.activeElement?.textContent)).toBe("Clear label");
    press("ArrowDown");
    await settle();
    await settle();
    expect(focusedRow()).toBe("n_gql");
    expect(text("aside h2")).toBe("/graphql");
  });
});

describe("what a host's row says of itself (estate fix 1, L3, L4)", () => {
  test("not yet seen only while nothing on or under it was seen", async () => {
    const unseen = {
      discoveries: 0,
      imports: 1,
      firstAttemptId: null,
      firstIntentId: null,
      lastDiscoveredAt: null,
    };
    await showEstate((_fake, estate) => {
      estate.assets = estate.assets.map((asset) =>
        asset.assetId === "a_host" || asset.assetId === "a_stray"
          ? { ...asset, ...unseen }
          : asset,
      );
    });
    // shop.test was only imported, and workers found its endpoints; stray.test is bare.
    expect(rowOf("n_host").querySelector(".not-seen")).toBeNull();
    expect(text(`.row[data-node="n_stray"] .not-seen`)).toBe("not yet seen");
  });

  test("a host whose own asset is excluded says so beside its own state", async () => {
    await showEstate();
    expect(rowOf("n_host").querySelector(".own-scope")).toBeNull();
    await openSheet("n_host");
    click(button("Exclude this asset", "aside"));
    await settle();
    await settle();
    expect(
      [...rowOf("n_host").querySelectorAll(".scope")].map((each) =>
        clean(each.textContent),
      ),
    ).toEqual(["in scope", "itself excluded"]);
    // The host is still in: not struck through, and its button is still the host's.
    expect(rowOf("n_host").className.split(" ")).not.toContain("out");
    expect(clean(rowAct("n_host").textContent)).toBe("Exclude");
  });
});

describe("an asset's linked observations (estate fix 1, M2)", () => {
  const link = (
    observationId: string,
    over: Partial<AssetObservationView> = {},
  ): AssetObservationView => ({
    observationId,
    relation: "tested",
    outcome: "positive",
    testedClaim: `Claim of ${observationId}.`,
    resultLine: null,
    intentId: "int_1",
    goalId: "goal_1",
    ...over,
  });
  const linked = (_fake: FakeServer, estate: Estate): void => {
    estate.assets = estate.assets.map((asset) =>
      asset.assetId === "a_order"
        ? {
            ...asset,
            testedCount: 7,
            usedCount: 1,
            observations: [
              link("obs_a", {
                resultLine: "Another customer's order came back.",
              }),
              link("obs_b", {
                outcome: "inconclusive",
                inconclusiveReason: "rate_limited",
              }),
              link("obs_c", {
                relation: "used",
                outcome: "negative",
                workerRefused: true,
              }),
            ],
          }
        : asset,
    );
  };
  const LINES = [
    "tested +claim held Claim of obs_a. Another customer's order came back.",
    `tested ?inconclusive · ${INCONCLUSIVE_REASON_LABELS.rate_limited} Claim of obs_b.`,
    "used −claim refuted Claim of obs_c. Does not count: its worker was refused",
  ];

  test("each says how it relates, how it came out and its claim, in one goal's view and the whole target's", async () => {
    await showEstate(linked);
    await openSheet("n_order");
    expect(all("aside .linked li")).toEqual(LINES);
    // The server sends the newest five of each relation; the rest are counted.
    expect(text("aside .unlisted")).toBe(
      "5 more not listed: these are the newest of each relation.",
    );
    await pickGoal("Whole target");
    expect(all("aside .linked li")).toEqual(LINES);
  });

  test("its link opens the observation, in the app", async () => {
    const { app } = await showEstate(linked);
    await openSheet("n_order");
    const used =
      document.querySelectorAll<HTMLAnchorElement>("aside .linked a")[2]!;
    expect(used.getAttribute("href")).toBe("/t/acme-corp/observations?o=obs_c");
    // A modified click is the browser's: a new tab, the app stays.
    expect(clickOn(used, { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(app.navItem).toBe("surface");
    expect(clickOn(used).defaultPrevented).toBe(true);
    await settle();
    expect(app.navItem).toBe("observations");
    expect(app.observations.openId).toBe("obs_c");
  });

  test("with all of them listed, or none, no line says there are more", async () => {
    await showEstate((_fake, estate) => {
      estate.assets = estate.assets.map((asset) =>
        asset.assetId === "a_order"
          ? {
              ...asset,
              testedCount: 1,
              usedCount: 0,
              observations: [link("o")],
            }
          : asset,
      );
    });
    await openSheet("n_order");
    expect(all("aside .linked li")).toHaveLength(1);
    expect(document.querySelector("aside .unlisted")).toBeNull();
    await openSheet("n_gql");
    expect(document.querySelector("aside .linked")).toBeNull();
  });
});

describe("the sheet's Scope and Assets (round estate)", () => {
  test("a host: its chip, why, the control with its reach, and its own asset", async () => {
    await showEstate();
    await openSheet("n_host");
    expect(all("aside .section-head").slice(0, 2)).toEqual([
      "Scope",
      "Assets 1",
    ]);
    expect(text("aside section[aria-label='Scope'] .scope-chip")).toBe(
      "in scope",
    );
    expect(text("aside section[aria-label='Scope'] .why")).toBe(
      "in scope: shop.test (that host only)",
    );
    expect(sheet("Scope")).toContain(`Exclude host ${HOST_LABEL_REACH}`);
    // No hand label decided this host, so there is none to clear.
    expect(sheet("Scope")).not.toContain("Clear label");
    expect(text("aside section[aria-label='Assets'] .asset-name")).toBe(HOST);
  });

  test("where an asset came from: the attempt that found it, how often, and what cites it", async () => {
    await showEstate();
    await openSheet("n_order");
    expect(text("aside section[aria-label='Assets'] .asset-name")).toBe(
      "GET /api/orders/7",
    );
    expect(text("aside section[aria-label='Assets'] .meta")).toBe(
      "endpoint · via att_01HZX9A · 3 sightings · tested by 2 · used by 1",
    );
  });

  test("an imported asset says the page it was read off, and that no worker has seen it", async () => {
    await showEstate();
    await openSheet("n_gql");
    expect(text("aside section[aria-label='Assets'] .meta")).toBe(
      "endpoint · imported from hackerone.com · not yet seen",
    );
    expect(text("aside section[aria-label='Assets'] .not-seen")).toBe(
      "not yet seen",
    );
  });

  test("a node holding nothing says whose scope it reads, and offers no asset control", async () => {
    await showEstate();
    await openRow("n_order");
    await openSheet("n_cookie");
    expect(text("aside section[aria-label='Scope'] .scope-chip")).toBe(
      "in scope",
    );
    // The cookie reads its operation's one asset: named, so "why" is not a riddle.
    expect(text("aside section[aria-label='Scope'] .why")).toBe(
      "as GET /api/orders/{id}: in scope: shop.test (that host only)",
    );
    expect(sheet("Assets")).toBe(
      "Assets 0 No asset is recorded on this node itself.",
    );
    expect(sheet("Scope")).not.toContain("Exclude host");
  });

  test("a node holding several: each asset its own card, its own state and its own control", async () => {
    const { estate } = await showEstate();
    await openRow("n_gql");
    await openRow("n_gql_type");
    await openSheet("n_gql_field");
    expect(text("aside section[aria-label='Scope'] .scope-chip")).toBe(
      "mixed scope",
    );
    expect(text("aside section[aria-label='Scope'] .why")).toBe(
      "its assets differ: each says its own below",
    );
    const cards = all("aside section[aria-label='Assets'] li");
    expect(cards).toHaveLength(2);
    expect(cards[0]).toContain("inherits host");
    expect(cards[0]).toContain(`Exclude this asset ${ASSET_LABEL_REACH}`);
    // The one a hand label excluded says so, in the contract's sentence, with its undo.
    expect(cards[1]).toContain(
      "excluded excluded by hand on this asset alone Clear label",
    );
    click(button("Clear label", "aside section[aria-label='Assets']"));
    await settle();
    await settle();
    expect(estate.labels).toEqual([
      { subject: { _tag: "asset", assetId: "a_field_2" }, state: "cleared" },
    ]);
    expect(text("aside section[aria-label='Scope'] .scope-chip")).toBe(
      "in scope",
    );
    expect(tallies()).toEqual(["In scope 5", "Excluded 1", "Not covered 1"]);
  });

  test("Exclude host from the sheet, then Clear label puts it back", async () => {
    const { estate } = await showEstate();
    await openSheet("n_host");
    click(button("Exclude host", "aside"));
    await settle();
    await settle();
    expect(text("aside section[aria-label='Scope'] .scope-chip")).toBe(
      "excluded",
    );
    // The contract's sentence, with what the label beat: the entry that put the host in.
    expect(text("aside section[aria-label='Scope'] .why")).toBe(
      "excluded by hand on shop.test, overriding shop.test (that host only)",
    );
    expect(sheet("Scope")).toContain("Include host");
    click(button("Clear label", "aside section[aria-label='Scope']"));
    await settle();
    await settle();
    expect(estate.labels).toEqual([
      { subject: { _tag: "host", host: "shop.test" }, state: "out" },
      { subject: { _tag: "host", host: "shop.test" }, state: "cleared" },
    ]);
  });

  test("an asset's Exclude from the sheet labels that asset alone", async () => {
    const { estate } = await showEstate();
    await openSheet("n_order");
    click(button("Exclude this asset", "aside"));
    await settle();
    await settle();
    expect(estate.labels).toEqual([
      { subject: { _tag: "asset", assetId: "a_order" }, state: "out" },
    ]);
    expect(sheet("Assets")).toContain(
      "excluded excluded by hand on this asset alone Clear label",
    );
  });

  test("a refusal is in the sheet too, as an alert", async () => {
    await showEstate((each) => {
      each.onLabelScope = () =>
        refused(new ScopeRefused({ reason: "not_found", detail: "gone" }));
    });
    await openSheet("n_order");
    click(button("Exclude this asset", "aside"));
    await settle();
    await settle();
    const alert = document.querySelector("aside .refusal");
    expect(clean(alert?.textContent)).toContain("gone");
    expect(alert?.getAttribute("role")).toBe("alert");
  });

  test("the whole target's view has them too", async () => {
    await showEstate();
    await pickGoal("Whole target");
    await openSheet("n_admin");
    expect(text("aside section[aria-label='Scope'] .scope-chip")).toBe(
      "excluded",
    );
    expect(text("aside section[aria-label='Scope'] .why")).toBe(
      "explicitly out of scope: admin.shop.test (that host only)",
    );
    expect(sheet("Scope")).toContain("Include host");
    expect(sheet("Assets")).toContain(ADMIN);
  });

  test("a scope that could not be read claims nothing and offers nothing", async () => {
    await showEstate((each) => {
      each.onScope = () =>
        refused(
          new TargetUnavailable({
            reason: "schema_unavailable",
            targetId: "acme-corp",
            detail: "Busy.",
          }),
        );
    });
    expect(document.querySelector(".row .scope")).toBeNull();
    expect(
      document.querySelector(".row .row-act[title*='shop.test:8080']"),
    ).toBeNull();
    await openSheet("n_host");
    expect(sheet("Scope")).toBe("Scope This target's scope could not be read.");
  });
});

describe("only the assets read fails (round display)", () => {
  const busy = () =>
    refused(
      new TargetUnavailable({
        reason: "schema_unavailable",
        targetId: "acme-corp",
        detail: "Busy.",
      }),
    );
  const UNKNOWN = ["In scope –", "Excluded –", "Not covered –"];

  test("the page says so and shows no count it does not know; Try again brings them", async () => {
    let fail = true;
    const { app } = await showEstate((fake, estate) => {
      fake.onAssets = () => (fail ? busy() : ok({ assets: estate.assets }));
    });
    expect(text(".assets-bar")).toContain(
      "The assets couldn't be read: bit's server answered 409. Busy.",
    );
    expect(tallies()).toEqual(UNKNOWN);
    // The tree's own figures are known, and stand.
    expect(text(".size")).toBe("3 hosts · 8 nodes · 8 assets");
    expect(text(`.row[data-node="n_host"] .host-assets`)).toBe("6 assets");

    // A scope filter matches nothing because nothing is known, and says that.
    click(scopeChip("uncovered"));
    await settle();
    expect(document.querySelector(".summary")).toBeNull();
    expect(text(".no-match")).toContain(
      "The scope filter needs the assets, and they couldn't be read.",
    );
    app.surfaceGraph.query = "";
    await settle();

    // The sheet does not say the node holds none.
    click(rowOf("n_order"));
    await settle();
    expect(text("aside section[aria-label='Assets']")).toBe(
      "Assets The assets couldn't be read.",
    );

    // Still failing: the bar stays, and still no zero.
    click(button("Try again"));
    await settle();
    await settle();
    expect(all(".refresh-bar")).toHaveLength(1);
    expect(tallies()).toEqual(UNKNOWN);

    fail = false;
    click(button("Try again"));
    await settle();
    await settle();
    expect(document.querySelector(".refresh-bar")).toBeNull();
    expect(tallies()).toEqual(["In scope 4", "Excluded 2", "Not covered 1"]);
    expect(text("aside section[aria-label='Assets'] .count")).toBe("1");
  });

  test("a Refresh whose assets fail keeps the last figures, tree and all, and says so", async () => {
    const { fake, estate } = await showEstate();
    estate.tree = estate.tree.map((each) =>
      each.nodeId === "n_host" ? { ...each, assetsBelow: 7 } : each,
    );
    fake.onAssets = busy;
    click(button("Refresh"));
    await settle();
    await settle();
    expect(all(".refresh-bar")).toHaveLength(1);
    expect(text(".refresh-bar")).toContain(
      "Refresh didn't work: bit's server answered 409. Busy. The tree below is from the last read.",
    );
    expect(tallies()).toEqual(["In scope 4", "Excluded 2", "Not covered 1"]);
    expect(text(`.row[data-node="n_host"] .host-assets`)).toBe("6 assets");
  });

  test("in one goal's view, a Refresh whose assets fail keeps that goal's counts too (review 1, L2)", async () => {
    const { app, fake } = await showEstate();
    expect(app.surfaceGraph.wholeTarget).toBe(false);
    const before = fake.countOf("goalSurface");
    fake.onAssets = busy;
    click(button("Refresh"));
    await settle();
    await settle();
    expect(all(".refresh-bar")).toHaveLength(1);
    // Its new counts are not even asked for: they would stand over the old tree.
    expect(fake.countOf("goalSurface")).toBe(before);
  });

  test("a first read from an earlier visit does not land over this one's (review 1, L4)", async () => {
    const { app, fake } = await showEstate();
    const graph = app.surfaceGraph;
    const release = fake.holdOne("assets");
    graph.clear();
    graph.arrive("acme-corp", {});
    await settle();
    // Away and back while that read is out; the second visit's read answers first.
    graph.clear();
    graph.arrive("acme-corp", {});
    await settle();
    await settle();
    expect(tallies()).toEqual(["In scope 4", "Excluded 2", "Not covered 1"]);
    fake.onAssets = busy;
    release();
    await settle();
    await settle();
    expect(tallies()).toEqual(["In scope 4", "Excluded 2", "Not covered 1"]);
    expect(document.querySelector(".assets-bar")).toBeNull();
  });

  test("the live re-read brings them too, and takes the bar with it", async () => {
    let fail = true;
    const { app } = await showEstate((fake, estate) => {
      fake.onAssets = () => (fail ? busy() : ok({ assets: estate.assets }));
    });
    expect(document.querySelector(".assets-bar")).not.toBeNull();
    fail = false;
    await app.surfaceGraph.assetsMoved();
    await settle();
    expect(document.querySelector(".assets-bar")).toBeNull();
    expect(tallies()).toEqual(["In scope 4", "Excluded 2", "Not covered 1"]);
  });

  test("while the first read is out the filters show no 0 either", async () => {
    const { app, fake } = await open();
    const release = fake.hold("assets");
    app.toSection("surface");
    mounted = mountInto(SurfaceGraph, { app });
    await settle();
    expect(tallies()).toEqual(UNKNOWN);
    release();
    await settle();
    await settle();
    expect(tallies()).toEqual(["In scope 0", "Excluded 0", "Not covered 0"]);
  });
});

describe("the asset counts are live (round estate, UAT item 1)", () => {
  /** A worker records one more endpoint under the order: the tree, the list, the count. */
  const oneMore = (estate: Estate): void => {
    estate.tree = estate.tree.map((each) =>
      each.nodeId === "n_host"
        ? { ...each, assetsBelow: each.assetsBelow + 1 }
        : each.nodeId === "n_order" || each.nodeId === "n_api"
          ? {
              ...each,
              assets: each.nodeId === "n_order" ? each.assets + 1 : each.assets,
              assetsBelow: each.assetsBelow + 1,
            }
          : each,
    );
    estate.assets = [
      ...estate.assets,
      endpoint("a_order_9", "n_order", "GET", "/api/orders/9"),
    ];
    estate.counts = { assets: 8, uncoveredAssets: 1 };
  };
  const armed = (clock: FakeCountdown) =>
    clock.live.filter((each) => each.ms === ASSETS_REFRESH_MS);

  test("a recorded asset moves the filter counts, the host's count, the header and the rail", async () => {
    const { app, fake, clock, estate } = await showEstate();
    const rail = mountInto(Sidebar, { app });
    await settle();
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    expect(app.navCount("surface")).toBe(7);
    // The operator opened the order, over its cookie.
    await openRow("n_order");
    expect(rowNames()).toContain("session");
    const before = reads(fake);

    oneMore(estate);
    fake.watch.send(
      liveItem({ id: "record:a1", sequence: 1, kind: "asset.recorded" }),
    );
    await settle();
    // Nothing is read on the frame itself: one timer is armed.
    expect(reads(fake)).toEqual(before);
    expect(armed(clock)).toHaveLength(1);
    armed(clock)[0]?.fire();
    await settle();
    await settle();

    expect(tallies()).toEqual(["In scope 5", "Excluded 2", "Not covered 1"]);
    expect(text(`.row[data-node="n_host"] .host-assets`)).toBe("7 assets");
    expect(text(".size")).toBe("3 hosts · 8 nodes · 9 assets");
    expect(app.navCount("surface")).toBe(8);
    expect(
      clean(rail.target.querySelector('[data-item="surface"]')?.textContent),
    ).toContain("8");
    const after = reads(fake);
    expect(after.surface - before.surface).toBe(1);
    expect(after.assets - before.assets).toBe(1);
    expect(after.target - before.target).toBe(1);
    // Behind the rows: what the operator had open stays open.
    expect(document.querySelector(".loading")).toBeNull();
    expect(rowNames()).toContain("session");
    rail.destroy();
  });

  test("a target with nothing on it gets its first rows without a reload, hosts open", async () => {
    const { fake, clock, estate } = await showEstate((_fake, each) => {
      each.tree = [];
      each.assets = [];
      each.counts = { assets: 0, uncoveredAssets: 0 };
    });
    expect(text(".empty h2")).toBe("Nothing on acme-corp yet");
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    const full = new Estate();
    estate.tree = full.tree;
    estate.assets = full.assets;
    estate.counts = full.counts;
    fake.watch.send(
      liveItem({ id: "record:a1", sequence: 1, kind: "asset.recorded" }),
    );
    await settle();
    armed(clock)[0]?.fire();
    await settle();
    await settle();
    expect(document.querySelector(".empty")).toBeNull();
    // As an arrival would arrange them: three hosts, so each starts open.
    expect(rowNames()).toEqual([
      HOST,
      "/api/orders/{id}",
      "/graphql",
      ADMIN,
      STRAY,
    ]);
    expect(tallies()).toEqual(["In scope 4", "Excluded 2", "Not covered 1"]);
  });

  test("a burst of frames is one read, and a quiet page reads nothing again", async () => {
    const { fake, clock, estate } = await showEstate();
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    const before = reads(fake);
    oneMore(estate);
    for (let index = 1; index <= 5; index += 1)
      fake.watch.send(
        liveItem({
          id: `record:a${String(index)}`,
          sequence: index,
          kind: index % 2 === 0 ? "asset.imported" : "asset.recorded",
        }),
      );
    await settle();
    expect(armed(clock)).toHaveLength(1);
    armed(clock)[0]?.fire();
    await settle();
    await settle();
    const after = reads(fake);
    expect(after.assets - before.assets).toBe(1);
    expect(after.surface - before.surface).toBe(1);
    expect(after.target - before.target).toBe(1);
    // No loop: nothing is armed once the read is done, and nothing reads by itself.
    expect(armed(clock)).toHaveLength(0);
    await settle();
    expect(reads(fake)).toEqual(after);
  });

  test("the scope changing elsewhere counts too; a record that touches no asset does not", async () => {
    const { fake, clock } = await showEstate();
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    fake.watch.send(
      liveItem({ id: "record:o1", sequence: 1, kind: "observation.recorded" }),
    );
    fake.watch.send(
      liveItem({ id: "record:i1", sequence: 2, kind: "intent.added" }),
    );
    await settle();
    expect(armed(clock)).toHaveLength(0);
    // A host label has no item kind of its own: the server sends the event's kind as the
    // headline of a `record.other`.
    fake.watch.send(
      liveItem({
        id: "record:s1",
        sequence: 3,
        kind: "record.other",
        headline: "scope.host.labelled",
      }),
    );
    await settle();
    expect(armed(clock)).toHaveLength(1);
    armed(clock)[0]?.fire();
    await settle();
    fake.watch.send(
      liveItem({ id: "record:s2", sequence: 4, kind: "scope.entry.added" }),
    );
    await settle();
    expect(armed(clock)).toHaveLength(1);
    fake.watch.send(
      liveItem({
        id: "record:x1",
        sequence: 5,
        kind: "record.other",
        headline: "constraint.approved",
      }),
    );
    await settle();
    expect(armed(clock)).toHaveLength(1);
  });

  test("assets recorded while the feed was down are on the graph once it is back (fix 1, M1)", async () => {
    const { app, fake, clock, estate } = await showEstate();
    fake.watch.send(liveCursor({ sequence: 1, caughtUp: true }));
    await settle();
    await settle();
    const before = reads(fake);

    fake.watch.close({ _tag: "ended" });
    await settle();
    oneMore(estate);
    clock.latest.fire();
    await settle();
    // What was missed arrives as history, which reads nothing by itself.
    fake.watch.send(
      liveItem({ id: "record:a2", sequence: 2, kind: "asset.recorded" }),
    );
    await settle();
    expect(armed(clock)).toHaveLength(0);
    expect(reads(fake)).toEqual(before);
    fake.watch.send(liveCursor({ sequence: 2, caughtUp: true }));
    await settle();
    await settle();

    expect(app.navCount("surface")).toBe(8);
    expect(tallies()).toEqual(["In scope 5", "Excluded 2", "Not covered 1"]);
    expect(text(`.row[data-node="n_host"] .host-assets`)).toBe("7 assets");
    const after = reads(fake);
    expect(after.surface - before.surface).toBe(1);
    expect(after.assets - before.assets).toBe(1);
    // Behind the rows, and only while the graph is the open page.
    expect(document.querySelector(".loading")).toBeNull();
    app.toSection("goals");
    await settle();
    fake.watch.close({ _tag: "ended" });
    clock.latest.fire();
    await settle();
    fake.watch.send(liveCursor({ sequence: 2, caughtUp: true }));
    await settle();
    expect(reads(fake).surface).toBe(after.surface);
  });

  test("an asset recorded while the graph's first read is out is drawn by one more read (fix 1, M1)", async () => {
    // The tree and the assets have answered; the read waits on the constraints.
    let release = (): void => {};
    const { fake, clock, estate } = await showEstate((each) => {
      release = each.holdOne("constraints");
    });
    expect(text(".loading")).toContain("Loading hosts");
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    const before = reads(fake);
    oneMore(estate);
    fake.watch.send(
      liveItem({ id: "record:a1", sequence: 1, kind: "asset.recorded" }),
    );
    await settle();
    armed(clock)[0]?.fire();
    await settle();
    // It waits for the read on its way rather than race it.
    expect(reads(fake).surface).toBe(before.surface);
    release();
    await settle();
    await settle();
    expect(tallies()).toEqual(["In scope 5", "Excluded 2", "Not covered 1"]);
    expect(reads(fake).surface - before.surface).toBe(1);
    expect(reads(fake).assets - before.assets).toBe(1);
  });

  test("the same during a Refresh, and a Refresh nothing moved under is one read", async () => {
    const { fake, clock, estate } = await showEstate();
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    await settle();
    const before = reads(fake);
    const release = fake.holdOne("constraints");
    click(document.querySelector(".refresh")!);
    await settle();
    oneMore(estate);
    fake.watch.send(
      liveItem({ id: "record:a1", sequence: 1, kind: "asset.recorded" }),
    );
    await settle();
    armed(clock)[0]?.fire();
    await settle();
    expect(reads(fake).surface - before.surface).toBe(1);
    release();
    await settle();
    await settle();
    expect(reads(fake).surface - before.surface).toBe(2);
    expect(tallies()).toEqual(["In scope 5", "Excluded 2", "Not covered 1"]);

    click(document.querySelector(".refresh")!);
    await settle();
    await settle();
    expect(reads(fake).surface - before.surface).toBe(3);
  });

  test("the history replayed on arrival re-reads nothing", async () => {
    const { fake, clock } = await showEstate();
    const before = reads(fake);
    // Before the cursor says the past has all arrived, every frame is the past.
    fake.watch.send(
      liveItem({ id: "record:a1", sequence: 1, kind: "asset.recorded" }),
    );
    fake.watch.send(
      liveItem({ id: "record:a2", sequence: 2, kind: "asset.imported" }),
    );
    await settle();
    expect(armed(clock)).toHaveLength(0);
    expect(reads(fake)).toEqual(before);
  });

  test("with the graph closed only the rail's counts are read; the graph reads when next opened", async () => {
    const { app, fake, clock, estate } = await showEstate();
    mounted?.destroy();
    mounted = undefined;
    app.toSection("goals");
    await settle();
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    const before = reads(fake);

    oneMore(estate);
    estate.counts = { assets: 8, uncoveredAssets: 2 };
    fake.watch.send(
      liveItem({ id: "record:a1", sequence: 1, kind: "asset.recorded" }),
    );
    await settle();
    armed(clock)[0]?.fire();
    await settle();
    await settle();

    const after = reads(fake);
    expect(after.target - before.target).toBe(1);
    expect(after.assets).toBe(before.assets);
    expect(after.surface).toBe(before.surface);
    expect(after.scope).toBe(before.scope);
    // The rail is right on every page: the graph's assets, and Scope's "not covered".
    expect(app.navCount("surface")).toBe(8);
    expect(app.navCount("assets")).toBe(2);
    expect(app.navUncovered("assets")).toBe(true);

    app.toSection("surface");
    await settle();
    mounted = mountInto(SurfaceGraph, { app });
    await settle();
    await settle();
    expect(reads(fake).assets - after.assets).toBe(1);
    expect(tallies()).toEqual(["In scope 5", "Excluded 2", "Not covered 1"]);
  });

  test("a read that fails keeps the numbers on screen and says so, until one succeeds (round display, review 1 L1, L3)", async () => {
    const { app, fake, clock, estate } = await showEstate();
    const answers = fake.onAssets;
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    oneMore(estate);
    fake.onAssets = () =>
      refused(
        new TargetUnavailable({
          reason: "schema_unavailable",
          targetId: "acme-corp",
          detail: "Busy.",
        }),
      );
    fake.watch.send(
      liveItem({ id: "record:a1", sequence: 1, kind: "asset.recorded" }),
    );
    await settle();
    armed(clock)[0]?.fire();
    await settle();
    await settle();
    // The tree and the assets move together or not at all: a tree one asset ahead of the
    // list under it would show a count the cards do not add up to.
    expect(tallies()).toEqual(["In scope 4", "Excluded 2", "Not covered 1"]);
    expect(text(`.row[data-node="n_host"] .host-assets`)).toBe("6 assets");
    expect(document.querySelector(".failed")).toBeNull();
    expect(all(".refresh-bar")).toHaveLength(1);
    expect(text(".refresh-bar")).toContain(
      "Refresh didn't work: bit's server answered 409. Busy. The tree below is from the last read.",
    );

    fake.onAssets = answers;
    await app.surfaceGraph.assetsMoved();
    await settle();
    expect(document.querySelector(".refresh-bar")).toBeNull();
    expect(tallies()).toEqual(["In scope 5", "Excluded 2", "Not covered 1"]);
  });

  test("a live re-read that began before a Refresh does not land over it", async () => {
    const { app, fake, estate } = await showEstate();
    const old = [...estate.assets];
    const release = fake.holdOne("assets");
    const late = app.surfaceGraph.assetsMoved();
    await settle();
    oneMore(estate);
    click(button("Refresh"));
    await settle();
    await settle();
    expect(tallies()).toEqual(["In scope 5", "Excluded 2", "Not covered 1"]);
    // The earlier read answers last, with what was true when it was asked.
    fake.onAssets = () => ok({ assets: old });
    release();
    await late;
    await settle();
    expect(tallies()).toEqual(["In scope 5", "Excluded 2", "Not covered 1"]);
  });
});
