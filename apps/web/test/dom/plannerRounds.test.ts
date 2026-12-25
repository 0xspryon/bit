/**
 * The Planner tab's rounds in a dropdown (A23, round plannerdrop): the menu and its keys, the
 * open round that is held and is in the address, Previous and Next, "Round 15 running", and
 * the tab's empty, loading and not-read states.
 *
 * Every assertion compares strings — text, attributes, call arguments — never a node.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { PlanRefused, type GoalView, type PlanRoundView } from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import { applyPlace, parsePath, pathOf, placeOf } from "../../src/lib/place";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalView,
  ok,
  planRoundStarted,
  planRoundView,
  refused,
  runningRound,
  unreachable,
} from "../fakeServer";
import { click, mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const text = (root: ParentNode | null = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();
const settled = async (): Promise<void> => {
  for (let index = 0; index < 5; index += 1) await settle();
};
const press = (key: string): void => {
  (document.activeElement ?? document.body).dispatchEvent(
    new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
  );
};
const byLabel = (label: string): HTMLElement => {
  const found = document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (found === null) throw new Error(`nothing is labelled "${label}"`);
  return found;
};
const byText = (label: string): HTMLElement => {
  const found = [...document.querySelectorAll<HTMLElement>("button, a")].find(
    (each) => text(each).startsWith(label),
  );
  if (found === undefined) throw new Error(`no button "${label}"`);
  return found;
};
const trigger = () =>
  document.querySelector<HTMLElement>(".picker .trigger") as HTMLElement;
const heading = (): string => text(trigger());
const menu = () => document.querySelector('[role="menu"]');
const pill = () => document.querySelector(".running-pill");
const focusedRound = () =>
  document.activeElement?.getAttribute("data-round-id") ?? "";
const off = (label: string) => byLabel(label).getAttribute("aria-disabled");

const round = (
  number: number,
  over: Partial<PlanRoundView> = {},
): PlanRoundView =>
  planRoundView({ roundId: `rnd_${String(number)}`, number, ...over });
const running = (number: number): PlanRoundView =>
  round(number, { status: "running", endedAt: null });
/** Rounds `from` down to `to`, newest first. */
const span = (from: number, to: number): PlanRoundView[] =>
  Array.from({ length: from - to + 1 }, (_, index) => round(from - index));

interface World {
  readonly app: App;
  readonly fake: FakeServer;
  /** Every round the server holds, newest first; a read answers a page of them. */
  rounds: PlanRoundView[];
  readonly limits: number[];
}

const open = async (
  rounds: PlanRoundView[],
  over: { readonly path?: string; readonly goal?: Partial<GoalView> } = {},
): Promise<World> => {
  const fake = new FakeServer();
  const goal = goalView({ goalId: "goal_1", ...over.goal });
  const app = new App(fake, new FakeCountdown());
  const world: World = { app, fake, rounds, limits: [] };
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onGoalRounds = (_b, _t, _g, limit) => {
    world.limits.push(limit ?? 0);
    return ok({
      rounds: world.rounds.slice(0, limit),
      total: world.rounds.length,
    });
  };
  fake.onRounds = () =>
    ok(
      world.rounds
        .filter((each) => each.status === "running")
        .map((each) => runningRound({ roundId: each.roundId })),
    );
  app.password = "correct-horse";
  await app.connect();
  mounted.push(mountInto(Target, { app }));
  void applyPlace(
    app,
    parsePath(over.path ?? "/t/acme-corp/goals/goal_1/planner"),
  );
  await settled();
  return world;
};
/** What a frame on the feed, or a reconnect, makes the app do. */
const reread = async (world: World): Promise<void> => {
  await world.app.loadPlanRounds("goal_1");
  await world.app.loadRunningRounds();
  await settled();
};
const address = (app: App): string => pathOf(placeOf(app));
const PLANNER = "/t/acme-corp/goals/goal_1/planner";

describe("the round menu", () => {
  test("the trigger is the open round's heading, and Down opens the menu on that round", async () => {
    await open([round(3), round(2), round(1)]);
    expect(trigger().closest("h3")).not.toBeNull();
    expect(heading()).toMatch(/^Round 3 settled /u);
    expect(menu()).toBeNull();
    trigger().focus();
    press("ArrowDown");
    await settled();
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(focusedRound()).toBe("rnd_3");
    press("ArrowDown");
    expect(focusedRound()).toBe("rnd_2");
    press("End");
    expect(text(document.activeElement)).toBe("All planner sessions");
    press("ArrowDown");
    expect(focusedRound()).toBe("rnd_3");
  });

  test("a pick opens the round, closes the menu and goes back to the heading; Esc only closes", async () => {
    const { app } = await open([round(3), round(2), round(1)]);
    trigger().focus();
    click(trigger());
    await settled();
    press("ArrowDown");
    press("Escape");
    await settled();
    expect(menu()).toBeNull();
    expect(text(document.activeElement)).toBe(heading());
    expect(app.openRoundId).toBe("rnd_3");
    click(trigger());
    await settled();
    click(document.querySelector('[data-round-id="rnd_1"]') as Element);
    await settled();
    expect(menu()).toBeNull();
    expect(heading()).toContain("Round 1");
    expect(text(document.activeElement)).toBe(heading());
    // Opened again it starts on that round, not on the newest.
    press("ArrowDown");
    await settled();
    expect(focusedRound()).toBe("rnd_1");
  });

  test("a press outside closes it, and Tab leaves from the heading", async () => {
    await open([round(2), round(1)]);
    click(trigger());
    await settled();
    document.body.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true }),
    );
    await settled();
    expect(menu()).toBeNull();
    click(trigger());
    await settled();
    press("Tab");
    await settled();
    expect(menu()).toBeNull();
    expect(text(document.activeElement)).toBe(heading());
  });

  test("Show older rounds reads one more page, keeps the menu open and goes on to the first it brought", async () => {
    const world = await open(span(60, 1));
    click(trigger());
    await settled();
    expect(document.querySelectorAll(".rounds .round").length).toBe(50);
    const older = document.querySelector<HTMLElement>(".older") as HTMLElement;
    expect(text(older)).toBe("Show older rounds The newest 50 of 60 rounds.");
    older.focus();
    click(older);
    await settled();
    expect(world.limits.at(-1)).toBe(100);
    expect(document.querySelectorAll(".rounds .round").length).toBe(60);
    expect(document.querySelector(".older")).toBeNull();
    expect(focusedRound()).toBe("rnd_10");
  });
});

describe("Previous and Next", () => {
  test("they step one round; each is off at its end and keeps the focus there", async () => {
    await open([round(2), round(1)]);
    expect([off("Previous round"), off("Next round")]).toEqual([
      "false",
      "true",
    ]);
    byLabel("Previous round").focus();
    click(byLabel("Previous round"));
    await settled();
    expect(heading()).toContain("Round 1");
    expect([off("Previous round"), off("Next round")]).toEqual([
      "true",
      "false",
    ]);
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Previous round",
    );
    click(byLabel("Previous round"));
    await settled();
    expect(heading()).toContain("Round 1");
    click(byLabel("Next round"));
    await settled();
    expect(heading()).toContain("Round 2");
  });

  test("Previous on the oldest round read reads older ones and steps to the next", async () => {
    const world = await open(span(52, 1), { path: `${PLANNER}?round=rnd_3` });
    expect(heading()).toContain("Round 3");
    expect(world.limits).toEqual([50]);
    click(byLabel("Previous round"));
    await settled();
    expect(world.limits).toEqual([50, 100]);
    expect(heading()).toContain("Round 2");
    expect(off("Previous round")).toBe("false");
  });
});

describe("the open round is held, and in the address", () => {
  test("the newest round is opened and named in the address; a new round and one that settles move nothing", async () => {
    const world = await open([round(14), round(13)]);
    const { app } = world;
    expect(address(app)).toBe(`${PLANNER}?round=rnd_14`);
    expect(pill()).toBeNull();
    world.rounds = [running(15), ...world.rounds];
    await reread(world);
    expect(heading()).toContain("Round 14");
    expect(address(app)).toBe(`${PLANNER}?round=rnd_14`);
    expect(text(pill())).toBe("Round 15 running");
    world.rounds = [round(15), round(14), round(13)];
    await reread(world);
    expect(heading()).toContain("Round 14");
    expect(pill()).toBeNull();
  });

  test("Round 15 running opens it, with focus on its heading; it is not said of the open round", async () => {
    const world = await open([running(15), round(14)], {
      path: `${PLANNER}?round=rnd_14`,
    });
    const button = pill() as HTMLElement;
    button.focus();
    click(button);
    await settled();
    expect(world.app.openRoundId).toBe("rnd_15");
    expect(heading()).toBe("Round 15 running now");
    expect(text(document.activeElement)).toBe(heading());
    expect(pill()).toBeNull();
  });

  test("the button that settles under the focus leaves it on the heading, never the page", async () => {
    const world = await open([running(15), round(14)], {
      path: `${PLANNER}?round=rnd_14`,
    });
    (pill() as HTMLElement).focus();
    world.rounds = [round(15), round(14)];
    await reread(world);
    expect(text(document.activeElement)).toBe(heading());
  });

  test("it is held over the goal's other tabs, and another goal opens on its own newest", async () => {
    const { app } = await open([round(3), round(2)], {
      path: `${PLANNER}?round=rnd_2`,
    });
    app.showGoalTab("intents");
    await settled();
    expect(address(app)).toBe("/t/acme-corp/goals/goal_1/intents");
    app.showGoalTab("planner");
    await settled();
    expect(heading()).toContain("Round 2");
    app.openGoal("goal_2", "planner");
    expect(app.openRoundId).toBe("");
  });

  test("Back and Forward between two rounds of the goal open them", async () => {
    const { app } = await open([round(3), round(2)]);
    void applyPlace(app, parsePath(`${PLANNER}?round=rnd_2`));
    await settled();
    expect(heading()).toContain("Round 2");
    void applyPlace(app, parsePath(`${PLANNER}?round=rnd_3`));
    await settled();
    expect(heading()).toContain("Round 3");
  });

  test("a link to a round older than the first page reads on until it has it", async () => {
    const world = await open(span(120, 1), { path: `${PLANNER}?round=rnd_5` });
    expect(world.limits).toEqual([50, 100, 150]);
    expect(heading()).toContain("Round 5");
    // And one followed while the tab is open.
    const later = await open(span(120, 1));
    expect(later.limits).toEqual([50]);
    later.app.openRound("rnd_60");
    await settled();
    expect(later.app.openRoundId).toBe("rnd_60");
    expect(later.limits).toEqual([50, 50, 100]);
  });

  test("the oldest round of the page stays open when a new round pushes it off", async () => {
    const world = await open(span(60, 1), { path: `${PLANNER}?round=rnd_11` });
    expect(world.limits).toEqual([50]);
    world.rounds = [running(61), ...world.rounds];
    await reread(world);
    expect(heading()).toContain("Round 11");
    expect(world.app.planRounds.length).toBe(61);
  });

  test("a round this goal does not have says so and offers the newest", async () => {
    const { app } = await open([round(3), round(2)], {
      path: `${PLANNER}?round=rnd_gone`,
    });
    expect(text(document.querySelector(".empty"))).toContain(
      "This goal has no such round",
    );
    expect(text(document.querySelector(".empty"))).toContain("rnd_gone");
    expect(address(app)).toBe(`${PLANNER}?round=rnd_gone`);
    const newest = byText("Open the newest round");
    newest.focus();
    click(newest);
    await settled();
    expect(heading()).toContain("Round 3");
    expect(text(document.activeElement)).toBe(heading());
  });

  test("Plan next opens the round it started, also over a list asked for before it", async () => {
    const world = await open([round(14)]);
    const { app, fake } = world;
    // A read asked for now is answered after Plan next, without the new round.
    let late: (() => void) | undefined;
    const before = [...world.rounds];
    const read = fake.goalRounds;
    fake.goalRounds = () =>
      new Promise((resolve) => {
        late = () => {
          resolve(ok({ rounds: before, total: 1 }));
        };
      });
    void app.loadPlanRounds("goal_1");
    await settle();
    fake.goalRounds = read;
    fake.onPlan = (_b, targetId, goalId) => {
      world.rounds = [running(15), ...world.rounds];
      return ok(planRoundStarted({ targetId, goalId, roundId: "rnd_15" }));
    };
    click(byText("Plan next"));
    await settled();
    late?.();
    await settled();
    expect(heading()).toBe("Round 15 running now");
    expect(text(document.activeElement)).toBe(heading());
  });
});

describe("why no round started, and nothing to show", () => {
  test("a refusal stands under the row until a round starts", async () => {
    const world = await open([round(14)]);
    world.fake.onPlan = () =>
      refused(
        new PlanRefused({
          reason: "harness_not_ready",
          detail: "The main agent's harness is not ready.",
        }),
      );
    click(byText("Plan next"));
    await settled();
    expect(text(document.querySelector(".refusal"))).toBe(
      "The main agent's harness is not ready.",
    );
    expect(text(document.activeElement)).toBe("Plan next");
    await reread(world);
    expect(document.querySelector(".refusal")).not.toBeNull();
    world.rounds = [running(15), ...world.rounds];
    await reread(world);
    expect(document.querySelector(".refusal")).toBeNull();
  });

  test("a running goal with no rounds says so and what a round does; another says its own line instead", async () => {
    await open([]);
    expect(text(document.querySelector(".empty"))).toBe(
      "No rounds yet A round reads what is known so far and proposes intents. Plan next starts the first one.",
    );
    expect(document.querySelector(".picker")).toBeNull();
    mounted.pop()?.destroy();
    await open([], { goal: { status: "paused" } });
    expect(document.querySelector(".empty")).toBeNull();
    expect(text(document.querySelector(".goal-line"))).toBe(
      "This goal is paused: it starts no new rounds until it is resumed.",
    );
  });

  test("rounds that could not be read are not an empty goal; Try again reads them", async () => {
    const world = await open([]);
    const read = world.fake.onGoalRounds;
    world.fake.onGoalRounds = () => unreachable("refused");
    world.app.openGoal("goal_1", "planner");
    await settled();
    expect(text(document.querySelector(".empty"))).toBe(
      "Rounds could not be read No server answered at this address. A round may still be running. Try again",
    );
    world.fake.onGoalRounds = read;
    world.rounds = [round(1)];
    byText("Try again").focus();
    click(byText("Try again"));
    await settled();
    expect(heading()).toContain("Round 1");
    expect(text(document.activeElement)).toBe(heading());
    // With a round on screen a failed read leaves it there.
    world.fake.onGoalRounds = () => unreachable("refused");
    await reread(world);
    expect(heading()).toContain("Round 1");
    expect(text(document.querySelector(".refusal"))).toContain(
      "Rounds could not be read",
    );
  });

  test("rounds still being read are neither", async () => {
    const world = await open([]);
    world.fake.goalRounds = () => new Promise(() => undefined);
    world.app.openGoal("goal_1", "planner");
    await settled();
    expect(byLabel("Reading this goal's rounds…").getAttribute("role")).toBe(
      "status",
    );
    expect(document.querySelector(".empty")).toBeNull();
  });
});
