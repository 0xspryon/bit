/**
 * The Surface graph page (SGP), mounted against a real `App` over the hand-written control
 * plane: which numbers a row shows in each view, the filter, the sheet in each view, the
 * page's place in the URL, and its empty, loading and failed states. Asserted on strings,
 * never on nodes.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  GoalNotFound,
  INCONCLUSIVE_REASON_MEANINGS,
  TargetUnavailable,
  type ConstraintView,
  type SurfaceNodeView,
  type SurfaceStructureNode,
} from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import { navItems } from "../../src/lib/mock";
import { applyPlace, parsePath, pathOf, placeOf } from "../../src/lib/place";
import SurfaceGraph from "../../src/lib/screens/SurfaceGraph.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  emptyScope,
  goalView,
  ok,
  refused,
  targetSummary,
  targetView,
} from "../fakeServer";

import { click, mountInto, press, settle, type Mounted } from "./dom";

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
  fake.surfaceTree = { nodes: TREE };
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
  fake.goalSurfaces.set("goal_1", { goalId: "goal_1", nodes: GOAL_1 });
  fake.goalSurfaces.set("goal_old", {
    goalId: "goal_old",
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
  const fake = fakeWith(setup);
  fake.onTarget = (_baseUrl, targetId) =>
    ok(targetView(targetSummary({ id: targetId, name: targetId })));
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  return { app, fake };
};

const show = async (setup?: (fake: FakeServer) => void) => {
  const { app, fake } = await open(setup);
  app.toSection("surface");
  await settle();
  mounted = mountInto(SurfaceGraph, { app });
  await settle();
  await settle();
  return { app, fake };
};

describe("the Surface graph rail item", () => {
  test("it sits right after Goals and carries no count", () => {
    const ids = navItems.map((item) => item.id);
    expect(ids[ids.indexOf("goals") + 1]).toBe("surface");
    const item = navItems.find((each) => each.id === "surface");
    expect(item?.label).toBe("Surface graph");
    expect(item?.placeholderRows).toBeUndefined();
  });
});

describe("one goal's view", () => {
  test("it opens on the most recent running goal, with Q, Obs and Int", async () => {
    await show();
    expect(text(".picker .trigger-goal")).toBe("IDOR across customers");
    expect(all(".head [role='columnheader']")).toEqual([
      "Node IDOR across customers",
      "Q",
      "Obs",
      "Int",
    ]);
    expect(text(".size")).toBe("2 hosts · 7 nodes");
  });

  test("every count is the node's own; a collapsed row adds what is below, for Obs only", async () => {
    await show();
    // Hosts start open (two hosts); the order starts closed, over its cookie.
    expect(cells("n_host")).toEqual(["·", "·", "·"]);
    expect(cells("n_order")).toEqual(["1", "2 · 1 below", "1"]);
    expect(rowOf("n_order").querySelector(".own.warn")?.textContent).toBe("1");
    // Opened, the order's own number stands alone and the cookie shows its own.
    click(rowOf("n_order").querySelector(".chevron button")!);
    await settle();
    expect(cells("n_order")).toEqual(["1", "2", "1"]);
    expect(cells("n_cookie")).toEqual(["·", "1", "·"]);
  });

  test("a collapsed host rolls up observations but never questions or intents", async () => {
    await show();
    click(rowOf("n_host").querySelector(".chevron button")!);
    await settle();
    expect(cells("n_host")).toEqual(["·", "3 below", "·"]);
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

  test("an excluded host is marked out of scope and keeps its place", async () => {
    await show();
    expect(rowOf("n_admin").className).toContain("out");
    expect(text(`.row[data-node="n_admin"] .out-badge`)).toBe("out of scope");
    expect(rowNames().at(-1)).toBe(ADMIN);
  });

  test("another goal reads its own numbers", async () => {
    await show();
    await pickGoal("Session handling");
    expect(cells("n_order")).toEqual(["·", "7 · 1 below", "1"]);
  });
});

describe("the whole target", () => {
  test("its columns are Assets and Obs, read from the target's tree", async () => {
    await show();
    await pickGoal("Whole target");
    expect(all(".head [role='columnheader']")).toEqual([
      "Node whole target",
      "Assets",
      "Obs",
    ]);
    // A collapsed row shows the tree's on-or-below totals as they are: "in all".
    expect(cells("n_order")).toEqual(["1 · 2 in all", "4 · 5 in all"]);
    expect(cells("n_host")).toEqual(["1", "·"]);
    click(rowOf("n_host").querySelector(".chevron button")!);
    await settle();
    expect(cells("n_host")).toEqual(["1 · 6 in all", "6 in all"]);
  });

  test("the legend says what each view's roll-up is: below for one goal, in all for the whole target", async () => {
    await show();
    expect(text(".legend .legend-text")).toBe(
      "Q open questions Obs observations on the node · below, on collapsed rows Int unfinished intents",
    );
    await pickGoal("Whole target");
    expect(text(".legend .legend-text")).toBe(
      "Assets hosts and endpoints recorded on the node · in all, on or below it, on collapsed rows Obs observations on the node · in all, on or below it, on collapsed rows",
    );
    expect(text(".legend")).not.toContain("below,");
  });

  test("only the Has observations and Untouched chips show", async () => {
    await show();
    expect(all(".chip")).toEqual([
      "?Open question",
      "Unfinished intent",
      "Has observations",
      "Untouched",
    ]);
    await pickGoal("Whole target");
    expect(all(".chip")).toEqual(["Has observations", "Untouched"]);
  });

  test("a per-goal filter matches nothing and says why", async () => {
    await show();
    await pickGoal("Whole target");
    await type("has:question");
    expect(text(".no-match")).toBe(
      "No node matches this filter. Questions and intents are kept per goal. Pick a goal to filter on them. Clear filters Esc",
    );
  });
});

describe("switching goal (SGP fix 1, M1)", () => {
  /** Every figure the order's row and the sheet show, as one string. */
  const orderCells = () => cells("n_order").join(" | ");

  test("while the new goal's tree loads, its name is up and its cells show loading, not the last view's figures", async () => {
    const { fake } = await show();
    expect(orderCells()).toBe("1 | 2 · 1 below | 1");
    const release = fake.hold("goalSurface");
    await pickGoal("Session handling");
    expect(text(".picker .trigger-goal")).toBe("Session handling");
    expect(text(".head .goal-chip")).toBe("Session handling");
    // No figure at all: neither IDOR's nor the whole target's (4 on the order).
    expect(rowOf("n_order").querySelectorAll(".cell.num.pending").length).toBe(
      3,
    );
    expect(cells("n_order")).toEqual(["", "", ""]);
    expect(rowOf("n_order").querySelector(".own, .below, .zero")).toBeNull();
    expect(rowOf("n_admin").querySelector(".own, .below, .zero")).toBeNull();
    release();
    await settle();
    await settle();
    expect(rowOf("n_order").querySelector(".cell.pending")).toBeNull();
    expect(orderCells()).toBe("· | 7 · 1 below | 1");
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
    expect(orderCells()).toBe("1 | 2 · 1 below | 1");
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
      "Questions 1 | Intents 1 | Observations 3 | Constraints 2",
    );
    // Held: IDOR's records are not shown under Session handling's name.
    let release = fake.hold("goalSurface");
    await pickGoal("Session handling");
    expect(text("aside")).not.toContain("A request without a session");
    expect(all("aside .section-head")).toEqual([
      "Questions",
      "Intents",
      "Observations",
      "Constraints 2",
    ]);
    expect(all("aside .empty").slice(0, 3)).toEqual([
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
      "Questions 0 | Intents 0 | Observations 0 | Constraints 2",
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
  const IDOR = "1 | 2 · 1 below | 1";
  const SESSION = "· | 7 · 1 below | 1";
  const RATE = "· | 3 · 1 below | ·";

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
      "Questions 1 | Intents 1 | Observations 3 | Constraints 2",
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
      "Questions | Intents | Observations | Constraints 2",
    );
    expect(all("aside .empty").slice(0, 3).join(" | ")).toBe(
      "Reading… | Reading… | Reading…",
    );
    release();
    await settle();
    await settle();
    expect(all("aside .section-head").join(" | ")).toBe(
      "Questions 0 | Intents 0 | Observations 0 | Constraints 2",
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
    expect(all("aside .section-head")[0]).toBe(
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
      fake.surfaceTree = { nodes: many(120) };
      fake.goalSurfaces.set("goal_1", { goalId: "goal_1", nodes: [] });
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
      "Assets 1 · 2 in all",
      "Obs 4 · 5 in all",
    ]);
    expect(all("aside .section-head")).toEqual(["Constraints 2"]);
    expect(text("aside .per-goal")).toBe(
      "Questions, intents and observations are kept per goal. Pick a goal to see them here. Pick a goal",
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
    expect(all("aside .tile")[1]).toBe("Obs 4 · 5 in all");
  });
});

describe("states", () => {
  test("an empty target says how nodes arrive and offers Go to Goals", async () => {
    const { app } = await show((fake) => {
      fake.surfaceTree = { nodes: [] };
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
          : ok({ nodes: TREE });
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
    expect(fake.calls.filter((call) => call.method === "surface").length).toBe(
      2,
    );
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
          : ok({ nodes: TREE });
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
