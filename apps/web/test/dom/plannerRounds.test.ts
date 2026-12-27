/**
 * The Planner tab's rounds in a dropdown (A23, round plannerdrop): the menu and its keys, the
 * open round that is held and is in the address, Previous and Next, "Round 15 running", and
 * the tab's empty, loading and not-read states.
 *
 * Every assertion compares strings — text, attributes, call arguments — never a node.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  PlanRefused,
  type GoalView,
  type PlanRoundView,
  type RoundStageView,
} from "@bit/contracts";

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
const running = (
  number: number,
  over: Partial<PlanRoundView> = {},
): PlanRoundView =>
  round(number, { status: "running", endedAt: null, ...over });
const stage = (
  number: number,
  kind: RoundStageView["kind"],
  status: RoundStageView["status"],
): RoundStageView =>
  ({
    stage: number,
    kind,
    definitionId: kind,
    brief: "",
    status,
    failure: null,
    requested: { harness: null, model: null, thinking: null },
    ran: null,
    drafts: 0,
    given: { drafts: 0, suggestions: 0 },
    startedAt: 1,
    endedAt: null,
    harnessSessionId: null,
    safetyStops: [],
    check: null,
    recordedEnd: null,
  }) as unknown as RoundStageView;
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

  test("left on the newest round, the tab opens on what is newest on coming back", async () => {
    const world = await open([round(14), round(13)]);
    world.app.showGoalTab("intents");
    await settled();
    world.rounds = span(16, 13);
    await reread(world);
    world.app.showGoalTab("planner");
    await settled();
    expect(heading()).toContain("Round 16");
    expect(address(world.app)).toBe(`${PLANNER}?round=rnd_16`);
  });

  test("another round starts on its own stage and panel", async () => {
    const stages = [stage(1, "challenger", "done"), stage(2, "main", "done")];
    await open([round(2, { stages }), round(1, { stages })]);
    const chosen = () =>
      [...document.querySelectorAll('[role="tab"][aria-selected="true"]')].map(
        (each) => each.id,
      );
    const start = chosen();
    click(document.getElementById("stage-step-1") as HTMLElement);
    await settled();
    click(document.getElementById("stage-tab-drafts") as HTMLElement);
    await settled();
    expect(chosen()).not.toEqual(start);
    click(byLabel("Previous round"));
    await settled();
    expect(chosen()).toEqual(start);
  });

  test("the tab polls when only the round list knows of a running round", async () => {
    const real = globalThis.setInterval;
    const delays: unknown[] = [];
    globalThis.setInterval = ((run: () => void, ms?: number) => {
      delays.push(ms);
      return real(run, ms);
    }) as typeof setInterval;
    try {
      const world = await open([round(1)]);
      world.fake.onRounds = () => ok([]);
      delays.length = 0;
      world.rounds = [running(2), round(1)];
      await reread(world);
      expect(world.app.openGoalRunningRound).toBeUndefined();
      expect(delays).toContain(2500);
    } finally {
      globalThis.setInterval = real;
    }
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

  test("the round Plan next placed stays when an earlier read answers before the one after it", async () => {
    const world = await open([round(14)]);
    const { app, fake } = world;
    const answers: (() => void)[] = [];
    const before = [...world.rounds];
    fake.goalRounds = () =>
      new Promise((resolve) => {
        const held = answers.length === 0 ? before : undefined;
        answers.push(() => {
          const rounds = held ?? world.rounds;
          resolve(ok({ rounds, total: rounds.length }));
        });
      });
    void app.loadPlanRounds("goal_1");
    await settle();
    fake.onPlan = (_b, targetId, goalId) => {
      world.rounds = [running(15), ...world.rounds];
      return ok(planRoundStarted({ targetId, goalId, roundId: "rnd_15" }));
    };
    click(byText("Plan next"));
    await settled();
    answers[0]?.();
    await settled();
    expect(heading()).toBe("Round 15 running now");
  });

  test("Plan next opens nothing on a tab that was left meanwhile", async () => {
    const world = await open(span(5, 1), { path: `${PLANNER}?round=rnd_2` });
    const { app, fake } = world;
    const plan = fake.plan;
    let answer: (() => void) | undefined;
    fake.plan = (...args) =>
      new Promise((resolve) => {
        answer = () => {
          void plan(...args).then(resolve);
        };
      });
    fake.onPlan = (_b, targetId, goalId) => {
      world.rounds = [running(6), ...world.rounds];
      return ok(planRoundStarted({ targetId, goalId, roundId: "rnd_6" }));
    };
    click(byText("Plan next"));
    await settled();
    app.showGoalTab("intents");
    await settled();
    answer?.();
    await settled();
    expect(app.openRoundId).toBe("rnd_2");
  });

  test("Previous opens nothing when another round was opened while older ones were read", async () => {
    const world = await open(span(60, 1), { path: `${PLANNER}?round=rnd_11` });
    const read = world.fake.goalRounds;
    let answer: (() => void) | undefined;
    world.fake.goalRounds = (...args) =>
      new Promise((resolve) => {
        answer = () => {
          void read(...args).then(resolve);
        };
      });
    click(byLabel("Previous round"));
    await settled();
    world.app.openRound("rnd_40");
    await settled();
    answer?.();
    await settled();
    expect(heading()).toContain("Round 40");
  });
});

describe("focus never falls to the page", () => {
  const butler = (status: "running" | "done") =>
    running(3, {
      stages: [
        stage(0, "butler", status),
        stage(1, "main", status === "done" ? "running" : "waiting"),
      ],
    });
  const cancel = () =>
    [...document.querySelectorAll<HTMLElement>('[role="dialog"] button')].find(
      (each) => text(each) === "Cancel",
    ) as HTMLElement;

  test("Cancel in Stop the butler? after the butler ended by itself", async () => {
    const world = await open([butler("running"), round(2)]);
    byLabel("Stop the butler of round 3").focus();
    click(byLabel("Stop the butler of round 3"));
    await settled();
    world.rounds = [butler("done"), round(2)];
    await reread(world);
    click(cancel());
    await settled();
    expect(text(document.activeElement)).toBe(heading());
  });

  test("Stop butler, once it is stopped", async () => {
    const world = await open([butler("running"), round(2)]);
    world.fake.onStopButler = () => {
      world.rounds = [butler("done"), round(2)];
      return ok(world.rounds[0] as PlanRoundView);
    };
    click(byLabel("Stop the butler of round 3"));
    await settled();
    const confirm = [
      ...document.querySelectorAll<HTMLElement>('[role="dialog"] button'),
    ].at(-1);
    confirm?.focus();
    click(confirm as HTMLElement);
    await settled();
    expect(text(document.activeElement)).toBe(heading());
  });

  test("a challenger's Drafts tab when the chain moves on to the main agent", async () => {
    const at = (first: "running" | "done") =>
      running(3, {
        stages: [
          stage(1, "challenger", first),
          stage(2, "main", first === "done" ? "running" : "waiting"),
        ],
      });
    const world = await open([at("running"), round(2)]);
    document.getElementById("stage-tab-drafts")?.focus();
    world.rounds = [at("done"), round(2)];
    await reread(world);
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
