/**
 * The fallback main agent on the pages (round fallback1): its settings and what they refuse,
 * the Planner tab after each thing that can happen to a round's main agent, and a refused
 * round under Needs you.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  STAGE_NOT_NEEDED,
  builtInGoalSettings,
  type GoalSettings,
  type PlanRoundView,
  type RoundStageView,
  type StageCheck,
  type StageKind,
} from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import NeedsYou from "../../src/lib/screens/NeedsYou.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalSettingsView,
  goalView,
  harnessInstance,
  ok,
  planRoundView,
  roundNarration,
} from "../fakeServer";
import { ROUND_STOPPED } from "../needsYouFixtures";
import { click, mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

let broughtIntoView: string[] = [];
const scrollIntoView = Element.prototype.scrollIntoView;
beforeEach(() => {
  broughtIntoView = [];
  Element.prototype.scrollIntoView = function (this: Element) {
    broughtIntoView.push(text(this));
  };
});
afterEach(() => {
  Element.prototype.scrollIntoView = scrollIntoView;
});

const text = (root: ParentNode | null = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();
const GOAL = goalView({ goalId: "goal_1", title: "Coupons apply once." });

const open = async (
  tab: "planner" | "settings",
  arrange: (fake: FakeServer) => void,
) => {
  const fake = new FakeServer();
  fake.onHarnesses = () =>
    ok([
      harnessInstance({
        defaultModel: "opus",
        models: [
          { id: "opus", label: "Claude Opus 5.5", runs: "claude-opus-5-5" },
        ],
      }),
      harnessInstance({
        instanceId: "pi",
        driver: "pi",
        displayName: "Pi",
        isDefault: false,
        defaultModel: "anthropic/claude-sonnet-5",
        models: [
          { id: "anthropic/claude-sonnet-5", label: "Claude Sonnet 5" },
          { id: "zai/glm-5.3", label: "GLM-5.3" },
          { id: "zai/glm-5.3-flash", label: "GLM-5.3 Flash" },
        ],
      }),
    ]);
  fake.onGoals = () => ok({ goals: [GOAL] });
  fake.onGoal = () => ok(GOAL);
  fake.onStageNarration = (_b, _t, _g, roundId) =>
    ok(roundNarration({ roundId }));
  arrange(fake);
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  app.openGoal("goal_1", tab);
  await settle();
  mounted.push(mountInto(Target, { app }));
  await settle();
  await settle();
  return { app, fake };
};

/* ── The setting ───────────────────────────────────────────────────────────── */

const field = (name: string): Element | null =>
  document.querySelector(`[data-field="${name}"]`);
const fallbackSwitch = (): HTMLInputElement => {
  const found = document.querySelector<HTMLInputElement>(
    "#settings-fallback-main",
  );
  if (found === null) throw new Error("no switch");
  return found;
};
const save = (): HTMLButtonElement | undefined =>
  [...document.querySelectorAll("button")].find(
    (each) => text(each) === "Save",
  );
const withSettings =
  (over: Partial<GoalSettings> = {}) =>
  (fake: FakeServer) => {
    fake.onGoalSettings = (_b, _t, goalId) =>
      ok(
        goalSettingsView({
          goalId,
          settings: { ...builtInGoalSettings(), ...over },
        }),
      );
  };

describe("the setting", () => {
  test("off, it says what that means and shows no evaluator; switched on, it offers a model of another family and saves it", async () => {
    const { fake } = await open("settings", withSettings());
    expect(fallbackSwitch().checked).toBe(false);
    expect(text(field("fallback-main"))).toContain(
      "Off: a round whose main agent is refused ends there.",
    );
    expect(field("main-evaluator")).toBeNull();
    click(fallbackSwitch());
    await settle();
    // Pi's own default is a Claude model, as the main agent's is: the first other one it has.
    expect(text(field("fallback-main"))).toContain("Pi");
    expect(text(field("fallback-main"))).toContain("GLM-5.3");
    const evaluator = field("main-evaluator");
    expect(text(evaluator)).toContain("main-agent-evaluator");
    expect(text(evaluator)).toContain("GLM-5.3 Flash");
    let saved: GoalSettings | undefined;
    fake.onSaveGoalSettings = (_b, _t, goalId, input) => {
      saved = input.settings;
      return ok(goalSettingsView({ goalId, settings: input.settings }));
    };
    expect(save()?.disabled).toBe(false);
    click(save() as Element);
    await settle();
    expect(saved?.fallbackMain).toEqual({
      harness: "pi",
      model: "zai/glm-5.3",
      thinking: null,
    });
    // The evaluator's default is stored as a default, not as what it is today.
    expect(saved?.mainEvaluator.pill.model).toBeNull();
  });

  const onGlm = {
    plannerChain: builtInGoalSettings().plannerChain.map((agent) => ({
      ...agent,
      pill: { harness: "pi", model: "zai/glm-5.3-flash", thinking: null },
    })),
  };

  test("a fallback of the main agent's family is refused beside its field, and Save waits", async () => {
    await open("settings", (fake) => {
      withSettings(onGlm)(fake);
      // No other family on this server: the switch has nothing better to offer.
      fake.onHarnesses = () =>
        ok([
          harnessInstance({
            instanceId: "pi",
            driver: "pi",
            displayName: "Pi",
            defaultModel: "zai/glm-5.3",
            models: [{ id: "zai/glm-5.3" }, { id: "zai/glm-5.3-flash" }],
          }),
        ]);
    });
    click(fallbackSwitch());
    await settle();
    const problem = field("fallback-main")?.querySelector(".field-problem");
    expect(text(problem ?? null)).toContain("family");
    expect(save()?.disabled).toBe(true);
    click(fallbackSwitch());
    await settle();
    expect(document.querySelector(".field-problem")).toBeNull();
  });

  test("a stored pair of one family is a warning, not in the way of another change; one harness for both is said", async () => {
    await open(
      "settings",
      withSettings({
        ...onGlm,
        fallbackMain: { harness: "pi", model: "zai/glm-5.3", thinking: null },
      }),
    );
    click(
      document.querySelector("#settings-require-approval") as HTMLInputElement,
    );
    await settle();
    expect(text(field("fallback-main"))).toContain("skipped in every round");
    expect(text(field("fallback-main"))).toContain(
      "Both run on Pi: when it is down, neither can plan.",
    );
    expect(save()?.disabled).toBe(false);
  });
});

/* ── The Planner tab ───────────────────────────────────────────────────────── */

const stage = (
  at: number,
  kind: StageKind,
  over: Partial<RoundStageView> = {},
): RoundStageView => ({
  stage: at,
  kind,
  definitionId: kind === "evaluator" ? "main-agent-evaluator" : "main-agent",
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
  harnessSessionId: `ses_${String(at)}`,
  startedAt: 1_700_000_000_000,
  endedAt: 1_700_000_001_000,
  drafts: 0,
  suggestions: 0,
  given: { drafts: 0, suggestions: 0 },
  messageChars: 1_000,
  safetyStops: [],
  check: null,
  recordedEnd: null,
  ...over,
});
const idle = {
  status: "skipped",
  failure: STAGE_NOT_NEEDED,
  ran: null,
  startedAt: null,
} as const;
const refusal = (over: Partial<StageCheck> = {}): StageCheck => ({
  answer: "refused",
  by: "model",
  words: "It left the coupon question out.",
  quote: "I can't help with that part.",
  ...over,
});
const fine: StageCheck = {
  answer: "not_refused",
  by: null,
  words: "",
  quote: null,
};
const waiting = {
  disposition: "waiting",
  rationale: "One part is not for me.",
} as const;
const found = {
  disposition: "actionable",
  rationale: "Coupons are open.",
} as const;

const openRound = (over: Partial<PlanRoundView>) =>
  open("planner", (fake) => {
    fake.onGoalRounds = () => ok({ rounds: [planRoundView(over)] });
  });
const steps = (): readonly string[] =>
  [...document.querySelectorAll(".stepper .step")].map(
    (each) => each.getAttribute("aria-label") ?? "",
  );
/** The line of an agent's details that says how it ended. */
const ended = async (stage: number): Promise<string> => {
  document.getElementById(`stage-step-${String(stage)}`)?.focus();
  await settle();
  return text(document.querySelector("#agent-details .reason"));
};
const round = (): string =>
  text(document.querySelector('[data-part="round-standing"]'));
const openStage = async (name: string): Promise<string> => {
  const step = [...document.querySelectorAll(".stepper .step")].find(
    (each) => text(each.querySelector(".step-name")) === name,
  );
  if (step === undefined) throw new Error(`no stage ${name}`);
  click(step);
  await settle();
  await settle();
  return text(document.querySelector("#stage-panel"));
};
const said = (): string =>
  text(document.querySelector('[data-part="round-check"]'));
/** The agents that carry the mark of a refusal in place of their status's own. */
const marked = () =>
  [...document.querySelectorAll(".stepper .step")]
    .filter((step) => step.querySelector('[data-mark="refused"]') !== null)
    .map((step) => text(step.querySelector(".step-name")));
const chosen = (): string =>
  text(document.querySelector('.step[aria-selected="true"] .step-name'));

describe("the Planner tab", () => {
  test("nothing refused: the evaluator's quiet row, no fallback, and nothing said over the round", async () => {
    await openRound({
      stages: [
        stage(1, "main", { check: fine, recordedEnd: found }),
        stage(2, "evaluator"),
        stage(3, "fallback", idle),
        stage(4, "evaluator", idle),
      ],
    });
    expect(steps()).toEqual(["Main agent, done", "Evaluator, done"]);
    expect(await ended(2)).toBe("Done in 1s · nothing refused");
    expect(said()).toBe("");
    // It opens on who planned the round, not on who read it.
    expect(chosen()).toBe("Main agent");
    expect(document.querySelector('[data-part="check-note"]')).toBeNull();
    await openStage("Evaluator");
    expect(
      [...document.querySelectorAll(".stage-tabs .tab")].map((each) =>
        text(each),
      ),
    ).toEqual(["Transcript", "What it was given"]);
  });

  test("while the main agent runs, the stages that may never run are not drawn", async () => {
    await openRound({
      status: "running",
      endedAt: null,
      stages: [
        stage(1, "main", { status: "running", endedAt: null }),
        ...([2, 3, 4] as const).map((at) =>
          stage(at, at === 3 ? "fallback" : "evaluator", {
            status: "waiting",
            ran: null,
            startedAt: null,
          }),
        ),
      ],
    });
    expect(steps()).toEqual(["Main agent, running"]);
  });

  test("refused, and the fallback planned it: who, the quote, and both ends", async () => {
    await openRound({
      disposition: "actionable",
      dispositionRationale: "Coupons are open.",
      stages: [
        stage(1, "main", { check: refusal(), recordedEnd: waiting }),
        stage(2, "evaluator"),
        stage(3, "fallback", { check: fine, recordedEnd: found }),
        stage(4, "evaluator"),
      ],
    });
    expect(steps()).toEqual([
      "Main agent, refused",
      "Evaluator, done",
      "Fallback main agent, done",
      "Fallback's evaluator, done",
    ]);
    expect(await ended(2)).toBe("Done in 1s · found a refusal");
    expect(await ended(4)).toBe("Done in 1s · nothing refused");
    expect(round()).toBe(
      "Planned by the fallback main agent. 2 of 5 promoted. Coupons are open.",
    );
    expect(said()).toBe(
      "The main agent was refused (its model refused). The fallback main agent planned the round.",
    );
    // A refused stage finished its session, and no tick says so; a round that was planned has one.
    expect(marked()).toEqual(["Main agent"]);
    expect(document.querySelector(".round-icon .refused") === null).toBe(true);
    expect(chosen()).toBe("Fallback main agent");
    // At 768 px the fourth agent is out of the row's view until it is brought there.
    expect(broughtIntoView.join()).toContain("Fallback main agent");
    expect(text()).toContain("Coupons are open.");
    const panel = await openStage("Main agent");
    expect(panel).toContain(
      "Refused: its model refused: It left the coupon question out.",
    );
    expect(panel).toContain("It wrote: “I can't help with that part.”");
    expect(panel).toContain(
      "It recorded “Waiting on work already out”, which did not take effect: One part is not for me.",
    );
  });

  test("stopped by a safety filter with no fallback: says so everywhere, never as Stop round's word", async () => {
    await openRound({
      disposition: null,
      dispositionRationale: null,
      intentsAdded: 1,
      stopped: {
        stage: 1,
        kind: "main",
        by: "filter",
        words: "This content was flagged.",
        quote: null,
      },
      stages: [
        // As the server stores it: nobody looks at a run where there is no fallback.
        stage(1, "main", {
          safetyStops: [{ at: 1, words: "This content was flagged." }],
          check: null,
        }),
      ],
    });
    expect(await openStage("Main agent")).toContain(
      "Refused: a safety filter stopped it: This content was flagged.",
    );
    expect(said()).toContain("No agent planned this round to its end");
    expect(steps()).toEqual(["Main agent, stopped by a safety filter"]);
    expect(marked()).toEqual(["Main agent"]);
    expect(document.querySelector(".round-icon .refused") === null).toBe(false);
    expect(said()).toContain("Stopped by a safety filter.");
    expect(said()).toContain("Main agent: “This content was flagged.”");
    expect(said()).toContain("does not count toward Not met");
    expect(round()).toBe("Planned by nobody. 1 of 5 promoted.");
    expect(text(document.querySelector(".picker .round-status"))).toContain(
      "stopped by a safety filter",
    );
    click(document.querySelector(".picker .trigger") as Element);
    await settle();
    expect(text(document.querySelector(".rounds"))).toContain(
      "Planned by nobody · 1 promoted",
    );
  });

  test("stopped once with no fallback, and the main agent went on: the round's end is shown, and nobody says that no agent planned it", async () => {
    await openRound({
      disposition: "actionable",
      dispositionRationale: "Coupons are open.",
      intentsAdded: 2,
      stopped: {
        stage: 1,
        kind: "main",
        by: "filter",
        words: "This content was flagged.",
        quote: null,
      },
      stages: [
        stage(1, "main", {
          safetyStops: [{ at: 1, words: "This content was flagged." }],
          check: null,
        }),
      ],
    });
    expect(steps()).toEqual(["Main agent, stopped by a safety filter"]);
    expect(said()).toContain(
      "Stopped by a safety filter. The main agent went on after it and recorded how the round ended, so something may be missing.",
    );
    expect(text()).toContain("Coupons are open.");
    expect(text()).not.toContain("No agent planned this round");
    click(document.querySelector(".picker .trigger") as Element);
    await settle();
    expect(text(document.querySelector(".rounds"))).not.toContain(
      "Planned by nobody",
    );
  });

  test("a stage the operator stopped after a filter's stop keeps its own word", async () => {
    await openRound({
      status: "interrupted",
      disposition: null,
      dispositionRationale: null,
      stages: [
        stage(1, "main", {
          status: "interrupted",
          safetyStops: [{ at: 1, words: "This content was flagged." }],
          check: null,
        }),
      ],
    });
    expect(steps()[0]).not.toContain("safety filter");
    expect(marked()).toEqual([]);
  });

  test("both refused, a fallback that could not take over, one nobody could check, and a round cut before the look", async () => {
    await openRound({
      disposition: null,
      stopped: {
        stage: 3,
        kind: "fallback",
        by: "model",
        words: "It left it out as well.",
        quote: null,
      },
      stages: [
        stage(1, "main", { check: refusal(), recordedEnd: waiting }),
        stage(2, "evaluator"),
        stage(3, "fallback", { check: refusal(), recordedEnd: waiting }),
        stage(4, "evaluator"),
      ],
    });
    expect(said()).toContain("Refused by the model.");
    expect(said()).toContain("Fallback main agent: “It left it out as well.”");
    expect(await ended(4)).toBe("Done in 1s · found a refusal");
    for (const each of mounted.splice(0)) each.destroy();

    await openRound({
      status: "uncertain",
      disposition: null,
      stages: [
        stage(1, "main", {
          status: "skipped",
          failure: "its session failed",
          check: refusal({ by: "failed", words: "connection reset" }),
        }),
        stage(2, "evaluator", idle),
        stage(3, "fallback", {
          status: "skipped",
          failure: "its harness could not be used: no key",
          ran: null,
          startedAt: null,
        }),
        stage(4, "evaluator", idle),
      ],
    });
    expect(said()).toContain("could not take over");
    expect(steps()).toEqual([
      "Main agent, failed",
      "Fallback main agent, failed",
    ]);
    expect(await openStage("Fallback main agent")).toContain(
      "Skipped: its harness could not be used: no key.",
    );
    for (const each of mounted.splice(0)) each.destroy();

    await openRound({
      notChecked: true,
      stages: [
        stage(1, "main", {
          check: {
            answer: "not_checked",
            by: null,
            words: "it ended without an answer",
            quote: null,
          },
          recordedEnd: found,
        }),
        stage(2, "evaluator", {
          status: "skipped",
          failure: "it ended without an answer",
        }),
        stage(3, "fallback", idle),
        stage(4, "evaluator", idle),
      ],
    });
    expect(said()).toContain("Not checked");
    expect(steps()[0]).toBe("Main agent, not checked");
    expect(await openStage("Main agent")).toContain(
      "What it recorded stands, and the round does not count toward Not met.",
    );
    expect(await openStage("Evaluator")).toContain(
      "No answer: it ended without an answer.",
    );
    for (const each of mounted.splice(0)) each.destroy();

    await openRound({
      status: "interrupted",
      disposition: null,
      stages: [
        stage(1, "main", { recordedEnd: found }),
        stage(2, "evaluator", { status: "interrupted", failure: "Stop round" }),
        stage(3, "fallback", { ...idle, status: "not_run", failure: null }),
        stage(4, "evaluator", { ...idle, status: "not_run", failure: null }),
      ],
    });
    expect(said()).toBe("");
    expect(await openStage("Main agent")).toContain(
      "The round was over before anybody looked at this run. It recorded “Added work worth running”, which did not take effect: Coupons are open.",
    );
  });
});

/* ── Needs you ─────────────────────────────────────────────────────────────── */

describe("Needs you", () => {
  test("a refused round: who and why in the provider's words, what would help, and a link to the round; nothing to press", async () => {
    const fake = new FakeServer();
    fake.needsYouList = {
      items: [
        ROUND_STOPPED,
        {
          ...ROUND_STOPPED,
          key: "round_stopped:rnd_8",
          roundId: "rnd_8",
          roundNumber: 8,
          stopped: {
            stage: 3,
            kind: "fallback",
            by: "model",
            words: "It left it out.",
            quote: "Not that one.",
          },
          hasFallback: true,
        },
      ],
      goals: [goalView({ goalId: "goal_1", status: "running" })],
      runningWorkers: 0,
    };
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget("acme-corp");
    await settle();
    app.toSection("needs-you");
    await settle();
    mounted.push(mountInto(NeedsYou, { app }));
    await settle();
    const [first, second] = [...document.querySelectorAll("li[data-item]")];
    expect(text(first ?? null)).toContain("Planner round refused");
    expect(text(first ?? null)).toContain(
      "Round 7: stopped by a safety filter",
    );
    expect(text(first ?? null)).toContain(
      "Main agent: This content was flagged.",
    );
    expect(text(first ?? null)).toContain("no fallback main agent");
    expect(text(second ?? null)).toContain("Round 8: refused by the model");
    expect(text(second ?? null)).toContain(
      "Fallback main agent: It left it out.",
    );
    expect(text(second ?? null)).toContain("It wrote: “Not that one.”");
    const link = first?.querySelector("a");
    expect(link?.getAttribute("href")).toContain(
      "/goals/goal_1/planner?round=rnd_7",
    );
    expect(
      [...(first?.querySelectorAll("button") ?? [])].map((each) => text(each)),
    ).toEqual([]);
  });
});
