/**
 * An intent's own page (A20, round intentpage), mounted in the target's shell against a real
 * `App` over the hand-written control plane: the way there from the table's row and back to
 * the tab as it was, the row's record laid out in full, what can be done per status, the
 * attempts' fold, the live record — what was folded, opened or typed outlives an update, and
 * a gap in the feed is made good — a missing intent and a failed read. Asserted on strings,
 * never on nodes.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { compile } from "svelte/compiler";

import type {
  GoalObservationView,
  IntentAttemptView,
  IntentRunOrder,
  IntentView,
} from "@bit/contracts";
import { RunRefused } from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import { applyPlace, parsePath, pathOf, placeOf } from "../../src/lib/place";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  AT,
  FakeServer,
  attemptNarration,
  goalSettingsView,
  goalView,
  intentView,
  liveCursor,
  liveItem,
  ok,
  refused,
  runStarted,
  triageView,
  unreachable,
} from "../fakeServer";
import { click, clickOn, mountInto, settle, type Mounted } from "./dom";

const TAB = "/t/acme-corp/goals/goal_1/intents";
const PAGE = `${TAB}/int_a`;

const attempt = (
  number: number,
  over: Partial<IntentAttemptView> = {},
): IntentAttemptView => ({
  attemptId: `att_${String(number)}`,
  number,
  status: "succeeded",
  chainIndex: 0,
  pill: { harness: null, model: "m-1", thinking: null },
  definitionId: "worker",
  harnessSessionId: null,
  startedAt: AT,
  endedAt: AT + 60_000,
  result: "negative",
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
const observation = (
  sequence: number,
  over: Partial<GoalObservationView> = {},
): GoalObservationView => ({
  observationId: `obs_${String(sequence).padStart(6, "0")}_att_1`,
  intentId: "int_a",
  attemptId: "att_1",
  testedClaim: `Claim ${String(sequence)}.`,
  resultLine: `Result ${String(sequence)}.`,
  outcome: "negative",
  untestedDimensions: [],
  assets: [],
  ...over,
});
const A = (over: Partial<IntentView> = {}): IntentView =>
  intentView({
    intentId: "int_a",
    question: "Is the coupon used once?",
    ...over,
  });
const B = intentView({ intentId: "int_b", question: "Are totals in cents?" });

let mounted: Mounted[] = [];
let copied: string[] = [];
const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
beforeEach(() => {
  copied = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: (words: string) => {
        copied.push(words);
        return Promise.resolve();
      },
    },
  });
});
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
  if (clipboard === undefined) Reflect.deleteProperty(navigator, "clipboard");
  else Object.defineProperty(navigator, "clipboard", clipboard);
});

interface Records {
  intents: readonly IntentView[];
  observations: readonly GoalObservationView[];
  status: "running" | "paused" | "completed_met";
}
/** The app at an address, as a cold load or a second tab opens it. */
const showAt = async (
  path: string,
  over: Partial<Records> = {},
  arrange: (fake: FakeServer) => void = () => {},
) => {
  const records: Records = {
    intents: [A(), B],
    observations: [],
    status: "running",
    ...over,
  };
  const fake = new FakeServer();
  const goal = () =>
    goalView({ goalId: "goal_1", title: "Coupons", status: records.status });
  fake.onGoals = () => ok({ goals: [goal()] });
  fake.onGoal = () => ok(goal());
  // Each attempt's transcript is the server's to say whose it is: this goal's int_a.
  fake.onAttemptNarration = (_baseUrl, _targetId, attemptId) =>
    ok(attemptNarration({ attemptId, goalId: "goal_1", intentId: "int_a" }));
  fake.onIntents = () => ok({ intents: [...records.intents] });
  fake.onGoalObservations = () =>
    ok({ observations: [...records.observations] });
  arrange(fake);
  const clock = new FakeCountdown();
  const app = new App(fake, clock);
  app.password = "correct-horse";
  await app.connect();
  mounted = [mountInto(TitleBar, { app }), mountInto(Target, { app })];
  await settle();
  void applyPlace(app, parsePath(path));
  await settle();
  await settle();
  return { app, fake, clock, records };
};
const show = (
  intent: Partial<IntentView>,
  over: Partial<Records> = {},
  arrange?: (fake: FakeServer) => void,
) => showAt(PAGE, { intents: [A(intent), B], ...over }, arrange);

const flat = (node: Element): string =>
  node.textContent?.replace(/\s+/gu, " ").trim() ?? "";
const text = (selector: string): string => {
  const node = document.querySelector(selector);
  return node === null ? "" : flat(node);
};
const all = (selector: string): string[] =>
  [...document.querySelectorAll(selector)].map(flat);
const has = (selector: string): boolean =>
  document.querySelector(selector) !== null;
const part = (name: string): string => text(`.page [data-part=${name}]`);
const press = async (selector: string, words?: string): Promise<void> => {
  const node = [...document.querySelectorAll(selector)].find(
    (each) => words === undefined || flat(each) === words,
  );
  if (node === undefined) throw new Error(`no ${selector} ${words ?? ""}`);
  click(node);
  await settle();
};
const here = (app: App): string => pathOf(placeOf(app));
const actions = (): string[] => all(".page .actions button");
const crumb = (words: string): HTMLAnchorElement => {
  const found = [
    ...document.querySelectorAll<HTMLAnchorElement>(".crumbs a"),
  ].find((each) => flat(each) === words);
  if (found === undefined) throw new Error(`no crumb ${words}`);
  return found;
};
const focused = (): string =>
  document.activeElement === null || document.activeElement === document.body
    ? ""
    : flat(document.activeElement);

describe("the way there and back", () => {
  test("a row's Open as page is a real link left of ⋯, on every row; it opens the page and leaves the row folded", async () => {
    const { app } = await showAt(TAB, { status: "completed_met" });
    const links = [
      ...document.querySelectorAll(
        "tr[data-intent] [aria-label='Open as page']",
      ),
    ];
    // Also where an ended goal's row has no menu.
    expect(links.map((each) => each.getAttribute("href"))).toEqual([
      PAGE,
      `${TAB}/int_b`,
    ]);
    // A middle click and a click with Ctrl are the browser's: a second tab.
    expect(clickOn(links[0]!, { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(here(app)).toBe(TAB);
    expect(clickOn(links[0]!).defaultPrevented).toBe(true);
    await settle();
    expect(here(app)).toBe(PAGE);
    expect(app.intentExpanded).toBe("");
    expect(text(".page h1")).toBe("Is the coupon used once?");
  });

  test("Tab meets the row, then Open as page, then ⋯; the rest of the row still unfolds in place", async () => {
    const { app } = await showAt(TAB);
    expect(
      [
        ...document.querySelectorAll("tr[data-intent=int_a] :is(button, a)"),
      ].map(
        (each) =>
          each.getAttribute("aria-label") ?? each.className.split(" ")[0],
      ),
    ).toEqual(["expand", "Open as page", "Intent actions"]);
    await press("tr[data-intent=int_a] .expand");
    expect(here(app)).toBe(`${TAB}?intent=int_a`);
    expect(has("#intent-details-int_a")).toBe(true);
    expect(has(".page")).toBe(false);
  });

  test("a cold load of its address draws it without the goal's tabs, under Goals › goal › Intents › the question", async () => {
    const { app } = await showAt(PAGE);
    expect(here(app)).toBe(PAGE);
    expect(has("[role=tablist]")).toBe(false);
    expect(crumb("Goals").getAttribute("href")).toBe("/t/acme-corp");
    expect(crumb("Intents").getAttribute("href")).toBe(TAB);
    expect(all(".crumbs [aria-current=page]")).toEqual([
      "Is the coupon used once?",
    ]);
    // The crumbs are the one way back: the page draws none of its own.
    expect(
      all(".page a").filter((each) => /intents|back/iu.test(each)),
    ).toEqual([]);
  });

  test("the Intents crumb goes back to the tab as it was: search, filter, page size, the row unfolded, focus on the row left", async () => {
    const many = Array.from({ length: 30 }, (_, at) =>
      intentView({
        intentId: `int_${String(at)}`,
        question: `Question ${String(at)}?`,
      }),
    );
    const { app } = await showAt(`${TAB}?intent=int_1`, { intents: many });
    app.intentSearch = "question";
    app.intentStatusFilter = "open";
    app.intentListPageSize = 10;
    app.intentListPage = 2;
    await settle();
    await press("tr[data-intent=int_28] [aria-label='Open as page']");
    expect(here(app)).toBe(`${TAB}/int_28`);
    const back = crumb("Intents");
    expect(back.getAttribute("href")).toBe(`${TAB}?intent=int_1`);
    expect(clickOn(back, { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(clickOn(back).defaultPrevented).toBe(true);
    await settle();
    await settle();
    expect(here(app)).toBe(`${TAB}?intent=int_1`);
    expect(app.intentSearch).toBe("question");
    expect(app.intentStatusFilter).toBe("open");
    expect([app.intentListPage, app.intentListPageSize]).toEqual([2, 10]);
    expect(focused()).toContain("Question 28?");
  });

  test("a filter that hides the row by now is left alone, and focus is on the tab's heading", async () => {
    const { app } = await showAt(TAB);
    app.intentStatusFilter = "proposed";
    await settle();
    await applyPlace(app, parsePath(PAGE));
    await settle();
    await press(".crumbs a", "Intents");
    await settle();
    expect(app.intentStatusFilter).toBe("proposed");
    expect(focused()).toBe("Intents");
  });

  test("Back from the page lands on the tab, Forward on the page; one intent's page to another's", async () => {
    const { app, fake } = await showAt(TAB);
    await press("tr[data-intent=int_a] [aria-label='Open as page']");
    const reads = fake.countOf("intents");
    await applyPlace(app, parsePath(TAB));
    await settle();
    expect(here(app)).toBe(TAB);
    expect(has("tr[data-intent=int_a]")).toBe(true);
    await applyPlace(app, parsePath(PAGE));
    await settle();
    expect(text(".page h1")).toBe("Is the coupon used once?");
    await applyPlace(app, parsePath(`${TAB}/int_b`));
    await settle();
    expect(here(app)).toBe(`${TAB}/int_b`);
    expect(text(".page h1")).toBe("Are totals in cents?");
    // All of it is one goal's: nothing is opened again.
    expect(fake.countOf("intents")).toBe(reads);
  });

  test("an attempt's transcript is one level below: its intent crumb is this page, with the attempt unfolded and in focus", async () => {
    const { app } = await show({
      attemptList: [attempt(1), attempt(2)],
    });
    await press("[data-attempt=att_1] .transcript-link");
    expect(here(app)).toBe(`${PAGE}/attempts/att_1`);
    const up = crumb("Is the coupon used once?");
    expect(up.getAttribute("href")).toBe(PAGE);
    expect(crumb("Intents").getAttribute("href")).toBe(TAB);
    click(up);
    await settle();
    await settle();
    expect(here(app)).toBe(PAGE);
    expect(document.activeElement?.getAttribute("data-attempt")).toBe("att_1");
    expect(
      document
        .querySelector("[data-attempt=att_1] .fold")
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
  });

  test("the Intents crumb of an attempt opened by its own link focuses its intent's row", async () => {
    const { app } = await show({ attemptList: [attempt(1)] });
    await applyPlace(app, parsePath(`/t/acme-corp`));
    await applyPlace(app, parsePath(`${PAGE}/attempts/att_1`));
    await settle();
    await settle();
    expect(app.intentPageId).toBe("");
    await press(".crumbs a", "Intents");
    await settle();
    expect(focused()).toContain("Is the coupon used once?");
  });

  test("the narrow title bar's … lists the crumbs before the last two, Intents and the question", async () => {
    const { app } = await showAt(PAGE);
    await press(".crumb-more button");
    expect(all(".crumb-more .more-option .option-name")).toEqual([
      "acme-corp",
      "Goals",
      "Coupons",
    ]);
    await press(".crumb-more .more-option", "Coupons Goal");
    expect(here(app)).toBe("/t/acme-corp/goals/goal_1");
    expect(has(".page")).toBe(false);
  });

  test("picking this goal in its switcher is the tab the intent is on", async () => {
    const { app } = await showAt(PAGE);
    await press(".crumbs > * > button", "Coupons");
    await press(".goal-option");
    expect(here(app)).toBe(TAB);
  });
});

describe("no such intent, and reads that do not come", () => {
  test("an id this goal does not have says so, with the one way back", async () => {
    const { app } = await showAt(`${TAB}/int_zz`);
    expect(part("missing")).toStartWith("No such intent");
    expect(text(".crumbs [aria-current=page]")).toBe("Intent");
    await press(".page button", "Back to Intents");
    expect(here(app)).toBe(TAB);
  });

  test("while its goal's intents are read there are bones, never the missing words", async () => {
    let release = (): void => {};
    await showAt(PAGE, {}, (fake) => {
      release = fake.hold("intents");
    });
    expect(has("[data-part=loading]")).toBe(true);
    expect(has("[data-part=missing]")).toBe(false);
    release();
    await settle();
    await settle();
    expect(text(".page h1")).toBe("Is the coupon used once?");
  });

  test("a failed read says why and offers one more", async () => {
    let answer = false;
    await showAt(PAGE, {}, (fake) => {
      fake.onIntents = () =>
        answer ? ok({ intents: [A()] }) : unreachable("No server answered.");
    });
    expect(part("failed")).toContain("Try again");
    answer = true;
    await press(".page button", "Try again");
    await settle();
    expect(text(".page h1")).toBe("Is the coupon used once?");
  });

  test("a later read that fails keeps the page, with why", async () => {
    const { app, fake } = await showAt(PAGE);
    fake.onIntents = () => unreachable("No server answered.");
    await app.loadIntents("goal_1");
    await settle();
    expect(text(".page h1")).toBe("Is the coupon used once?");
    expect(text(".needs [role=alert]")).not.toBe("");
  });

  test("observations that could not be read are said and read again", async () => {
    let answer = false;
    await show(
      { attemptList: [attempt(1, { observationCount: 1 })] },
      {},
      (fake) => {
        fake.onGoalObservations = () =>
          answer
            ? ok({ observations: [observation(7)] })
            : unreachable("No server answered.");
      },
    );
    expect(part("observations")).toContain("could not be read");
    answer = true;
    await press("[data-part=observations] button", "Try again");
    await settle();
    expect(part("observations")).toContain("Claim 7.");
  });
});

describe("what can be done, per status", () => {
  const closure = {
    roundId: "r1",
    attemptIds: ["att_9"],
    conditions: "as alice",
    reason: "att_9 tested it.",
    closedAt: AT,
  };
  const rejection = { reason: "Out of scope.", at: AT, from: "open" as const };
  for (const [name, intent, wanted, goal] of [
    ["open", {}, ["Run this intent", "Suggest a worker…", "Reject…"]],
    [
      "proposed",
      { status: "proposed" },
      ["Approve", "Decline…", "Suggest a worker…"],
    ],
    [
      "claimed",
      {
        status: "claimed",
        claimedByAttemptId: "att_1",
        attemptList: [attempt(1, { status: "running", endedAt: null })],
      },
      ["Open worker", "Stop worker…"],
    ],
    ["completed", { status: "completed_negative" }, ["Reopen"]],
    ["closed by planner", { status: "closed_by_planner", closure }, ["Reopen"]],
    ["rejected", { status: "rejected", rejection }, ["Reopen"]],
    ["open, goal paused", {}, ["Suggest a worker…", "Reject…"], "paused"],
    // The server refuses every one of them once the goal has ended.
    ["open, goal ended", {}, [], "completed_met"],
  ] as const)
    test(`${name}: ${wanted.length === 0 ? "nothing" : wanted.join(", ")}, as the row's menu`, async () => {
      const over = {
        intents: [A(intent), B],
        ...(goal === undefined ? {} : { status: goal }),
      };
      const { app } = await showAt(TAB, over);
      app.intentsFinishedOpen = true;
      await settle();
      const menu = "tr[data-intent=int_a] .row-menu";
      const offered: string[] = [];
      if (has(menu)) {
        await press(menu);
        offered.push(...all("[role=menuitem]"));
        await press(menu);
      }
      await applyPlace(app, parsePath(PAGE));
      await settle();
      expect(actions()).toEqual([...wanted]);
      expect(actions()).toEqual(offered);
    });

  test("Approve moves it at once; focus stays on the page's actions", async () => {
    const { app, fake, records } = await show({ status: "proposed" });
    fake.onApproveIntent = () => {
      records.intents = [A(), B];
      return ok(A());
    };
    await press(".page .actions button", "Approve");
    await settle();
    expect(fake.countOf("approveIntent")).toBe(1);
    expect(actions()[0]).toBe("Run this intent");
    expect(focused()).toBe("Run this intent");
    expect(here(app)).toBe(PAGE);
  });

  test("a refused Reopen says the server's words on the page", async () => {
    const { fake } = await show({ status: "completed_negative" });
    fake.onReopenIntent = () =>
      refused({
        _tag: "IntentRefused",
        reason: "goal_not_running",
        detail: "The goal has just ended.",
      } as never);
    await press(".page .actions button", "Reopen");
    await settle();
    expect(text("[data-move-detail]")).not.toBe("");
  });

  test("Reject… is the row's dialog; a live record leaves it open with its typed reason", async () => {
    const { fake, records } = await show({});
    await press(".page .actions button", "Reject…");
    const field = document.querySelector<HTMLTextAreaElement>(
      "[role=dialog] textarea",
    )!;
    field.value = "Not ours to test";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    records.intents = [A({ workerSkills: ["decode"] }), B];
    fake.watch.send(liveCursor({ sequence: 1, caughtUp: true }));
    fake.watch.send(
      liveItem({ kind: "intent.chain", goalId: "goal_1", sequence: 2 }),
    );
    await settle();
    expect(part("workers")).toContain("decode");
    expect(
      document.querySelector<HTMLTextAreaElement>("[role=dialog] textarea")
        ?.value,
    ).toBe("Not ours to test");
  });

  test("Run this intent is the run dialog; the run it starts is in focus on the page, and the table is left folded", async () => {
    const { app, fake, records } = await show({});
    await press(".page .actions button", "Run this intent");
    expect(app.runIntentId).toBe("int_a");
    expect(has("[role=dialog]")).toBe(true);
    fake.onStartRun = () => {
      records.intents = [
        A({
          status: "claimed",
          claimedByAttemptId: "att_1",
          attemptList: [attempt(1, { status: "running", endedAt: null })],
        }),
        B,
      ];
      return ok(
        runStarted({
          attemptId: "att_1",
          intentId: "int_a",
          instanceFallback: { requested: "pi", reason: "it is off" },
        }),
      );
    };
    await app.startRun();
    await settle();
    await settle();
    expect(document.activeElement?.getAttribute("data-attempt")).toBe("att_1");
    expect(app.intentExpanded).toBe("");
    expect(text(".needs .fallback")).toContain("it is off");
    // It is said of the intent that ran, not of the next one opened.
    await applyPlace(app, parsePath(`${TAB}/int_b`));
    await settle();
    expect(has(".needs .fallback")).toBe(false);
  });

  test("a Run refused at the target's limit leads from here to that setting, leaving no dialog behind (round runlimit)", async () => {
    const { app, fake } = await show({});
    await press(".page .actions button", "Run this intent");
    fake.onStartRun = () =>
      refused(
        new RunRefused({ reason: "target_at_capacity", detail: "Full." }),
      );
    await app.startRun();
    await settle();
    // SvelteKit's router listens on <html> and follows any link not answered by then, which
    // moves the address and leaves the app, and this dialog, where they were.
    const answered: boolean[] = [];
    const router = (event: Event) => answered.push(event.defaultPrevented);
    document.documentElement.addEventListener("click", router);
    await press("[role=dialog] [role=alert] a");
    document.documentElement.removeEventListener("click", router);
    expect(answered).toEqual([true]);
    await settle();
    expect(here(app)).toBe("/t/acme-corp/settings/goal-defaults");
    expect(has("[role=dialog]")).toBe(false);
    expect(has(".page h1#intent-question")).toBe(false);
    expect(has("#target-max-concurrent")).toBe(true);
  });

  test("a parked worker's intent shows Run, off, with why", async () => {
    const parked = {
      attemptId: "att_1",
      reportId: "rep_1",
      with: "triager" as const,
      since: AT,
    };
    await show({
      status: "claimed",
      claimedByAttemptId: "att_1",
      parked: parked as never,
      attemptList: [attempt(1, { parked: parked as never })],
    });
    const run = [...document.querySelectorAll(".page .actions button")].find(
      (each) => flat(each) === "Run this intent",
    );
    expect(run?.getAttribute("aria-disabled")).toBe("true");
    click(run!);
    await settle();
    expect(has("[role=dialog]")).toBe(false);
  });
});

describe("the record", () => {
  test("the header: status, what it waits for, a finding intent's claim and its outcome in bit's words", async () => {
    await show({
      kind: "finding",
      status: "completed_positive",
      result: { state: "confirmed", workers: 1, observationIds: [] } as never,
      markers: [
        {
          id: "m1",
          kind: "present",
          text: "B's report comes back",
          result: "observed",
          note: "report 91 came back",
          attemptNumber: 1,
        },
        { id: "m2", kind: "absent", text: "no refusal" },
      ],
      attemptList: [attempt(1, { result: "positive" })],
      reports: [
        {
          reportId: "rep_1",
          attemptId: "att_1",
          state: "accepted",
          stage: "review",
          count: null,
          findingId: "F-9",
          runs: [],
          submittedAt: AT,
          updatedAt: AT,
        } as never,
      ],
      linkedIntents: [
        {
          intentId: "int_b",
          question: "Are totals in cents?",
          status: "completed_positive",
          observations: [
            {
              observationId: "obs_000127_att_4",
              outcome: "positive",
              line: "Two routes take an id.",
            },
          ],
        },
      ],
    });
    expect(text(".status-line")).toStartWith("Completed · Confirmed Finding");
    expect(text(".page .label")).toBe("Claim to confirm");
    // Said once, in the header, and as the finding its accepted report became.
    expect(all("[data-outcome]")).toHaveLength(1);
    expect(text("[data-outcome]")).toEndWith("Its report was accepted as F-9.");
    expect(has(".needs .box")).toBe(false);
    expect(part("markers")).toContain(
      "declared before testing · results from attempt 1",
    );
    expect(part("markers")).toContain("report 91 came back");
    expect(part("markers")).toContain("No worker reported it");
    expect(part("built-on")).toContain("#127 positive Two routes take an id.");
    expect(
      [...document.querySelectorAll("[data-part=built-on] a")].map((each) =>
        each.getAttribute("href"),
      ),
    ).toEqual([`${TAB}/int_b`, "/t/acme-corp/observations/obs_000127_att_4"]);
    expect(
      document.querySelector("[data-finding] a")?.getAttribute("href"),
    ).toBe("/t/acme-corp/findings/F-9");
  });

  test("a planner's long question is cut with a way to all of it; one that fits, or a short one, has none", async () => {
    const laidOut = (name: "scrollHeight" | "clientHeight", value: number) => {
      const before = Object.getOwnPropertyDescriptor(
        HTMLElement.prototype,
        name,
      );
      Object.defineProperty(HTMLElement.prototype, name, {
        configurable: true,
        get: () => value,
      });
      return () => {
        if (before === undefined)
          Reflect.deleteProperty(HTMLElement.prototype, name);
        else Object.defineProperty(HTMLElement.prototype, name, before);
      };
    };
    const cut = (): boolean =>
      document.querySelector(".page h1")?.classList.contains("cut") === true;
    const question = "Does the export check its owner? ".repeat(40).trim();
    await show({ question });
    expect(has(".page .all")).toBe(false);
    for (const each of mounted) each.destroy();
    mounted = [];
    const restore = [
      laidOut("scrollHeight", 480),
      laidOut("clientHeight", 120),
    ];
    try {
      await show({});
      expect([cut(), has(".page .all")]).toEqual([false, false]);
      for (const each of mounted) each.destroy();
      mounted = [];
      await show({ question });
      expect(text(".page h1")).toBe(question);
      expect([cut(), text(".page .all")]).toEqual([
        true,
        "Show the whole question",
      ]);
      await press(".page .all");
      expect([cut(), text(".page .all")]).toEqual([false, "Show less"]);
      await press(".page .all");
      expect(cut()).toBe(true);
    } finally {
      for (const each of restore) each();
    }
  });

  test("what it is: its round, note, anchors by number, node, question and who builds on it, each a link to its page", async () => {
    await show(
      {
        anchoredTo: ["obs_000013_att_1"],
        addressesDimension: "obs_000013_att_1#u0",
        nodes: ["GET shop.test/api/orders/{id}"],
        usedBy: ["int_b"],
        promotion: {
          roundId: "r1",
          draftId: null,
          note: "A lead worth a look.",
          approvalReason: null,
          approvalBy: null,
        },
      },
      {
        observations: [
          observation(13, {
            intentId: "int_b",
            untestedDimensions: [
              {
                address: "obs_000013_att_1#u0",
                text: "Is the owner checked?",
                about: "shop.test/api",
              } as never,
            ],
          }),
        ],
      },
    );
    const what = part("what");
    for (const words of [
      "A planner round · Main agent",
      "A lead worth a look.",
      "#13",
      "GET shop.test/api/orders/{id}",
      "Is the owner checked? about shop.test/api",
      "→ int_b",
    ])
      expect(what).toContain(words);
    const hrefs = [...document.querySelectorAll("[data-part=what] a")].map(
      (each) => each.getAttribute("href") ?? "",
    );
    expect(hrefs[0]).toBe("/t/acme-corp/observations/obs_000013_att_1");
    expect(hrefs[1]).toContain("/surface");
    expect(hrefs.at(-1)).toBe(`${TAB}/int_b`);
  });

  test("its observations are short rows, newest first, each a link to its page; another intent's are not here", async () => {
    await show(
      {
        attemptList: [attempt(1, { observationCount: 3 })],
        triagePending: [
          triageView({
            triageId: "tri_9",
            observationId: "obs_000009_att_1",
            attemptId: "att_1",
            status: "running",
          }),
        ],
      },
      {
        observations: [
          observation(7, {
            outcome: "inconclusive",
            inconclusiveReason: "rate_limited",
            resultLine: null,
          }),
          observation(8, {
            outcome: "positive",
            triage: {
              triageId: "tri_8",
              status: "valid",
              cause: null,
              reason: null,
              decidedBy: "triager",
              contested: {
                decidedBy: "operator",
                requestIds: ["344"],
                reason: "not the owner",
              },
            } as never,
          }),
          observation(9, {
            outcome: "positive",
            triage: {
              triageId: "tri_9",
              status: "pending",
              cause: null,
              reason: null,
              decidedBy: null,
            } as never,
          }),
          observation(10, { intentId: "int_b" }),
        ],
      },
    );
    const rows = all("[data-part=observations] li");
    expect(rows.map((each) => each.split(" ")[0])).toEqual(["#9", "#8", "#7"]);
    expect(rows[0]).toContain("Triage · being checked attempt 1");
    expect(rows[1]).toContain("Triage · valid");
    expect(rows[1]).toContain("You dismissed the result");
    expect(rows[2]).toContain("Rate-limited");
    expect(
      document
        .querySelector("[data-part=observations] li a")
        ?.getAttribute("href"),
    ).toBe("/t/acme-corp/observations/obs_000009_att_1");
  });

  test("closed by planner: why, and each cited attempt with its conditions and transcript", async () => {
    await show(
      {
        status: "closed_by_planner",
        closure: {
          roundId: "r1",
          attemptIds: ["att_9"],
          conditions: "as alice",
          reason: "Another attempt tested it.",
          closedAt: AT,
        },
      },
      {
        intents: [
          A({
            status: "closed_by_planner",
            closure: {
              roundId: "r1",
              attemptIds: ["att_9"],
              conditions: "as alice",
              reason: "Another attempt tested it.",
              closedAt: AT,
            },
          }),
          intentView({
            intentId: "int_b",
            attemptList: [
              attempt(1, {
                attemptId: "att_9",
                conditions: "signed in as alice, no proxy",
              }),
            ],
          }),
        ],
      },
    );
    expect(text(".needs")).toContain("Another attempt tested it.");
    expect(text(".needs")).toContain("Under: as alice.");
    expect(part("cited")).toContain("signed in as alice, no proxy");
    expect(
      document
        .querySelector("[data-part=cited] .transcript-link")
        ?.getAttribute("href"),
    ).toBe(`${TAB}/int_b/attempts/att_9`);
    expect(part("workers")).toBe("");
  });

  test("a positive waiting for triage: the card, with its requests beside it as the observation page draws them", async () => {
    await show({
      triagePending: [
        triageView({ triageId: "tri_1", observationId: "obs_000005_att_1" }),
      ],
    });
    expect(text(".needs .triage-card")).toContain("#5");
    expect(all(".needs .triage-card button")).toContain("Mark valid");
    expect(
      document
        .querySelector(".needs .triage-card [data-cited-requests]")
        ?.querySelectorAll("[data-request]").length,
    ).toBe(3);
    await press(".needs [data-request='6204']");
    expect(copied).toEqual(["6204"]);
  });

  test("the workers are left out of an intent rejected before any ran, as in its row", async () => {
    await show({
      status: "rejected",
      rejection: { reason: "Out of scope.", at: AT, from: "open" },
    });
    expect(text(".page")).toContain("Out of scope.");
    expect(has(".page [data-part=what]")).toBe(true);
    expect(has(".page [data-part=workers]")).toBe(false);
  });

  test("history is whole, newest first and the last block; what an intent lacks is left out", async () => {
    await show({
      history: [
        { at: AT, who: "you", text: "added it" },
        { at: AT + 1000, who: "loop", text: "started attempt 1" },
      ] as never,
    });
    expect(
      all("[data-part=history] li").map(
        (each) => /added|started/u.exec(each)?.[0],
      ),
    ).toEqual(["started", "added"]);
    expect(
      [...document.querySelectorAll(".page [data-part]")].map((each) =>
        each.getAttribute("data-part"),
      ),
    ).toEqual(["attempts", "what", "workers", "history"]);
    expect(part("attempts")).toContain("No attempts yet.");
  });
});

describe("the attempts", () => {
  const two = [
    attempt(1, {
      conditions: "signed in as alice",
      handoff: {
        state: "stored",
        summary: "Start from the cart.",
        reason: null,
      } as never,
      folder: "/work/att_1",
    }),
    attempt(2, { folder: "/work/att_2", conditions: "signed out" }),
  ];
  const open = (id: string): string | null | undefined =>
    document
      .querySelector(`[data-attempt=${id}] .fold`)
      ?.getAttribute("aria-expanded");

  test("newest first; the newest is open, an older one is its line and one thing about it until unfolded", async () => {
    await show({ attemptList: two });
    expect(all("[data-part=attempts] .fold")).toEqual([
      "Attempt 2",
      "Attempt 1",
    ]);
    expect(open("att_2")).toBe("true");
    expect(open("att_1")).toBe("false");
    expect(text("[data-attempt=att_1] [data-short]")).toBe("Handoff summary");
    expect(text("[data-attempt=att_1]")).not.toContain("signed in as alice");
    await press("[data-attempt=att_1] .fold");
    expect(text("[data-attempt=att_1]")).toContain("signed in as alice");
    expect(text("[data-attempt=att_1]")).toContain("Start from the cart.");
    await press("[data-attempt=att_2] .fold");
    expect(open("att_2")).toBe("false");
  });

  test("its folder is copied by the button beside it", async () => {
    await show({ attemptList: two });
    await press("[data-attempt=att_2] [aria-label='Copy folder path']");
    expect(copied).toEqual(["/work/att_2"]);
  });

  test("a newer attempt opens and nothing under the reader folds; another intent starts from its own newest", async () => {
    const { app, records } = await show({ attemptList: two });
    records.intents = [
      A({ attemptList: [...two, attempt(3, { status: "running" })] }),
      intentView({ intentId: "int_b", attemptList: two }),
    ];
    await app.loadIntents("goal_1");
    await settle();
    expect([open("att_3"), open("att_2"), open("att_1")]).toEqual([
      "true",
      "true",
      "false",
    ]);
    await press("[data-attempt=att_1] .fold");
    await applyPlace(app, parsePath(`${TAB}/int_b`));
    await settle();
    expect([open("att_2"), open("att_1")]).toEqual(["true", "false"]);
  });

  test("its second line has only what the first leaves out", async () => {
    await show({
      attemptList: [
        attempt(1),
        attempt(2, {
          definitionId: "race-conditions",
          startedAutomatically: true,
          resumedFrom: "att_1",
        }),
      ],
    });
    const more = text("[data-attempt=att_2] [data-more]");
    expect(more).toContain(
      "runs as race-conditions (planned: worker) · started automatically · resumed from attempt 1",
    );
    expect(more).not.toContain("Worker 1");
  });
});

describe("the live record", () => {
  test("a triage record moves the card and the observation's row; a folded attempt stays folded", async () => {
    const pending = observation(5, {
      outcome: "positive",
      triage: {
        triageId: "tri_1",
        status: "pending",
        cause: "timed_out",
        reason: null,
        decidedBy: null,
      } as never,
    });
    const list = [attempt(1, { observationCount: 1 })];
    const { fake, records } = await show(
      {
        attemptList: list,
        triagePending: [
          triageView({
            triageId: "tri_1",
            observationId: pending.observationId,
          }),
        ],
      },
      { observations: [pending] },
    );
    await press("[data-attempt=att_1] .fold");
    expect(part("observations")).toContain("Triage · pending");
    records.intents = [A({ attemptList: list }), B];
    records.observations = [
      observation(5, {
        outcome: "positive",
        triage: {
          ...pending.triage,
          status: "valid",
          decidedBy: "triager",
        } as never,
      }),
    ];
    fake.watch.send(liveCursor({ sequence: 1, caughtUp: true }));
    fake.watch.send(
      liveItem({ kind: "triage.valid", goalId: "goal_1", sequence: 2 }),
    );
    await settle();
    await settle();
    expect(has(".triage-card")).toBe(false);
    expect(part("observations")).toContain("Triage · valid");
    expect(
      document
        .querySelector("[data-attempt=att_1] .fold")
        ?.getAttribute("aria-expanded"),
    ).toBe("false");
  });

  /** The run order as the server answers it, for the live tests below (round intentorder). */
  const withOrder = (
    records: Records,
    held: { order?: IntentRunOrder | undefined },
  ) => ({
    onIntents: () =>
      ok({
        intents: [...records.intents],
        ...(held.order === undefined ? {} : { runOrder: held.order }),
      }),
  });
  const ORDER: IntentRunOrder = {
    roundId: "rnd_4",
    roundNumber: 4,
    reason: "The export decides the other two.",
  };

  test("its place and the order's reason reach an open page when a round sets an order, and a withdrawal when it is one (round intentorder)", async () => {
    const held: { order?: IntentRunOrder | undefined } = {};
    const { fake, records } = await show({ status: "open", runsNext: 2 });
    fake.onIntents = withOrder(records, held).onIntents;
    expect(text(".page [data-place]")).toBe("2nd in line");
    expect(has(".page [data-run-order]")).toBe(false);

    records.intents = [A({ status: "open", runsNext: 1 }), B];
    held.order = ORDER;
    fake.watch.send(liveCursor({ sequence: 1, caughtUp: true }));
    fake.watch.send(
      liveItem({ kind: "plan.order.set", goalId: "goal_1", sequence: 2 }),
    );
    await settle();
    await settle();
    expect(text(".page [data-place]")).toBe("Next");
    expect(all("[data-run-order]")).toEqual([
      "Order set in round 4 · The export decides the other two.",
    ]);

    // Another intent's order says nothing on the page of one that has no place in it.
    records.intents = [A({ status: "proposed" }), B];
    fake.watch.send(
      liveItem({
        id: "record:evt-2b",
        kind: "plan.order.set",
        goalId: "goal_1",
        sequence: 3,
      }),
    );
    await settle();
    await settle();
    expect(has("[data-run-order]")).toBe(false);

    // Withdrawn: the record a closed draft writes too.
    records.intents = [
      A({
        status: "closed_by_planner",
        closure: {
          roundId: "rnd_4",
          attemptIds: [],
          conditions: "",
          reason: "The export answered it.",
          closedAt: AT,
        },
      }),
      B,
    ];
    held.order = undefined;
    fake.watch.send(
      liveItem({
        id: "record:evt-3",
        kind: "intent.chain",
        goalId: "goal_1",
        sequence: 4,
      }),
    );
    await settle();
    await settle();
    expect(text(".page")).toContain(
      "Closed by planner · withdrawn before it started",
    );
    expect(has(".page [data-place]")).toBe(false);
    expect(has("[data-run-order]")).toBe(false);
  });

  test("a pause takes the places away, and so does Plan automatically saved off (round intentorder)", async () => {
    const { app, fake, records } = await show({ status: "open", runsNext: 1 });
    expect(text(".page [data-place]")).toBe("Next");
    fake.watch.send(liveCursor({ sequence: 1, caughtUp: true }));
    records.intents = [A({ status: "open" }), B];
    fake.watch.send(
      liveItem({
        kind: "record.other",
        goalId: "goal_1",
        goalStatus: { goalId: "goal_1", status: "paused" },
        sequence: 2,
      }),
    );
    await settle();
    await settle();
    expect(has(".page [data-place]")).toBe(false);

    // Saving this goal's settings leaves no record: the save itself reads them again.
    records.intents = [A({ status: "open", runsNext: 1 }), B];
    app.goalSettings.goalId = "goal_1";
    expect(await app.goalSettings.saveGoal(goalSettingsView({}).settings)).toBe(
      true,
    );
    await settle();
    expect(text(".page [data-place]")).toBe("Next");
  });

  test("after a gap in the feed the places and the order are the server's again (round intentorder)", async () => {
    const held: { order?: IntentRunOrder | undefined } = {};
    const { fake, clock, records } = await show({
      status: "open",
      runsNext: 2,
    });
    fake.onIntents = withOrder(records, held).onIntents;
    fake.watch.close({ _tag: "failed", detail: "Failed to fetch" });
    await settle();
    records.intents = [A({ status: "open", runsNext: 1 }), B];
    held.order = ORDER;
    clock.fire();
    await settle();
    fake.watch.send(liveCursor({ sequence: 9, caughtUp: true }));
    await settle();
    await settle();
    expect(text(".page [data-place]")).toBe("Next");
    expect(text(".page [data-run-order]")).toContain("round 4");
  });

  test("after a gap in the feed the page is read again, its observations and rounds too", async () => {
    const { fake, clock, records } = await show(
      { attemptList: [attempt(1, { observationCount: 1 })] },
      { observations: [observation(5)] },
    );
    fake.watch.close({ _tag: "failed", detail: "Failed to fetch" });
    await settle();
    records.intents = [
      A({
        question: "Is the coupon used twice?",
        attemptList: [attempt(1, { observationCount: 1 })],
      }),
      B,
    ];
    records.observations = [observation(5, { resultLine: "Read again." })];
    const rounds = fake.countOf("goalRounds");
    clock.fire();
    await settle();
    fake.watch.send(liveCursor({ sequence: 9, caughtUp: true }));
    await settle();
    await settle();
    expect(text(".page h1")).toBe("Is the coupon used twice?");
    expect(part("observations")).toContain("Read again.");
    expect(fake.countOf("goalRounds")).toBeGreaterThan(rounds);
  });

  test("a slow read of the observations never puts an older answer over a newer one", async () => {
    const { app, fake, records } = await show(
      { attemptList: [attempt(1, { observationCount: 1 })] },
      { observations: [observation(5, { resultLine: "Old." })] },
    );
    const release = fake.holdOne("goalObservations");
    const slow = app.loadGoalObservations("goal_1");
    records.observations = [observation(5, { resultLine: "New." })];
    await app.loadGoalObservations("goal_1");
    await settle();
    expect(part("observations")).toContain("New.");
    records.observations = [observation(5, { resultLine: "Late." })];
    release();
    await slow;
    await settle();
    expect(part("observations")).toContain("New.");
  });
});

describe("left and come back to (review 1)", () => {
  const LINKED = {
    attemptList: [
      attempt(1, { observationCount: 1 }),
      attempt(2, { conditions: "signed in" }),
    ],
  };
  const scroller = () => document.querySelector<HTMLElement>(".page .scroll")!;
  const unfolded = (id: string) =>
    document
      .querySelector(`[data-attempt=${id}] .fold`)
      ?.getAttribute("aria-expanded");

  test("browser Back from a transcript and from an observation finds the scroll, the folds and the focus; from the table it opens at its top", async () => {
    const { app } = await show(LINKED, { observations: [observation(5)] });
    await press("[data-attempt=att_1] .fold");
    await press("[data-attempt=att_2] .fold");
    const leaveBy = async (selector: string) => {
      scroller().scrollTop = 420;
      scroller().dispatchEvent(new Event("scroll"));
      document.querySelector<HTMLElement>(selector)!.focus();
      await press(selector);
      expect(here(app)).not.toBe(PAGE);
      await applyPlace(app, parsePath(PAGE));
      await settle();
      await settle();
      expect(scroller().scrollTop).toBe(420);
      expect([unfolded("att_1"), unfolded("att_2")]).toEqual(["true", "false"]);
    };
    await leaveBy("[data-attempt=att_1] .transcript-link");
    expect(focused()).toStartWith("Transcript");
    await leaveBy("[data-part=observations] a");
    expect(document.activeElement?.getAttribute("href")).toContain(
      "/observations/obs_000005_att_1",
    );
    await press(".crumbs a", "Intents");
    await settle();
    await press("tr[data-intent=int_a] [aria-label='Open as page']");
    expect(scroller().scrollTop).toBe(0);
    expect([unfolded("att_1"), unfolded("att_2")]).toEqual(["false", "true"]);
  });

  test("after Reject the focus is on the page, not nowhere; leaving with the dialog open closes it", async () => {
    const { app } = await show({});
    const open = async () => {
      const button = [
        ...document.querySelectorAll<HTMLElement>(".page .actions button"),
      ].find((each) => flat(each) === "Reject…")!;
      button.focus();
      click(button);
      await settle();
    };
    await open();
    await applyPlace(app, parsePath(TAB));
    await settle();
    expect(app.intentDialog).toBeNull();
    expect(has("[role=dialog]")).toBe(false);
    await applyPlace(app, parsePath(PAGE));
    await settle();
    await open();
    app.intentDialogText = "Not ours to test";
    await app.submitIntentDialog();
    await settle();
    await settle();
    expect(text(".status-line")).toStartWith("Rejected");
    expect(focused()).not.toBe("");
    expect(document.activeElement?.closest(".page")).not.toBeNull();
  });

  test("Back to Intents from an intent that is not there focuses the tab's heading", async () => {
    await showAt(`${TAB}/int_zz`);
    await press("[data-part=missing] button");
    await settle();
    expect(focused()).toBe("Intents");
  });

  test("a slow read of the intents never puts an older status over a newer one", async () => {
    const { app, fake, records } = await show({});
    const old = [A(), B];
    const rejected = [
      A({ status: "rejected", rejection: { reason: "No.", at: AT } }),
      B,
    ];
    const release = fake.holdOne("intents");
    const slow = app.loadIntents("goal_1");
    records.intents = rejected;
    await app.loadIntents("goal_1");
    await settle();
    expect(text(".status-line")).toStartWith("Rejected");
    records.intents = old;
    release();
    await slow;
    await settle();
    expect(text(".status-line")).toStartWith("Rejected");
  });
});

describe("what only the page draws (review 1)", () => {
  test("a fact check's statement", async () => {
    await show({ kind: "fact_check", statement: "Refunds need a manager." });
    expect(text("[data-statement]")).toBe("Refunds need a manager.");
  });

  test("a side-quest's chip in the header", async () => {
    await show({
      promotion: {
        approvalBy: "side_quest",
        approvalReason: "The admin host is outside the goal.",
      } as never,
    });
    expect(text(".status-line [data-side-quest]")).toBe("side-quest");
  });

  test("Reopen once, in the header, not in the closure's box too", async () => {
    await show({
      status: "closed_by_planner",
      closure: {
        reason: "Covered.",
        attemptIds: ["att_1"],
        conditions: "",
      } as never,
      attemptList: [attempt(1)],
    });
    expect(text(".needs .box")).toContain("Closed by planner");
    expect(all(".page button").filter((each) => each === "Reopen")).toEqual([
      "Reopen",
    ]);
  });

  test("an attempt's compactions, and why it is inconclusive in its chip", async () => {
    await show({
      attemptList: [
        attempt(1, {
          result: "inconclusive",
          end: {
            verdict: "inconclusive",
            inconclusiveReason: "rate_limited",
          } as never,
          compaction: { count: 2, resendState: true, handOffAfter: 3 } as never,
        }),
      ],
    });
    expect(text("[data-compaction]")).toStartWith("Compactions: 2");
    expect(text("[data-attempt=att_1] .line")).toContain(
      "Inconclusive · Rate-limited",
    );
  });

  test("a report whose review failed, with its ways forward", async () => {
    await show({
      attemptList: [attempt(1)],
      reportsWaiting: [
        {
          reportId: "rpt_7",
          goalId: "goal_1",
          intentId: "int_a",
          attemptId: "att_1",
          claim: "Alice reads Bob's invoice by its id.",
          stage: "review",
          failure: "The reviewer's session ended without a verdict.",
          failureKind: "no_verdict",
          failedRuns: [],
          failedAt: AT,
          submittedAt: AT,
        },
      ],
    });
    expect(text(".needs .report-card .claim")).toBe(
      "Alice reads Bob's invoice by its id.",
    );
    expect(all(".needs .report-card button")).toContain("Accept");
  });

  test("the page's one-line style does not reach the table's unfolded row", async () => {
    const path = new URL(
      "../../src/lib/components/IntentAttempts.svelte",
      import.meta.url,
    ).pathname;
    const css =
      compile(await Bun.file(path).text(), { filename: path }).css?.code ?? "";
    const sheet = document.head.appendChild(document.createElement("style"));
    sheet.textContent = css;
    try {
      const { app } = await showAt(TAB, {
        intents: [A({ attemptList: [attempt(1)] }), B],
      });
      app.intentExpanded = "int_a";
      await settle();
      const line = document.querySelector("#intent-details-int_a .line")!;
      expect(getComputedStyle(line).flexWrap).not.toBe("wrap");
      expect(getComputedStyle(line).minHeight).not.toBe("24px");
    } finally {
      sheet.remove();
    }
  });
});
