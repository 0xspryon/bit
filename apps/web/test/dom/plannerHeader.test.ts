/**
 * The Planner tab's two rows (A25): how a round stands in one line, for every end there is;
 * the agents' marks and details; the round's details over the transcript; and the full-width
 * lines that are never only in them.
 *
 * Every assertion compares strings — text, attributes, call arguments — never a node.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  STAGE_BUTLER_PAUSED_GOAL,
  STAGE_NOT_NEEDED,
  STAGE_STOPPED_BY_SERVER,
  PlanRefused,
  type GoalView,
  type PlanRoundView,
  type RoundStageView,
} from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import {
  agentFacts,
  agentStatus,
  roundLead,
} from "../../src/lib/plannerView.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalView,
  harnessInstance,
  ok,
  planRoundView,
  refused,
  runningRound,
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
  for (let index = 0; index < 4; index += 1) await settle();
};
const button = (label: string): HTMLElement => {
  const found = [...document.querySelectorAll<HTMLElement>("button")].find(
    (each) => text(each).startsWith(label),
  );
  if (found === undefined) throw new Error(`no button "${label}"`);
  return found;
};
const offered = (label: string): boolean =>
  [...document.querySelectorAll("button")].some((each) =>
    text(each).startsWith(label),
  );
const press = (key: string): void => {
  (document.activeElement ?? document.body).dispatchEvent(
    new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
  );
};

const AT = 1_700_000_000_000;
const stage = (
  number: number,
  kind: RoundStageView["kind"],
  over: Partial<RoundStageView> = {},
): RoundStageView => ({
  stage: number,
  kind,
  definitionId: `${kind}-definition`,
  brief: "",
  requested: { harness: "pi", model: "zai/glm-5.3", thinking: null },
  ran: {
    instanceId: "pi",
    providerId: "zai",
    modelId: "glm-5.3",
    thinking: null,
  },
  status: "done",
  failure: null,
  harnessSessionId: "ses_1",
  startedAt: AT,
  endedAt: AT + 60_000,
  drafts: 0,
  suggestions: 0,
  given: { drafts: 0, suggestions: 0 },
  messageChars: 1_000,
  safetyStops: [],
  check: null,
  recordedEnd: null,
  ...over,
});
const main = stage(2, "main");
const HARNESSES = [
  harnessInstance({
    instanceId: "pi",
    driver: "pi",
    displayName: "Pi",
    models: [
      { id: "zai/glm-5.3", label: "GLM-5.3" },
      { id: "zai/glm-5.3-flash", label: "GLM-5.3 Flash" },
    ],
  }),
];

describe("how a round stands, in a line (A25 S20)", () => {
  const said = (over: Partial<PlanRoundView>): string => {
    const { lead, facts } = roundLead(
      planRoundView({
        intentsAdded: 0,
        budget: 5,
        closed: 0,
        stages: [main],
        ...over,
      }),
    );
    return [lead, facts].filter((each) => each !== "").join(" | ");
  };
  const running = (...stages: RoundStageView[]): Partial<PlanRoundView> => ({
    status: "running",
    endedAt: null,
    disposition: null,
    stages,
  });
  const at = (number: number, kind: RoundStageView["kind"]) =>
    stage(number, kind, { status: "running", endedAt: null });

  const cases: readonly (readonly [string, Partial<PlanRoundView>, string])[] =
    [
      ["the butler works", running(at(0, "butler")), "The butler is working."],
      [
        "a challenger works",
        running(at(2, "challenger")),
        "Challenger 2 is working.",
      ],
      [
        "the main agent works",
        { ...running(at(2, "main")), intentsAdded: 1 },
        "The main agent is working. | 1 promoted so far.",
      ],
      [
        "the main agent works, nothing promoted",
        running(at(2, "main")),
        "The main agent is working. | Nothing promoted yet.",
      ],
      [
        "between two agents",
        running(stage(2, "main", { status: "waiting" })),
        "The round is running.",
      ],
      [
        "planned",
        { disposition: "actionable", intentsAdded: 2, closed: 1 },
        "Planned by the main agent. | 2 of 5 promoted, 1 closed.",
      ],
      [
        "planned by the fallback, over a failed challenger",
        {
          disposition: "actionable",
          intentsAdded: 2,
          stages: [
            stage(1, "challenger", { status: "skipped", failure: "it hung" }),
            main,
            stage(4, "fallback"),
          ],
        },
        "Planned by the fallback main agent. | 2 of 5 promoted. Challenger 1 failed.",
      ],
      [
        "planned by nobody",
        {
          disposition: null,
          stopped: {
            stage: 2,
            kind: "main",
            by: "filter",
            words: "Flagged.",
            quote: null,
          },
        },
        "Planned by nobody.",
      ],
      [
        "stopped, and the second in a row in YOLO mode",
        {
          disposition: null,
          dispositionRationale: null,
          stopped: {
            stage: 2,
            kind: "main",
            by: "filter",
            words: "Flagged.",
            quote: null,
          },
          pause: { by: "bit", tookEffect: true },
        },
        "Planned by nobody. | After it, bit paused the goal.",
      ],
      [
        "nothing new, counted",
        {
          disposition: "no_useful_next_action",
          nothingNew: true,
          nothingNewStreak: 1,
          notMetAfter: 3,
        },
        "Nothing new: 1 of 3 toward Not met.",
      ],
      [
        "nothing new while work is in flight",
        {
          disposition: "no_useful_next_action",
          nothingNew: true,
          nothingNewInFlight: true,
          nothingNewStreak: 0,
          notMetAfter: 3,
        },
        "Nothing new, work still in flight.",
      ],
      [
        "out of ideas where nothing new does not count",
        { disposition: "no_useful_next_action", nothingNew: false },
        "Out of ideas: nothing worth doing here.",
      ],
      ["waiting", { disposition: "waiting" }, "Waiting on work already out."],
      [
        "objective met",
        { disposition: "objective_met" },
        "Objective met. This ended the goal.",
      ],
      [
        "ruled out",
        { disposition: "ruled_out" },
        "Ruled out. This ended the goal as not met.",
      ],
      [
        "paused by the fallback",
        {
          disposition: "goal_paused",
          pause: { by: "fallback", tookEffect: true },
          stages: [main, stage(4, "fallback")],
        },
        "Paused by the fallback main agent:",
      ],
      [
        "paused, with a challenger that failed: no colon before that",
        {
          disposition: "goal_paused",
          pause: { by: "main", tookEffect: true },
          stages: [
            stage(1, "challenger", { status: "skipped", failure: "it hung" }),
            stage(2, "main"),
          ],
        },
        "Paused by the main agent. | Challenger 1 failed.",
      ],
      [
        "paused by the butler",
        {
          disposition: "goal_paused",
          pause: { by: "butler", tookEffect: true },
          stages: [
            stage(0, "butler"),
            stage(1, "main", {
              status: "skipped",
              failure: STAGE_BUTLER_PAUSED_GOAL,
              startedAt: null,
            }),
          ],
        },
        "Paused by the butler:",
      ],
      [
        "stopped",
        { status: "interrupted", disposition: null },
        "Stopped by you.",
      ],
      [
        "cut by a server stop",
        {
          status: "interrupted",
          disposition: null,
          stages: [
            stage(2, "main", {
              status: "interrupted",
              failure: STAGE_STOPPED_BY_SERVER,
            }),
          ],
        },
        "Cut by a server stop.",
      ],
      [
        "uncertain",
        { status: "uncertain", disposition: null },
        "Ended without a definite outcome.",
      ],
    ];
  for (const [name, over, line] of cases)
    test(name, () => {
      expect(said(over)).toBe(line);
    });
});

describe("an agent's mark, word and facts (A25 S17)", () => {
  test("only what is to be noticed has its word in the row; skipped is told from failed", () => {
    const of = (over: Partial<RoundStageView>): string => {
      const { mark, word, loud } = agentStatus(stage(1, "main", over));
      return `${mark}: ${word}${loud ? " !" : ""}`;
    };
    const check = {
      by: null,
      words: "",
      quote: null,
      answer: "not_checked",
    } as const;
    expect([
      of({ status: "waiting" }),
      of({ status: "running" }),
      of({}),
      of({ status: "skipped", failure: STAGE_NOT_NEEDED }),
      of({ status: "skipped", failure: "it hung" }),
      of({ status: "skipped", failure: STAGE_BUTLER_PAUSED_GOAL }),
      of({ status: "not_run" }),
      of({ status: "interrupted" }),
      of({ check: { ...check, answer: "refused", by: "model" } }),
      of({ check: { ...check, answer: "refused", by: "filter" } }),
      of({ check }),
    ]).toEqual([
      "waiting: waiting",
      "running: running",
      "done: done",
      "skipped: skipped",
      "failed: failed !",
      "not_run: not run",
      "not_run: not run",
      "interrupted: stopped",
      "refused: refused !",
      "refused: stopped by a safety filter !",
      "unchecked: not checked !",
    ]);
  });

  test("what was asked for is said only where the agent ran on something else", () => {
    const model = (over: Partial<RoundStageView>) =>
      agentFacts(stage(1, "main", over), [], HARNESSES).find(
        (each) => each.label === "Model",
      );
    expect(model({})?.asked).toBeUndefined();
    const flash = {
      instanceId: "pi",
      providerId: "zai",
      modelId: "glm-5.3-flash",
      thinking: null,
    };
    expect(model({ ran: flash })).toEqual({
      label: "Model",
      value: "GLM-5.3 Flash",
      asked: "GLM-5.3",
    });
    // A default is nobody's wish.
    expect(
      model({
        ran: flash,
        requested: { harness: null, model: null, thinking: null },
      })?.asked,
    ).toBeUndefined();
    // Nothing ran: what it was to run on, and no difference.
    expect(model({ ran: null })).toEqual({ label: "Model", value: "GLM-5.3" });
  });
});

const open = async (
  round: Partial<PlanRoundView>,
  over: {
    readonly goal?: Partial<GoalView>;
    readonly arrange?: (fake: FakeServer) => void;
  } = {},
): Promise<{ app: App; fake: FakeServer }> => {
  const fake = new FakeServer();
  const goal = goalView({ goalId: "goal_1", startedAt: 1, ...over.goal });
  fake.onHarnesses = () => ok(HARNESSES);
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onGoalRounds = () =>
    ok({ rounds: [planRoundView({ stages: [main], ...round })] });
  over.arrange?.(fake);
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  app.openGoal("goal_1", "planner");
  await settle();
  mounted.push(mountInto(Target, { app }));
  await settled();
  return { app, fake };
};
const panel = () => document.querySelector("#round-details");

describe("the round's details (A25 S4)", () => {
  test("Details opens them, and Details, Esc and a press outside close them", async () => {
    await open({ dispositionRationale: "The coupon comes first." });
    const details = button("Details");
    expect(details.getAttribute("aria-expanded")).toBe("false");
    expect(panel()).toBeNull();
    click(details);
    await settle();
    expect(details.getAttribute("aria-expanded")).toBe("true");
    expect(text(panel())).toBe("Why it ended this way The coupon comes first.");
    click(details);
    await settle();
    expect(panel()).toBeNull();
    click(details);
    await settle();
    press("Escape");
    await settle();
    expect(panel()).toBeNull();
    expect(text(document.activeElement)).toBe("Details");
    click(details);
    await settle();
    panel()?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await settle();
    expect(panel() === null).toBe(false);
    document.body.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true }),
    );
    await settle();
    expect(panel()).toBeNull();
  });

  test("they are not offered where nothing applies", async () => {
    await open({
      status: "interrupted",
      disposition: null,
      dispositionRationale: null,
    });
    expect(
      text(document.querySelector('[data-part="round-standing"]')),
    ).toStartWith("Stopped by you.");
    expect(offered("Details")).toBe(false);
  });

  test("the constraint that asked for a pause is there in its own words, as a link", async () => {
    await open(
      {
        disposition: "goal_paused",
        dispositionRationale: "The login answers 401.",
        pauseConstraintId: "con_1",
      },
      {
        goal: {
          status: "paused",
          pausedByPlanner: {
            at: AT,
            agent: "main",
            roundId: "rnd_1",
            roundNumber: 1,
            reason: "The login answers 401.",
            constraint: {
              constraintId: "con_1",
              rule: "When the login stops working, pause the goal.",
            },
          },
        },
      },
    );
    // The Paused pill of the goal says the rest: no line of it here, and no Plan next.
    expect(text(document.querySelector(".planner"))).not.toContain(
      "starts no new rounds",
    );
    expect(offered("Plan next")).toBe(false);
    click(button("Details"));
    await settle();
    expect(
      text(document.querySelector('[data-part="round-constraint"] a')),
    ).toBe("When the login stops working, pause the goal.");
  });
});

describe("the agents' details, by pointer and by touch (A25 S5, S15)", () => {
  const details = () => document.querySelector("#agent-details");
  const over = (type: string, element: Element | null): void => {
    element?.dispatchEvent(new PointerEvent(type, { pointerType: "mouse" }));
  };
  const wait = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 220));
    await settle();
  };

  test("hover opens them and leaving closes them, unless the pointer goes into them", async () => {
    await open({ stages: [stage(1, "challenger", { brief: "Look." }), main] });
    const entry = document.getElementById("stage-step-1");
    over("pointerenter", entry);
    await wait();
    expect(text(details())).toStartWith("Challenger 1 done Done in 1m 00s");
    expect(text(details())).toContain("Look.");
    expect(entry?.getAttribute("aria-describedby")).toBe("agent-details");
    over("pointerleave", entry);
    over("pointerenter", details());
    await wait();
    expect(details() === null).toBe(false);
    over("pointerleave", details());
    await wait();
    expect(details()).toBeNull();
  });

  test("the button at the end of the row opens the selected agent's", async () => {
    await open({ stages: [stage(1, "challenger"), main] });
    const info = document.querySelector('[aria-label="Details of Main agent"]');
    click(info as Element);
    await settle();
    expect(text(details())).toStartWith("Main agent done");
    click(info as Element);
    await settle();
    expect(details()).toBeNull();
  });

  test("the views are a menu where the switch does not fit, with their counts", async () => {
    await open({ stages: [stage(1, "challenger"), main] });
    const menu = document.querySelector('[aria-label="View: Transcript"]');
    click(menu as Element);
    await settle();
    const items = [...document.querySelectorAll('[role="menuitemradio"]')];
    expect(items.map((each) => text(each))).toEqual([
      "Transcript",
      "Promoted · 0",
      "What it was given",
    ]);
    click(items[2] as Element);
    await settled();
    expect(document.querySelector('[role="menuitemradio"]')).toBeNull();
    expect(
      document
        .querySelector("#stage-tab-briefing")
        ?.getAttribute("aria-selected"),
    ).toBe("true");
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "View: What it was given",
    );
  });
});

describe("what is not to be missed has its own line (A25 S18)", () => {
  const lines = () =>
    [...document.querySelectorAll(".body > .refusal")].map(
      (each) => `${each.classList.contains("failed") ? "! " : ""}${text(each)}`,
    );

  test("they stack, the action that failed first", async () => {
    const { app } = await open({
      notChecked: true,
      stages: [
        stage(1, "main", {
          check: {
            answer: "not_checked",
            by: null,
            words: "no answer",
            quote: null,
          },
        }),
        stage(3, "fallback", {
          status: "skipped",
          failure: STAGE_NOT_NEEDED,
          startedAt: null,
        }),
      ],
    });
    app.planDetail = "The main agent's harness is not ready.";
    app.roundStopDetail = "Stop round failed: the server did not answer.";
    await settle();
    expect(lines()).toEqual([
      "! Stop round failed: the server did not answer.",
      "The main agent's harness is not ready. Open Settings",
      "Not checked: bit could not find out whether the main agent's model refused anything. The round neither counts toward Not met nor starts the count again.",
    ]);
    click(button("Open Settings"));
    await settle();
    expect(app.openGoalTab).toBe("settings");
  });

  test("a first round that could not start says so over No rounds yet", async () => {
    await open(
      {},
      {
        arrange: (fake) => {
          fake.onGoalRounds = () => ok({ rounds: [] });
          fake.onPlan = () =>
            refused(
              new PlanRefused({
                reason: "harness_not_ready",
                detail: "The main agent's harness is not ready.",
              }),
            );
        },
      },
    );
    click(button("Plan next"));
    await settled();
    expect(text(document.querySelector(".body"))).toStartWith(
      "The main agent's harness is not ready. Open Settings No rounds yet",
    );
    expect(document.querySelector(".strip")).toBeNull();
  });
});

describe("only the buttons that apply (A25 S3)", () => {
  test("a running round has Stop round and no Plan next; one from before the chain has no agents and no views", async () => {
    await open(
      {
        status: "running",
        endedAt: null,
        disposition: null,
        dispositionRationale: null,
        stages: [stage(2, "main", { status: "running", endedAt: null })],
      },
      {
        arrange: (fake) => {
          fake.onRounds = () =>
            ok([runningRound({ roundId: planRoundView({}).roundId })]);
        },
      },
    );
    expect([offered("Stop round"), offered("Plan next")]).toEqual([
      true,
      false,
    ]);
    for (const each of mounted.splice(0)) each.destroy();
    await open({ stages: [] });
    expect([offered("Stop round"), offered("Plan next")]).toEqual([
      false,
      true,
    ]);
    expect(document.querySelector(".strip")).toBeNull();
    expect(document.querySelector(".stage-tabs")).toBeNull();
    expect(text()).toContain("This round ran before the planner chain");
  });
});
