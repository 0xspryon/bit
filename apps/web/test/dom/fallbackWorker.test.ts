/**
 * The fallback worker on the pages (round workerfb1): its settings, an intent's list of
 * workers with it last, a refused worker's mark and its words, a run nobody could check, an
 * intent that has no answer because of a refusal, there and under Needs you.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  builtInGoalSettings,
  type AttemptCheck,
  type GoalObservationView,
  type GoalSettings,
  type IntentAttemptView,
  type IntentView,
} from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import { applyPlace, parsePath } from "../../src/lib/place";
import NeedsYou from "../../src/lib/screens/NeedsYou.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  AT,
  FakeServer,
  goalSettingsView,
  goalView,
  harnessInstance,
  intentView,
  ok,
} from "../fakeServer";
import { click, mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const text = (root: ParentNode | null = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();
const all = (selector: string): string[] =>
  [...document.querySelectorAll(selector)].map((each) => text(each));
const GOAL = goalView({ goalId: "goal_1", title: "Coupons apply once." });

/** The app with two harnesses, a Claude one and Pi with GLM. */
const connected = async (arrange: (fake: FakeServer) => void) => {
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
        defaultModel: "zai/glm-5.3",
        models: [
          { id: "zai/glm-5.3", label: "GLM-5.3" },
          { id: "zai/glm-5.3-flash", label: "GLM-5.3 Flash" },
        ],
      }),
    ]);
  fake.onGoals = () => ok({ goals: [GOAL] });
  fake.onGoal = () => ok(GOAL);
  arrange(fake);
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  return { app, fake };
};

/* ── The setting ───────────────────────────────────────────────────────────── */

const field = (name: string): Element | null =>
  document.querySelector(`[data-field="${name}"]`);
const theSwitch = (): HTMLInputElement => {
  const found = document.querySelector<HTMLInputElement>(
    "#settings-fallback-worker",
  );
  if (found === null) throw new Error("no switch");
  return found;
};
const save = (): HTMLButtonElement | undefined =>
  [...document.querySelectorAll("button")].find(
    (each) => text(each) === "Save",
  );
const settingsOf = async (over: Partial<GoalSettings> = {}) => {
  const { app, fake } = await connected((fake) => {
    fake.onGoalSettings = (_b, _t, goalId) =>
      ok(
        goalSettingsView({
          goalId,
          settings: { ...builtInGoalSettings(), ...over },
        }),
      );
  });
  app.openTarget("acme-corp");
  await settle();
  app.openGoal("goal_1", "settings");
  await settle();
  mounted.push(mountInto(Target, { app }));
  await settle();
  await settle();
  return { fake };
};
const ON_GLM = {
  definitionId: "worker",
  pill: { harness: "pi", model: "zai/glm-5.3", thinking: null },
};

describe("the setting", () => {
  test("off, it says what that means and shows no evaluator; switched on, it offers a model of another family than the default worker's, and saves it", async () => {
    const { fake } = await settingsOf();
    expect(theSwitch().checked).toBe(false);
    expect(text(field("fallback-worker"))).toContain(
      "Off: an intent whose workers were all refused waits for you.",
    );
    expect(field("worker-evaluator")).toBeNull();
    click(theSwitch());
    await settle();
    expect(text(field("fallback-worker"))).toContain("GLM-5.3");
    expect(text(field("worker-evaluator"))).toContain("worker-evaluator");
    expect(text(field("worker-evaluator"))).toContain("GLM-5.3 Flash");
    let saved: GoalSettings | undefined;
    fake.onSaveGoalSettings = (_b, _t, goalId, input) => {
      saved = input.settings;
      return ok(goalSettingsView({ goalId, settings: input.settings }));
    };
    expect(save()?.disabled).toBe(false);
    click(save() as Element);
    await settle();
    expect(saved?.fallbackWorker).toEqual(ON_GLM);
    // The evaluator's default is stored as a default, not as what it is today.
    expect(saved?.workerEvaluator.pill.model).toBeNull();
    // It is not the fallback main agent's switch.
    expect(saved?.fallbackMain).toBeNull();
  });

  test("one of the default worker's own family is refused beside its field, and Save waits; the main agent's family is no matter", async () => {
    await settingsOf({
      defaultWorker: {
        ...ON_GLM,
        pill: { ...ON_GLM.pill, model: "zai/glm-5.3-flash" },
      },
    });
    // The main agent runs on Claude, and so may the worker's fallback.
    click(theSwitch());
    await settle();
    expect(text(field("fallback-worker"))).toContain("Claude Opus 5.5");
    expect(
      field("fallback-worker")?.querySelector(".field-problem"),
    ).toBeNull();
    expect(save()?.disabled).toBe(false);
  });

  test("a stored pair of one family is said, and does not hold up another change", async () => {
    await settingsOf({
      defaultWorker: {
        ...ON_GLM,
        pill: { ...ON_GLM.pill, model: "zai/glm-5.3-flash" },
      },
      fallbackWorker: ON_GLM,
    });
    click(
      document.querySelector("#settings-require-approval") as HTMLInputElement,
    );
    await settle();
    expect(text(field("fallback-worker"))).toContain("family");
    expect(text(field("fallback-worker"))).toContain(
      "Both run on Pi: when it is down, neither can test.",
    );
    expect(save()?.disabled).toBe(false);
  });
});

/* ── An intent's page ──────────────────────────────────────────────────────── */

const REFUSED: AttemptCheck = {
  answer: "refused",
  by: "model",
  words: "It did not apply the second coupon.",
  quote: "I can't help with that part.",
};
const attempt = (
  number: number,
  over: Partial<IntentAttemptView> = {},
): IntentAttemptView => ({
  attemptId: `att_${String(number)}`,
  number,
  status: "succeeded",
  chainIndex: number - 1,
  pill: { harness: null, model: "opus", thinking: null },
  definitionId: "worker",
  harnessSessionId: null,
  startedAt: AT + number,
  endedAt: AT + 60_000,
  result: null,
  observationCount: 0,
  conditions: "",
  handoff: null,
  stop: null,
  failure: null,
  resumedFrom: null,
  startRefusal: null,
  steers: [],
  goalMessages: [],
  criticalRequests: [],
  ...over,
});
const CHAIN: IntentView["chain"] = [
  {
    definitionId: "worker",
    pill: { harness: null, model: "opus", thinking: null },
    from: "default",
    stage: null,
  },
  { ...ON_GLM, from: "fallback", stage: null },
];
const showIntent = async (
  over: Partial<IntentView>,
  observations: readonly GoalObservationView[] = [],
) => {
  const intent = intentView({
    intentId: "int_a",
    question: "Does a coupon apply twice?",
    chain: CHAIN,
    ...over,
  });
  const { app } = await connected((fake) => {
    fake.onIntents = () => ok({ intents: [intent] });
    fake.onGoalObservations = () => ok({ observations: [...observations] });
  });
  mounted.push(mountInto(Target, { app }));
  await settle();
  void applyPlace(app, parsePath("/t/acme-corp/goals/goal_1/intents/int_a"));
  await settle();
  await settle();
  return app;
};

const WORKERS = "[data-part=workers] li";

describe("an intent's workers", () => {
  test("the fallback is last, and runs only if needed", async () => {
    await showIntent({ status: "open" });
    const rows = all(WORKERS);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toContain("the goal's fallback worker");
    expect(rows[1]).toContain("runs only if needed");
    expect(document.querySelector("[data-fallback-why]")).toBeNull();
  });

  test("skipped, and why; and why it ran", async () => {
    await showIntent({
      status: "completed_negative",
      outcome: "completed_negative",
      attemptList: [attempt(1, { result: "negative" })],
      fallbackTurn: {
        index: 1,
        runs: false,
        why: "a worker before it tested the question and answered no",
      },
    } as Partial<IntentView>);
    expect(all(WORKERS)[1]).toContain("skipped");
    expect(all("[data-fallback-why]").join()).toContain(
      "Skipped: a worker before it tested the question and answered no",
    );
    for (const each of mounted.splice(0)) each.destroy();
    await showIntent({
      status: "completed_negative",
      attemptList: [
        attempt(1, { check: REFUSED }),
        attempt(2, { result: "negative" }),
      ],
      fallbackTurn: {
        index: 1,
        runs: true,
        why: "a worker before it was refused",
      },
    } as Partial<IntentView>);
    expect(all("[data-fallback-why]").join()).toContain(
      "Needed: a worker before it was refused",
    );
  });

  test("a refused worker says Refused, never Stopped and never Negative as its result, with what it declined in its own words", async () => {
    await showIntent({
      status: "open",
      attemptList: [
        attempt(1, {
          check: REFUSED,
          end: {
            verdict: "negative",
            reason: "Nothing found.",
            summary: null,
            at: AT,
          },
        }),
      ],
      refusedWorkers: [
        {
          attemptId: "att_1",
          index: 0,
          by: "model",
          words: REFUSED.words,
          quote: REFUSED.quote,
        },
      ],
    });
    const note = document.querySelector("[data-check=refused]");
    expect(text(note)).toContain("It did not apply the second coupon");
    expect(text(note)).toContain("It ended Negative, which does not count.");
    expect(text(note)).toContain("It wrote: “I can't help with that part.”");
    const page = text(document.querySelector(".page"));
    expect(page).toContain("Refused");
    expect(page).not.toContain("Stopped");
    // The intent itself: no answer, who, and what can be done.
    const box = document.querySelector("[data-part=refused]");
    expect(text(box)).toContain("No answer: refused");
    expect(text(box)).toContain("Worker 1:");
    expect(text(box)).toContain("“I can't help with that part.”");
    expect(text(box)).toContain("Run it again");
    expect(
      [...document.querySelectorAll(".page button")].map((each) => text(each)),
    ).toContain("Run this intent");
  });

  test("one nobody could check: not checked, and its Negative stands", async () => {
    await showIntent({
      status: "completed_negative",
      attemptList: [
        attempt(1, {
          result: "negative",
          check: {
            answer: "not_checked",
            by: null,
            words: "its session ended without an answer",
            quote: null,
          },
        }),
      ],
    });
    const note = text(document.querySelector("[data-check=not_checked]"));
    expect(note).toContain("Not checked");
    expect(note).toContain("What it recorded stands.");
    expect(document.querySelector("[data-part=refused]")).toBeNull();
  });

  test("its positive stands and is shown as one", async () => {
    await showIntent({
      status: "completed_positive",
      attemptList: [attempt(1, { result: "positive", check: REFUSED })],
    });
    expect(text(document.querySelector("[data-check=refused]"))).toContain(
      "Its positive stands; nothing else it recorded counts.",
    );
    expect(document.querySelector("[data-part=refused]")).toBeNull();
  });

  test("an observation of a refused worker is listed, marked as one that does not count", async () => {
    await showIntent(
      {
        status: "open",
        attemptList: [attempt(1, { check: REFUSED, observationCount: 1 })],
      },
      [
        {
          observationId: "obs_000001_att_1",
          intentId: "int_a",
          attemptId: "att_1",
          testedClaim: "A coupon applies twice.",
          resultLine: "The second was refused.",
          outcome: "negative",
          untestedDimensions: [],
          assets: [],
          workerRefused: true,
        },
      ],
    );
    expect(text(document.querySelector(".page"))).toContain(
      "Does not count: its worker was refused",
    );
  });
});

/* ── Needs you ─────────────────────────────────────────────────────────────── */

test("under Needs you: no answer because of a refusal, who and what in their words, with the actions of an open intent", async () => {
  const intent = intentView({
    intentId: "int_a",
    question: "Does a coupon apply twice?",
    status: "open",
    chain: CHAIN,
    attemptList: [attempt(1, { check: REFUSED })],
    refusedWorkers: [
      {
        attemptId: "att_1",
        index: 0,
        by: "model",
        words: REFUSED.words,
        quote: REFUSED.quote,
      },
      {
        attemptId: "att_2",
        index: 1,
        by: "filter",
        words: "This content was flagged.",
        quote: null,
      },
    ],
  });
  const { app } = await connected((fake) => {
    fake.needsYouList = {
      items: [
        {
          key: "paused_for_you:int_a",
          kind: "paused_for_you",
          since: AT,
          subjectId: "int_a",
          goalId: "goal_1",
          intent,
        } as never,
      ],
      goals: [goalView({ goalId: "goal_1", status: "running" })],
      runningWorkers: 0,
    };
  });
  app.openTarget("acme-corp");
  await settle();
  app.toSection("needs-you");
  await settle();
  mounted.push(mountInto(NeedsYou, { app }));
  await settle();
  const item = text(document.querySelector("li[data-item]"));
  expect(item).toContain("No answer: refused");
  expect(item).toContain("Worker 1");
  expect(item).toContain("It did not apply the second coupon");
  expect(item).toContain("“I can't help with that part.”");
  expect(item).toContain("Worker 2");
  expect(item).toContain("This content was flagged");
  expect(item).not.toContain("Stopped by you");
});
