/**
 * What was reached through a host on the Surface graph (round contexts3, A24), mounted
 * against a real `App` over the hand-written control plane: the rows and their marks, the
 * chip and its empty state, the sheet with its ways in and Withdraw, the keyboard and the
 * address, and what moves while the page is open. Asserted on strings, never on nodes.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  CONNECTION_WITHDRAWN_HEADLINE,
  ConnectionWithdrawRefused,
  TargetUnavailable,
  type SurfaceContextView,
} from "@bit/contracts";

import {
  App,
  ASSETS_REFRESH_MS,
  OBSERVATIONS_REFRESH_MS,
} from "../../src/lib/app.svelte";
import { applyPlace, parsePath, pathOf, placeOf } from "../../src/lib/place";
import SurfaceGraph from "../../src/lib/screens/SurfaceGraph.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  emptyScope,
  goalView,
  liveCursor,
  liveItem,
  ok,
  refused,
  targetSummary,
  targetView,
  unreachable,
} from "../fakeServer";
import {
  DATABASE,
  LAB,
  PREVIEWS,
  PRINT_ROOM,
  REACHED,
  REACHED_TREE,
  SHOP_OUT,
  seen,
  thing,
  viewOf,
  way,
} from "../reachedFixtures";

import { click, mountInto, press, settle, type Mounted } from "./dom";

let mounted: Mounted | undefined;
afterEach(() => {
  mounted?.destroy();
  mounted = undefined;
});

const flat = (node: Element | null): string =>
  (node?.textContent ?? "").replace(/\s+/gu, " ").trim();
const text = (selector: string): string =>
  flat(document.querySelector(selector));
const all = (selector: string): string[] =>
  [...document.querySelectorAll(selector)].map(flat);
const rowOf = (id: string): HTMLElement => {
  const found = document.querySelector<HTMLElement>(`.row[data-node="${id}"]`);
  if (found === null) throw new Error(`no row ${id}`);
  return found;
};
const rowIds = (): string[] =>
  [...document.querySelectorAll<HTMLElement>(".row")].map(
    (row) => row.dataset["node"] ?? "",
  );
const cells = (id: string): string[] =>
  [...rowOf(id).querySelectorAll(".cell:not(.node)")].map(flat);
const marks = (selector: string): (string | undefined)[] =>
  [...document.querySelectorAll<HTMLElement>(`${selector} [data-mark]`)].map(
    (mark) => mark.dataset["mark"],
  );
const button = (words: string, within = "body"): HTMLButtonElement => {
  const found = [
    ...document.querySelectorAll<HTMLButtonElement>(`${within} button`),
  ].find((each) => flat(each) === words);
  if (found === undefined) throw new Error(`no button "${words}"`);
  return found;
};
const chip = (): HTMLButtonElement => {
  const found = document.querySelector<HTMLButtonElement>(
    '[aria-label="Reached filter"] button',
  );
  if (found === null) throw new Error("no chip");
  return found;
};
/** What holds the keyboard focus. */
const active = (): HTMLElement | null =>
  document.activeElement instanceof HTMLElement ? document.activeElement : null;
const PANEL = '[aria-label="Reached through a host"]';
const seenOf = (observation: string): string =>
  `${PANEL} [data-seen$=":${observation}"]`;

const write = async (words: string): Promise<void> => {
  const field = document.querySelector<HTMLTextAreaElement>(
    `${PANEL} textarea`,
  );
  if (field === null) throw new Error("no form");
  field.value = words;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
};

const open = async (setup: (fake: FakeServer) => void = () => {}) => {
  const fake = new FakeServer();
  fake.surfaceTree = { nodes: REACHED_TREE, counts: [], unplacedPositives: 0 };
  fake.onTarget = (_url, id) => ok(targetView(targetSummary({ id, name: id })));
  fake.onGoals = () =>
    ok({
      goals: [
        goalView({
          goalId: "goal_1",
          title: "Solve this lab.",
          status: "running",
          createdAt: 2,
        }),
        goalView({
          goalId: "goal_2",
          title: "Another goal",
          status: "paused",
          createdAt: 1,
        }),
      ],
    });
  fake.onScope = () => ok(emptyScope());
  fake.onSurfaceContexts = (_url, _target, goal) => ok(viewOf(goal ?? null));
  setup(fake);
  const clock = new FakeCountdown();
  const app = new App(fake, clock);
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("lab");
  await settle();
  return { app, fake, clock };
};
const showAt = async (path: string, setup?: (fake: FakeServer) => void) => {
  const each = await open(setup);
  await applyPlace(each.app, parsePath(path));
  await settle();
  mounted = mountInto(SurfaceGraph, { app: each.app });
  await settle();
  await settle();
  return each;
};
const show = (setup?: (fake: FakeServer) => void) =>
  showAt("/t/lab/surface", setup);

/** The server's answer from now on: these, in either view. */
const answer = (
  fake: FakeServer,
  contexts: readonly SurfaceContextView[],
): void => {
  fake.onSurfaceContexts = (_url, _target, goal) =>
    ok(viewOf(goal ?? null, contexts));
};
const NEW = thing("ctx_new", "queue", { address: "127.0.0.1:6379" });

const record = (sequence: number, kind: string, headline = "") =>
  liveItem({
    id: `record:r${String(sequence)}`,
    sequence,
    kind: kind as "observation.recorded",
    headline,
  });
const fire = async (clock: FakeCountdown): Promise<void> => {
  for (const each of clock.live.filter(
    (one) => one.ms === OBSERVATIONS_REFRESH_MS || one.ms === ASSETS_REFRESH_MS,
  ))
    each.fire();
  await settle();
  await settle();
};

describe("the rows (R1, R2)", () => {
  test("they stand after the endpoints, with kind, address, status, impact and what agents may do", async () => {
    await show();
    expect(rowIds().slice(0, 9)).toEqual([
      "n_lab",
      "n_previews",
      "n_out",
      "n_users",
      "n_lab+reached",
      "ctx_print",
      "ctx_print+reached",
      "ctx_backend",
      "ctx_files",
    ]);
    expect(flat(rowOf("n_lab+reached"))).toBe(
      "Reached through this host 3 Kind Address Status Impact Agents may",
    );
    expect(cells("ctx_print")).toEqual([
      "Internal service",
      "127.0.0.1:4310",
      "Observed",
      "Impact demonstrated",
      "Full access its own option",
    ]);
    expect(cells("ctx_backend")).toEqual([
      "Internal service",
      "address unknown",
      "Suspected",
      "Impact unknown",
      "Report only follows the target",
    ]);
    // A file server has no address to know.
    expect(cells("ctx_files").slice(0, 2)).toEqual(["File server", ""]);
    expect(marks('[data-node="ctx_board"]')).toEqual([
      "disputed",
      "impact disputed",
    ]);
    expect(marks('[data-node="ctx_mail"]')).toEqual([
      "not reached",
      "impact unknown",
    ]);
    expect(text('[data-node="ctx_print"] .via')).toBe(
      "via POST /api/previews · GET /shop/out",
    );
  });

  test("they are in no count, and carry no Exclude or Include, nor the words kept for the code", async () => {
    await show();
    expect(text(".size")).toBe("2 hosts · 6 nodes · 2 assets");
    expect(document.querySelector(".row.reached .row-act")).toBeNull();
    expect(document.body.textContent).not.toMatch(
      /permission|vantage|relationship|\bcontexts?\b/iu,
    );
  });

  test("a service's own open under it, and say no way in (correction 2)", async () => {
    await show();
    click(rowOf("ctx_print+reached"));
    await settle();
    expect(flat(rowOf("ctx_print+reached"))).toBe(
      "Reached through this service 1",
    );
    expect(rowIds()[7]).toBe("ctx_db");
    expect(rowOf("ctx_db").querySelector(".via")).toBeNull();
    expect(rowOf("ctx_db").getAttribute("aria-level")).toBe("5");
  });

  test("another goal's says so, in place of a status and an impact (correction 4)", async () => {
    await show();
    expect(text('[data-node="ctx_images"] .other-goal')).toBe(
      "recorded by another goal",
    );
    expect(cells("ctx_images").slice(2)).toEqual([
      "",
      "",
      "Report only follows the target",
    ]);
    expect(flat(chip())).toBe("Reached through hosts 7");
  });

  test("many ways in: two are named, the rest counted; a long name keeps its whole on hover", async () => {
    const name = "a very long name ".repeat(12).trim();
    await show((fake) =>
      answer(fake, [
        thing("ctx_many", name, {
          status: "observed",
          waysIn: Array.from({ length: 20 }, (_, at) =>
            way(`r${String(at)}`, { path: `GET ${LAB}/p${String(at)}` }),
          ),
        }),
      ]),
    );
    expect(text('[data-node="ctx_many"] .via')).toBe(
      "via GET /p0 · GET /p1 +18 more",
    );
    expect(
      rowOf("ctx_many").querySelector(".thing-name")?.getAttribute("title"),
    ).toBe(name);
    expect(cells("ctx_many")[2]).toBe("Observed");
    click(rowOf("ctx_many"));
    await settle();
    expect(all(`${PANEL} .way`)).toHaveLength(20);
  });

  test("a target without any looks as before: no heading, the chip at 0", async () => {
    await show((fake) => answer(fake, []));
    expect(rowIds()).toEqual(REACHED_TREE.map((node) => node.nodeId));
    expect(document.querySelector(".row.heading, .row.reached")).toBeNull();
    expect(flat(chip())).toBe("Reached through hosts 0");
  });
});

describe("the chip and the filter (R5, R14)", () => {
  test("it leaves only them, every level, their hosts dimmed", async () => {
    await show();
    click(chip());
    await settle();
    expect(chip().getAttribute("aria-pressed")).toBe("true");
    expect(rowIds()).toEqual([
      "n_lab",
      "n_lab+reached",
      "ctx_print",
      "ctx_print+reached",
      "ctx_db",
      "ctx_backend",
      "ctx_files",
      "n_shop",
      "n_shop+reached",
      "ctx_board",
      "ctx_mail",
      "ctx_images",
    ]);
    expect(rowOf("n_lab").className).toContain("context");
    expect(document.querySelector(".summary")).toBeNull();
    const field = document.querySelector<HTMLInputElement>(
      'input[aria-label="Filter nodes"]',
    )!;
    field.value = "has:reached host:shop";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(text(".summary")).toBe("3 reached through hosts · 2 filters");
    click(button("Untouched"));
    await settle();
    expect(document.querySelector(".row")).toBeNull();
  });

  test("nothing yet: the empty state says what would show, and clears the filter", async () => {
    await show((fake) => answer(fake, []));
    click(chip());
    await settle();
    expect(text('[data-part="nothing-reached"]')).toBe(
      "Nothing reached through a host yet When a bug in a host lets agents reach a service or files behind it, it shows here. Clear filter",
    );
    click(button("Clear filter"));
    await settle();
    expect(rowIds()).toHaveLength(REACHED_TREE.length);
  });

  test("a read that fails says so, keeps the tree, and is not read as none", async () => {
    const { fake } = await show((each) => {
      each.onSurfaceContexts = () => unreachable("offline");
    });
    expect(text(".reached-bar")).toContain(
      "What was reached through hosts couldn't be read: bit's server did not answer.",
    );
    expect(rowIds()).toHaveLength(REACHED_TREE.length);
    expect(flat(chip())).toBe("Reached through hosts –");
    click(chip());
    await settle();
    expect(document.querySelector('[data-part="nothing-reached"]')).toBeNull();
    answer(fake, REACHED);
    click(button("Try again", ".reached-bar"));
    await settle();
    await settle();
    expect(document.querySelector(".reached-bar")).toBeNull();
    expect(flat(chip())).toBe("Reached through hosts 7");
  });
});

describe("the sheet (R6, R7)", () => {
  test("its marks, its fields and every way in with its observations", async () => {
    await show();
    click(rowOf("ctx_print"));
    await settle();
    expect(text(`${PANEL} .crumbs`)).toBe(
      "lab.example:443 › reached through this host",
    );
    expect(text(`${PANEL} h2`)).toBe("print room");
    expect(text(`${PANEL} .state`)).toBe("Observed Impact demonstrated");
    expect(all(`${PANEL} dt, ${PANEL} dd`)).toEqual([
      "Kind",
      "Internal service",
      "Address",
      "127.0.0.1:4310",
      "What was reached",
      "GET /tags/{id}",
    ]);
    expect(text(`${PANEL} h3`)).toBe("Ways in 2");
    expect(all(`${PANEL} .way header`)).toEqual([
      "POST /api/previews Observed",
      "GET /shop/out Unproven",
    ]);
    expect(text(seenOf("obs_75"))).toBe(
      "#75 Reached it 1h Claim 75. Withdraw…",
    );
    expect(text(seenOf("obs_64"))).toBe(
      "#64 Showed impact waiting for a check 1h Claim 64. Withdraw…",
    );
    expect(text(seenOf("obs_61"))).toBe(
      "#61 Reached it 1h Claim 61. Dismissed · by the triager: “Same page twice.”",
    );
    expect(text(seenOf("obs_58"))).toBe(
      "#58 Reached it 58m Claim 58. Withdrawn · by you, 1h ago: “It was a copy.”",
    );
    expect(document.querySelector(`${seenOf("obs_58")} .claim.gone`)).not.toBe(
      null,
    );
    expect(
      document.querySelector(`${seenOf("obs_75")} .seq`)?.getAttribute("href"),
    ).toBe("/t/lab/observations?o=obs_75");
  });

  test("a service's way in is the service in front, by name and as a link (correction 2)", async () => {
    const { app } = await showAt("/t/lab/surface?reached=ctx_db");
    expect(text(`${PANEL} .crumbs`)).toBe(
      "lab.example:443 › print room › reached through this service",
    );
    expect(text(`${PANEL} .way header`)).toBe("print room Suspected");
    expect(text(`${PANEL} dd:last-child`)).toBe("Nothing yet");
    // The link opened every heading on the way to its row.
    expect(rowOf("ctx_db").getAttribute("aria-selected")).toBe("true");
    click(document.querySelector(`${PANEL} .way header a`)!);
    await settle();
    expect(app.surfaceGraph.selectedReached).toBe("ctx_print");
  });

  test("another goal's: the target's fields, the ways in without a status, one sentence (correction 4)", async () => {
    await show();
    click(rowOf("ctx_images"));
    await settle();
    expect(text(`${PANEL} [data-part="other-goal"]`)).toBe(
      "This goal has no observations of it: the whole-target view shows them.",
    );
    expect(marks(PANEL)).toEqual([]);
    expect(all(`${PANEL} dt`)).toEqual(["Kind"]);
    expect(all(`${PANEL} .way`)).toEqual(["GET /status"]);
  });

  test("the whole target reads every goal's, each with its goal (correction 5)", async () => {
    const { app, fake } = await showAt("/t/lab/surface?goal=whole");
    expect(fake.calls.at(-1)?.method === undefined).toBe(false);
    expect(app.surfaceGraph.reached?.goalId).toBeNull();
    click(rowOf("ctx_print"));
    await settle();
    expect(text(`${seenOf("obs_75")} .goal`)).toBe("Solve this lab.");
  });

  test("a goal switch shows nothing under the new name until its own answer lands", async () => {
    const { app, fake } = await show();
    fake.onSurfaceContexts = () =>
      ok(viewOf("goal_2", [{ ...PRINT_ROOM, status: "suspected" }]));
    const land = fake.hold("surfaceContexts");
    void app.surfaceGraph.chooseGoal("goal_2");
    await settle();
    // What agents may do with it is the target's, whichever goal is chosen.
    expect(cells("ctx_print").slice(2)).toEqual([
      "",
      "",
      "Full access its own option",
    ]);
    click(rowOf("ctx_print"));
    await settle();
    expect(text(`${PANEL} [aria-labelledby="agents-may"] .now`)).toBe(
      "Test it like any host in scope, but only through the way in.",
    );
    expect(
      rowOf("ctx_print").querySelectorAll('[aria-label="loading"]').length,
    ).toBe(2);
    land();
    await settle();
    expect(cells("ctx_print")[2]).toBe("Suspected");
  });

  test("what was reached there: five, then all", async () => {
    const reached = Array.from(
      { length: 12 },
      (_, at) => `GET /r${String(at)}`,
    );
    await show((fake) => answer(fake, [{ ...PRINT_ROOM, reached }]));
    click(rowOf("ctx_print"));
    await settle();
    expect(all(`${PANEL} .places li`)).toEqual(reached.slice(0, 5));
    click(button("Show all 12", PANEL));
    await settle();
    expect(all(`${PANEL} .places li`)).toEqual(reached);
  });
});

describe("Withdraw (R13)", () => {
  const openForm = async () => {
    click(rowOf("ctx_print"));
    await settle();
    click(document.querySelector(`${seenOf("obs_75")} .withdraw`)!);
    await settle();
  };

  test("needs a reason, sends it for that part alone, and the page shows it taken back", async () => {
    const { fake } = await show();
    await openForm();
    expect(active()?.tagName).toBe("TEXTAREA");
    expect(button("Withdraw", PANEL).disabled).toBe(true);
    await write("   ");
    expect(button("Withdraw", PANEL).disabled).toBe(true);
    await write(" Not the print room. ");
    const taken = {
      ...PRINT_ROOM,
      status: "disputed" as const,
      waysIn: PRINT_ROOM.waysIn.map((each) => ({
        ...each,
        observations: each.observations.map((one) =>
          one.observationId === "obs_75"
            ? {
                ...one,
                withdrawn: { at: Date.now(), reason: "Not the print room." },
              }
            : one,
        ),
      })),
    };
    answer(fake, [taken]);
    click(button("Withdraw", PANEL));
    await settle();
    await settle();
    expect(
      fake.calls.find((call) => call.method === "withdrawConnection")?.args,
    ).toEqual([
      expect.any(String),
      "lab",
      {
        relationshipId: "rel_previews",
        observationId: "obs_75",
        reason: "Not the print room.",
      },
    ]);
    expect(document.querySelector(`${PANEL} textarea`)).toBeNull();
    expect(text(seenOf("obs_75"))).toContain(
      "Withdrawn · by you, just now: “Not the print room.”",
    );
    expect(text(`${PANEL} .state`)).toContain("Disputed");
    expect(active()?.textContent).toBe("#75");
  });

  test("refused: the server's own sentence, the text kept", async () => {
    await show((fake) => {
      fake.onWithdrawConnection = () =>
        refused(
          new ConnectionWithdrawRefused({ detail: "Not withdrawn: why not." }),
        );
    });
    await openForm();
    await write("A reason.");
    click(button("Withdraw", PANEL));
    await settle();
    expect(text(`${PANEL} .refusal`)).toBe("Not withdrawn: why not.");
    expect(
      document.querySelector<HTMLTextAreaElement>(`${PANEL} textarea`)?.value,
    ).toBe("A reason.");
  });

  test("no answer: it is not known whether it was withdrawn, the text kept", async () => {
    await show((fake) => {
      fake.onWithdrawConnection = () => unreachable("Connection refused");
    });
    await openForm();
    await write("A reason.");
    click(button("Withdraw", PANEL));
    await settle();
    expect(text(`${PANEL} .refusal`)).toBe(
      "No server answered, so it is not known whether it was withdrawn. Refresh shows it.",
    );
    expect(document.querySelector("textarea")?.value).toBe("A reason.");
  });

  test("a written reason survives a live re-read, a press beside the sheet, and Esc closes only the form", async () => {
    const { app, fake, clock } = await show();
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    await openForm();
    await write("Half a rea");
    document.querySelector("textarea")?.focus();
    answer(fake, [
      {
        ...PRINT_ROOM,
        waysIn: PRINT_ROOM.waysIn.map((each) => ({
          ...each,
          observations: [seen(80), ...each.observations],
        })),
      },
    ]);
    fake.watch.send(record(1, "observation.recorded"));
    await settle();
    await fire(clock);
    expect(all(`${PANEL} .seq`)).toContain("#80");
    click(document.querySelector(".page-head h1")!);
    await settle();
    expect(document.querySelector("textarea")?.value).toBe("Half a rea");
    expect(active()?.tagName).toBe("TEXTAREA");
    press("Escape");
    await settle();
    expect(document.querySelector("textarea")).toBeNull();
    expect(app.surfaceGraph.selectedReached).toBe("ctx_print");
  });
});

describe("keyboard and address (correction 10)", () => {
  test("the arrows walk through them; → ← open and close a heading; the sheet follows", async () => {
    const { app } = await show();
    rowOf("n_users").focus();
    await settle();
    press("ArrowDown");
    await settle();
    expect(active()?.dataset["node"]).toBe("n_lab+reached");
    press("ArrowLeft");
    await settle();
    expect(rowOf("n_lab+reached").getAttribute("aria-expanded")).toBe("false");
    press("ArrowRight");
    await settle();
    press("ArrowDown");
    await settle();
    press("Enter");
    await settle();
    expect(app.surfaceGraph.selectedReached).toBe("ctx_print");
    press("ArrowDown");
    await settle();
    press("ArrowDown");
    await settle();
    expect(app.surfaceGraph.selectedReached).toBe("ctx_backend");
    press("ArrowLeft");
    await settle();
    expect(active()?.dataset["node"]).toBe("n_lab+reached");
    press("Escape");
    await settle();
    expect(app.surfaceGraph.selectedReached).toBe("");
    expect(active()?.dataset["node"]).toBe("ctx_backend");
  });

  test("an open one has its own address, and it comes back from it", async () => {
    const { app } = await show();
    click(rowOf("ctx_files"));
    await settle();
    const path = pathOf(placeOf(app));
    expect(path).toBe("/t/lab/surface?goal=goal_1&reached=ctx_files");
    mounted?.destroy();
    await showAt(path);
    expect(text(`${PANEL} h2`)).toBe("app files");
  });

  test("an address nothing holds says so, until it is dismissed", async () => {
    const { app } = await showAt("/t/lab/surface?reached=ctx_gone");
    expect(text('[data-part="unknown"]')).toBe(
      "This link opens something reached through a host that this target has no record of. Dismiss",
    );
    expect(document.querySelector(PANEL)).toBeNull();
    press("Escape");
    await settle();
    expect(document.querySelector('[data-part="unknown"]')).toBeNull();
    expect(pathOf(placeOf(app))).toBe("/t/lab/surface?goal=goal_1");
  });

  test("a link to one recorded since the last visit: no notice while the page is read again, then its rows open down to it", async () => {
    const { app, fake } = await show();
    app.toSection("observations");
    await settle();
    answer(fake, [
      ...REACHED,
      NEW,
      { ...thing("ctx_deep", "store"), behind: { contextId: "ctx_new" } },
    ]);
    const land = fake.holdOne("surfaceContexts");
    await applyPlace(app, parsePath("/t/lab/surface?reached=ctx_deep"));
    await settle();
    expect(app.surfaceGraph.reachedGraph.byId.has("ctx_deep")).toBe(false);
    expect(document.querySelector('[data-part="unknown"]')).toBeNull();
    land();
    await settle();
    await settle();
    expect(document.querySelector('[data-part="unknown"]')).toBeNull();
    expect(text(`${PANEL} h2`)).toContain("store");
    expect(rowIds()).toContain("ctx_deep");
    // Opened once: a heading the operator closes stays closed when more comes in.
    click(rowOf("ctx_new+reached"));
    await settle();
    await app.surfaceGraph.reachedMoved();
    await settle();
    expect(rowIds()).not.toContain("ctx_deep");
  });

  test("a way in opens that endpoint, from the row and from the sheet", async () => {
    const { app } = await show();
    const link = rowOf("ctx_print").querySelector(".via a")!;
    expect(link.getAttribute("href")).toBe(
      `/t/lab/surface?${new URLSearchParams({ goal: "goal_1", node: PREVIEWS }).toString()}`,
    );
    click(link);
    await settle();
    expect(app.surfaceGraph.selected).toBe(PREVIEWS);
    expect(document.querySelector(PANEL)).toBeNull();
    click(rowOf("ctx_print"));
    await settle();
    expect(app.surfaceGraph.selected).toBe("");
    click(document.querySelectorAll(`${PANEL} .way header a`)[1]!);
    await settle();
    expect(app.surfaceGraph.selected).toBe(SHOP_OUT);
  });
});

describe("while the page is open", () => {
  const live = async (setup?: (fake: FakeServer) => void) => {
    const each = await show(setup);
    each.fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    await settle();
    return each;
  };

  test.each([
    ["observation.recorded", ""],
    ["triage.dismissed", ""],
    ["record.other", CONNECTION_WITHDRAWN_HEADLINE],
    ["goal.reads.linked", ""],
    ["goal.reads.unlinked", ""],
    // One declared a gRPC method moves the way in it was.
    ["asset.recorded", ""],
  ])("%s %s reads them again, once per burst", async (kind, headline) => {
    const { fake, clock } = await live();
    const before = fake.countOf("surfaceContexts");
    answer(fake, [...REACHED, NEW]);
    fake.watch.send(record(1, kind, headline));
    fake.watch.send(record(2, kind, headline));
    await settle();
    await fire(clock);
    expect(fake.countOf("surfaceContexts")).toBe(before + 1);
    expect(cells("ctx_new")[1]).toBe("127.0.0.1:6379");
    expect(flat(chip())).toBe("Reached through hosts 8");
  });

  test("another record reads nothing", async () => {
    const { fake, clock } = await live();
    const before = fake.countOf("surfaceContexts");
    fake.watch.send(record(1, "record.other", "Something else"));
    await settle();
    await fire(clock);
    expect(fake.countOf("surfaceContexts")).toBe(before);
  });

  test("one on an endpoint the tree does not hold yet brings the tree with it", async () => {
    const { fake, clock } = await live();
    const path = `GET ${LAB}/new`;
    answer(fake, [...REACHED, { ...NEW, waysIn: [way("rel_new", { path })] }]);
    fake.surfaceTree = {
      ...fake.surfaceTree,
      nodes: [
        ...REACHED_TREE,
        { ...REACHED_TREE[1]!, nodeId: "n_new", path, key: "GET" },
      ],
    };
    fake.watch.send(record(1, "observation.recorded"));
    await settle();
    await fire(clock);
    expect(rowIds()).toContain("n_new");
    expect(rowIds()).toContain("ctx_new");
  });

  test("what came while the feed was down is there once it is back, the sheet still open", async () => {
    const { app, fake, clock } = await live();
    click(rowOf("ctx_print"));
    await settle();
    fake.watch.close({ _tag: "ended" });
    await settle();
    answer(fake, [{ ...PRINT_ROOM, status: "disputed" }, DATABASE, NEW]);
    clock.latest.fire();
    await settle();
    fake.watch.send(record(1, "observation.recorded"));
    fake.watch.send(liveCursor({ sequence: 1, caughtUp: true }));
    await settle();
    await settle();
    await settle();
    expect(rowIds()).toContain("ctx_new");
    expect(app.surfaceGraph.selectedReached).toBe("ctx_print");
    expect(text(`${PANEL} .state`)).toContain("Disputed");
  });

  test("the first catch-up reads them too: one recorded while the page first read", async () => {
    const { fake } = await show();
    answer(fake, [...REACHED, NEW]);
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    await settle();
    expect(rowIds()).toContain("ctx_new");
  });

  test("one recorded while the page's first read is under way is not lost", async () => {
    const { app, fake } = await open();
    const land = fake.holdOne("surfaceContexts");
    const arriving = applyPlace(app, parsePath("/t/lab/surface"));
    await settle();
    expect(app.surfaceGraph.readState).toBe("loading");
    await app.surfaceGraph.reachedMoved();
    land();
    await arriving;
    answer(fake, [...REACHED, NEW]);
    await settle();
    await settle();
    expect(app.surfaceGraph.reached?.contexts).toHaveLength(8);
  });

  test("an older answer that lands last is dropped", async () => {
    const { app, fake } = await live();
    const landFirst = fake.holdOne("surfaceContexts");
    void app.surfaceGraph.reachedMoved();
    await settle();
    answer(fake, [...REACHED, NEW]);
    await app.surfaceGraph.reachedMoved();
    expect(app.surfaceGraph.reached?.contexts).toHaveLength(8);
    // The first one answers as things were when it was asked.
    answer(fake, REACHED);
    landFirst();
    await settle();
    await settle();
    expect(rowIds()).toContain("ctx_new");
  });

  test("a failed re-read keeps the rows and says they are the last ones", async () => {
    const { app, fake } = await live();
    fake.onSurfaceContexts = () =>
      refused(
        new TargetUnavailable({
          reason: "schema_unavailable",
          targetId: "lab",
          detail: "Closed.",
        }),
      );
    await app.surfaceGraph.reachedMoved();
    await settle();
    expect(cells("ctx_print")[2]).toBe("Observed");
    expect(text(".reached-bar")).toContain(
      "answered 409. Closed. Its rows below are from the last read.",
    );
  });

  test("a row that comes above the view moves the scroll with it, and the focus stays", async () => {
    // 45 behind the first host, read from the middle of the list.
    const many = Array.from({ length: 45 }, (_, at) =>
      thing(`ctx_${String(at)}`, `service ${String(at)}`),
    );
    const { app, fake } = await live((each) => answer(each, many));
    const scroller = document.querySelector<HTMLElement>(".scroller")!;
    // Four node rows and a heading, then ten rows of 52 px, and 7 px into the next.
    scroller.scrollTop = 5 * 32 + 10 * 52 + 7;
    scroller.dispatchEvent(new Event("scroll"));
    await settle();
    rowOf("ctx_12").focus();
    await settle();
    answer(fake, [thing("ctx_early", "first of all"), ...many]);
    await app.surfaceGraph.reachedMoved();
    await settle();
    expect(scroller.scrollTop).toBe(5 * 32 + 11 * 52 + 7);
    expect(active()?.dataset["node"]).toBe("ctx_12");
    // Between the top of the view and the row in use: that row is the one that stays.
    answer(fake, [
      thing("ctx_early", "first of all"),
      ...many.slice(0, 12),
      thing("ctx_mid", "in the middle"),
      ...many.slice(12),
    ]);
    await app.surfaceGraph.reachedMoved();
    await settle();
    expect(scroller.scrollTop).toBe(5 * 32 + 12 * 52 + 7);
    expect(active()?.dataset["node"]).toBe("ctx_12");
    // At the top nothing is held back: the new row is simply there.
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new Event("scroll"));
    await settle();
    answer(fake, many);
    await app.surfaceGraph.reachedMoved();
    await settle();
    expect(scroller.scrollTop).toBe(0);
  });
});
