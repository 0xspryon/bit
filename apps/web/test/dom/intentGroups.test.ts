/**
 * The Intents tab in four groups (round intentgroups, A22), drawn: what needs the operator
 * first with its decision buttons, the row that was just decided, Finished and its pages, the
 * filter across the groups, and the counts the goal's tabs show.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type { GoalView, IntentView, TriageView } from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalNeeds,
  goalView,
  intentView,
  ok,
  refused,
  triageView,
} from "../fakeServer";
import { click, mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const NOW = Date.now();
const MIN = 60_000;

const text = (root: ParentNode | null = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();

const openIntents = async (
  intents: readonly IntentView[],
  goal: Partial<GoalView> = {},
) => {
  const fake = new FakeServer();
  /** What the server holds; `reread` shows it, as a live frame does. */
  const held = { intents: [...intents] };
  const view = goalView({ goalId: "goal_1", status: "running", ...goal });
  fake.onHarnesses = () => ok([]);
  fake.onGoals = () => ok({ goals: [view] });
  fake.onGoal = () => ok(view);
  fake.onIntents = () => ok({ intents: held.intents });
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  app.openGoal("goal_1", "intents");
  await settle();
  mounted.push(mountInto(Target, { app }));
  await settle();
  await settle();
  const reread = async (next: readonly IntentView[]) => {
    held.intents = [...next];
    await app.loadIntents("goal_1");
    await settle();
  };
  return { app, fake, held, reread };
};

const row = (intentId: string): HTMLElement => {
  const found = document.querySelector<HTMLElement>(
    `tr[data-intent="${intentId}"]`,
  );
  if (found === null) throw new Error(`no row ${intentId}`);
  return found;
};
/** The table read down: "[Needs you 2]" for a heading, the id for a row. */
const lines = (): string[] =>
  [
    ...document.querySelectorAll<HTMLElement>(
      "tr[data-intent-group], tr[data-intent]",
    ),
  ].map((each) =>
    each.dataset["intent"] !== undefined
      ? each.dataset["intent"]
      : `[${text(each.querySelector("h3"))}]`,
  );
const buttons = (intentId: string): HTMLButtonElement[] => [
  ...row(intentId).querySelectorAll<HTMLButtonElement>(".row-buttons button"),
];
const labels = (intentId: string): string[] =>
  buttons(intentId).map((each) => text(each));
const press = async (intentId: string, label: string): Promise<void> => {
  const button = buttons(intentId).find((each) => text(each) === label);
  if (button === undefined) throw new Error(`no ${label} on ${intentId}`);
  button.focus();
  click(button);
  await settle();
  await settle();
};
const menu = async (intentId: string): Promise<string[]> => {
  const trigger = row(intentId).querySelector<HTMLElement>(".row-menu");
  if (trigger === null) return [];
  click(trigger);
  await settle();
  const entries = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].map((each) => text(each));
  click(trigger);
  await settle();
  return entries;
};
const pick = async (intentId: string, label: string): Promise<void> => {
  click(row(intentId).querySelector(".row-menu") ?? document.body);
  await settle();
  const item = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((each) => text(each) === label);
  if (item === undefined) throw new Error(`no ${label} in ${intentId}'s menu`);
  click(item);
  await settle();
  await settle();
};
const search = async (words: string): Promise<void> => {
  const field = document.querySelector<HTMLInputElement>(
    '.intents input[type="search"]',
  );
  if (field === null) throw new Error("no search");
  field.value = words;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
};
const finishedToggle = (): HTMLElement => {
  const found = document.getElementById("intents-finished-toggle");
  if (found === null) throw new Error("no Finished heading");
  return found;
};
/** The row that holds focus, or where focus is instead. */
const focusedRow = (): string =>
  document.activeElement?.closest<HTMLElement>("tr[data-intent]")?.dataset[
    "intent"
  ] ??
  document.activeElement?.id ??
  "";

const proposal = (intentId: string, waited: number): IntentView =>
  intentView({
    intentId,
    status: "proposed",
    question: `Can Bob do ${intentId}? Test it as Bob.`,
    needsYou: [
      { kind: "approval", subjectId: intentId, since: NOW - waited * MIN },
    ],
  });
const PENDING: TriageView = triageView({
  triageId: "tri_1",
  intentId: "i-triage",
  status: "pending",
  cause: "proxy_unreachable",
});
/** The same, asked again: still pending, with a check of it running. */
const CHECKED_AGAIN: TriageView = {
  ...PENDING,
  runs: [{ endedAt: null } as TriageView["runs"][number]],
};
const triaging = intentView({
  intentId: "i-triage",
  status: "open",
  triagePending: [PENDING],
  needsYou: [
    { kind: "triage_pending", subjectId: "tri_1", since: NOW - 48 * MIN },
  ],
});
const attempt = (
  over: Partial<IntentView["attemptList"][number]>,
): IntentView["attemptList"][number] => ({
  attemptId: "att-1",
  number: 1,
  status: "succeeded",
  chainIndex: 0,
  pill: { harness: null, model: null, thinking: null },
  definitionId: "worker",
  harnessSessionId: "ses_1",
  startedAt: NOW - 6 * MIN,
  endedAt: NOW,
  result: "inconclusive",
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
const done = (intentId: string, ago: number, over: Partial<IntentView> = {}) =>
  intentView({
    intentId,
    status: "completed_negative",
    question: `Was ${intentId} tested?`,
    completedAt: NOW - ago * MIN,
    statusChangedAt: NOW - ago * MIN,
    ...over,
  });

describe("the four groups", () => {
  test("Needs you, Running, Up next, Finished in this order, each in its own order; an empty one is left out", async () => {
    const { app, reread } = await openIntents([
      done("d-old", 90),
      intentView({ intentId: "o-2", status: "open", runsNext: 2 }),
      intentView({ intentId: "o-1", status: "open", runsNext: 1 }),
      intentView({
        intentId: "c",
        status: "claimed",
        claimedByAttemptId: "att-1",
        attemptList: [attempt({ status: "running", endedAt: null })],
      }),
      proposal("p-new", 5),
      triaging,
      done("d-new", 10),
    ]);
    expect(lines()).toEqual([
      "[Needs you 2]",
      "i-triage",
      "p-new",
      "[Running 1]",
      "c",
      "[Up next 2]",
      "o-1",
      "o-2",
      "[Finished 2]",
    ]);
    expect(text(row("c"))).toContain("Worker 1 · running 6 min");
    expect(text(row("i-triage"))).toContain(
      "Triage pending no proxy access · 48 min",
    );
    expect(text(row("p-new"))).toContain(
      "Proposed waiting for approval · 5 min",
    );
    app.intentsFinishedOpen = true;
    await settle();
    expect(lines().slice(-3)).toEqual(["[Finished 2]", "d-new", "d-old"]);

    await reread([intentView({ intentId: "o-1", status: "open" })]);
    expect(lines()).toEqual(["[Up next 1]", "o-1"]);
  });

  test("the order's round and reason stand in Up next, only where its rows have places", async () => {
    const { app, reread } = await openIntents([
      triaging,
      intentView({ intentId: "o-1", status: "open", runsNext: 1 }),
    ]);
    app.intentRunOrder = {
      roundId: "r",
      roundNumber: 4,
      reason: "Reads first.",
    };
    await settle();
    expect(text(document.querySelector('[data-intent-group="up_next"]'))).toBe(
      "Up next 1 Order set in round 4 · Reads first.",
    );
    // Paused, or Plan automatically off: no place, no order, "Open".
    await reread([intentView({ intentId: "o-1", status: "open" })]);
    app.intentRunOrder = {
      roundId: "r",
      roundNumber: 4,
      reason: "Reads first.",
    };
    await settle();
    expect(document.querySelector("[data-run-order]")).toBeNull();
    expect(text(row("o-1").querySelector(".status"))).toBe("Open");
  });

  test("on an ended goal the open ones were not run, and only a decision it still takes is offered", async () => {
    await openIntents(
      [
        intentView({ intentId: "o", status: "open" }),
        {
          ...proposal("sq", 5),
          needsYou: [{ kind: "side_quest", subjectId: "sq", since: NOW }],
        },
        intentView({ intentId: "p", status: "proposed" }),
      ],
      { status: "ended" },
    );
    expect(lines()).toEqual(["[Needs you 1]", "sq", "[Not run 2]", "o", "p"]);
    expect(labels("sq")).toEqual(["Decline…"]);
    expect(labels("p")).toEqual([]);
    expect(await menu("p")).toEqual(["Decline…"]);
    expect(await menu("o")).toEqual([]);
  });

  test("a row shows what is asked, and unfolded the whole question with its steps as a list", async () => {
    await openIntents([
      intentView({
        intentId: "o",
        status: "open",
        question:
          "Does /x?cb=1 answer Bob? Work in this order: 1. Sign in. 2. Read it.",
      }),
    ]);
    const question = () => text(row("o").querySelector(".question"));
    expect(question()).toBe("Does /x?cb=1 answer Bob?");
    expect(row("o").querySelector("[data-question-rest]")).toBeNull();
    click(row("o").querySelector("button.expand") ?? document.body);
    await settle();
    expect(question()).toBe("Does /x?cb=1 answer Bob?");
    const rest = row("o").querySelector("[data-question-rest]");
    expect(text(rest?.querySelector("p") ?? null)).toBe("Work in this order:");
    expect(
      [...(rest?.querySelectorAll("li") ?? [])].map((each) => text(each)),
    ).toEqual(["Sign in.", "Read it."]);
  });
});

describe("the decision buttons", () => {
  test("a proposal has Approve and Decline…, which leave its menu", async () => {
    await openIntents([proposal("p", 5)]);
    expect(labels("p")).toEqual(["Approve", "Decline…"]);
    expect(await menu("p")).toEqual(["Suggest a worker…"]);
  });

  test("a positive that could not be checked has Re-triage; a refusal is said at the row", async () => {
    const { fake, reread } = await openIntents([triaging]);
    expect(labels("i-triage")).toEqual(["Re-triage"]);
    await press("i-triage", "Re-triage");
    expect(fake.calls.find((call) => call.method === "retriage")?.args[2]).toBe(
      "tri_1",
    );
    // Its check runs: the button waits for the page to say so.
    expect(buttons("i-triage")[0]?.disabled).toBe(true);
    await reread([
      {
        ...triaging,
        needsYou: [],
        triagePending: [CHECKED_AGAIN],
      },
    ]);
    expect(lines()).toEqual(["[Running 1]", "i-triage"]);
    expect(focusedRow()).toBe("i-triage");
  });

  test("a check that failed before it had a run ends the wait: Re-triage can be pressed again", async () => {
    const { reread } = await openIntents([triaging]);
    await press("i-triage", "Re-triage");
    // As before the click: the check may still be on its way.
    await reread([triaging]);
    expect(buttons("i-triage")[0]?.disabled).toBe(true);
    await reread([
      {
        ...triaging,
        triagePending: (triaging.triagePending ?? []).map((each) => ({
          ...each,
          updatedAt: each.updatedAt + 1,
        })),
      },
    ]);
    expect(labels("i-triage")).toEqual(["Re-triage"]);
    expect(buttons("i-triage")[0]?.disabled).toBe(false);
  });

  test("a refused Re-triage says why under the row, and can be pressed again", async () => {
    const { fake } = await openIntents([triaging]);
    fake.onRetriage = () =>
      refused({ _tag: "TriageRefused", detail: "It was decided." } as never);
    await press("i-triage", "Re-triage");
    expect(text(document.querySelector('.wide [role="alert"]'))).toBe(
      "It was decided.",
    );
    expect(buttons("i-triage")[0]?.disabled).toBe(false);
  });

  test("a report whose review failed has the stage's Re-run", async () => {
    const report = (stage: "review" | "triage") =>
      intentView({
        intentId: "i",
        status: "claimed",
        reportsWaiting: [
          {
            reportId: "rep_1",
            stage,
            failureKind: "no_verdict",
            failedRuns: [],
          },
        ] as unknown as NonNullable<IntentView["reportsWaiting"]>,
        needsYou: [{ kind: "report_waiting", subjectId: "rep_1", since: NOW }],
      });
    const { fake, reread } = await openIntents([report("triage")]);
    expect(labels("i")).toEqual(["Re-run triage"]);
    expect(text(row("i"))).toContain("Triage failed");
    await reread([report("review")]);
    await press("i", "Re-run review");
    expect(
      fake.calls.find((call) => call.method === "decideReport")?.args.slice(2),
    ).toEqual(["rep_1", { action: "rerun" }]);
  });

  test("paused for you runs, or resumes with the next worker; the menu keeps the rest", async () => {
    const paused = (over: Partial<IntentView>) =>
      intentView({
        intentId: "i",
        status: "open",
        needsYou: [{ kind: "paused_for_you", subjectId: "i", since: NOW }],
        ...over,
      });
    const { app, reread } = await openIntents([paused({})]);
    expect(labels("i")).toEqual(["Run this intent"]);
    expect(await menu("i")).toEqual(["Suggest a worker…", "Reject…"]);
    await reread([
      paused({
        needsYou: [{ kind: "outcome_unknown", subjectId: "i", since: NOW }],
        attemptList: [attempt({ status: "uncertain", result: null })],
      }),
    ]);
    expect(text(row("i"))).toContain("outcome unknown · last attempt");
    expect(labels("i")).toEqual(["Resume with Worker 1…"]);
    await press("i", "Resume with Worker 1…");
    expect(app.intentDialog?.kind).toBe("resume");
  });

  test("of several waits, the first that has a button gives the buttons", async () => {
    await openIntents([
      {
        ...triaging,
        needsYou: [
          { kind: "report_waiting", subjectId: "rep_gone", since: NOW - MIN },
          ...(triaging.needsYou ?? []),
        ],
      },
    ]);
    expect(labels("i-triage")).toEqual(["Re-triage"]);
  });
});

describe("a row that was just decided", () => {
  test("Approve leaves it in place as one quiet line until another row is acted on", async () => {
    const { reread } = await openIntents([
      triaging,
      proposal("p-1", 30),
      proposal("p-2", 20),
    ]);
    // The row as the browser laid it out: what comes after it must not jump.
    Object.defineProperty(row("p-1"), "offsetHeight", { value: 96 });
    await press("p-1", "Approve");
    // Read again as open with a place, as the live feed does at once.
    const after = [
      triaging,
      intentView({ intentId: "p-1", status: "open", runsNext: 1 }),
      proposal("p-2", 20),
    ];
    await reread(after);
    expect(lines()).toEqual(["[Needs you 2]", "i-triage", "p-1", "p-2"]);
    expect(text(row("p-1").querySelector(".status-part"))).toStartWith(
      "Approved by you · ",
    );
    expect(buttons("p-1")).toHaveLength(0);
    expect(row("p-1").style.height).toBe("96px");
    expect(focusedRow()).toBe("p-1");

    // Reading another row is not acting on it.
    click(row("p-2").querySelector("button.expand") ?? document.body);
    await settle();
    expect(lines()).toContain("[Needs you 2]");
    await press("p-2", "Approve");
    expect(lines()).toEqual([
      "[Needs you 1]",
      "i-triage",
      "p-2",
      "[Up next 1]",
      "p-1",
    ]);
  });

  test("a decision on another row's own card ends it too", async () => {
    const { app, reread } = await openIntents([triaging, proposal("p", 30)]);
    await press("p", "Approve");
    await reread([triaging, intentView({ intentId: "p", status: "open" })]);
    expect(lines()).toEqual(["[Needs you 1]", "i-triage", "p"]);
    void app.triage.markValid("tri_1");
    await settle();
    expect(lines()).toEqual(["[Needs you 1]", "i-triage", "[Up next 1]", "p"]);
  });

  test("read unfolded, it goes to its group folded", async () => {
    const { app, reread } = await openIntents([
      proposal("p-1", 30),
      proposal("p-2", 20),
    ]);
    app.intentExpanded = "p-1";
    await settle();
    await press("p-1", "Approve");
    await reread([
      intentView({ intentId: "p-1", status: "open" }),
      proposal("p-2", 20),
    ]);
    expect(app.intentExpanded).toBe("p-1");
    await press("p-2", "Approve");
    expect(lines()).toEqual(["[Needs you 0]", "p-2", "[Up next 1]", "p-1"]);
    expect(app.intentExpanded).toBe("");
  });

  test("after Cancel it is a row like any other: approved elsewhere, it moves at once", async () => {
    const { app, reread } = await openIntents([proposal("p", 30)]);
    await press("p", "Decline…");
    app.closeIntentDialog();
    await settle();
    await reread([intentView({ intentId: "p", status: "open" })]);
    expect(lines()).toEqual(["[Up next 1]", "p"]);
    expect(text(row("p"))).not.toContain("Approved");
  });

  test("Decline… does the same once its reason is sent; Cancel changes nothing", async () => {
    const { app } = await openIntents([
      proposal("p-1", 30),
      proposal("p-2", 20),
    ]);
    await press("p-1", "Decline…");
    app.closeIntentDialog();
    await settle();
    expect(labels("p-1")).toEqual(["Approve", "Decline…"]);

    await press("p-1", "Decline…");
    app.intentDialogText = "Billing writes are out of scope here.";
    await app.submitIntentDialog();
    await settle();
    await settle();
    expect(lines()).toEqual(["[Needs you 1]", "p-1", "p-2"]);
    expect(text(row("p-1").querySelector(".status-part"))).toStartWith(
      "Declined by you · ",
    );
    expect(focusedRow()).toBe("p-1");
    await pick("p-2", "Suggest a worker…");
    expect(lines()).toEqual(["[Needs you 1]", "p-2", "[Finished 1]"]);
  });

  test("a refused Approve leaves the row waiting", async () => {
    const { fake } = await openIntents([proposal("p", 30)]);
    fake.onApproveIntent = () =>
      refused({ _tag: "IntentRefused", detail: "Not now." } as never);
    await press("p", "Approve");
    expect(labels("p")).toEqual(["Approve", "Decline…"]);
    expect(lines()).toEqual(["[Needs you 1]", "p"]);
    expect(text(document.querySelector('.wide [role="alert"]'))).toBe(
      "Not now.",
    );
  });
});

describe("Finished", () => {
  const many = Array.from({ length: 30 }, (_, index) =>
    done(`d-${String(index)}`, index + 1),
  );

  test("is folded with its results counted; only it has pages, and only while open", async () => {
    await openIntents([proposal("p", 5), ...many]);
    expect(lines()).toEqual(["[Needs you 1]", "p", "[Finished 30]"]);
    expect(
      [...document.querySelectorAll("[data-result]")].map((each) => text(each)),
    ).toEqual(["− Negative 30"]);
    const pages = () =>
      document.querySelector('nav[aria-label="Pages of finished intents"]');
    expect(pages()).toBeNull();
    click(finishedToggle());
    await settle();
    expect(lines()).toHaveLength(3 + 25);
    expect(text(document.querySelector(".range"))).toBe("1–25 of 30");
    click(pages()?.querySelector('[aria-label="Next page"]') ?? document.body);
    await settle();
    expect(lines().slice(0, 4)).toEqual([
      "[Needs you 1]",
      "p",
      "[Finished 30]",
      "d-25",
    ]);
  });

  test("a row says by whom or why, and when it ended", async () => {
    const { app } = await openIntents([
      done("rejected", 1, { status: "rejected" }),
      done("limited", 2, {
        status: "completed_inconclusive",
        inconclusiveReason: "rate_limited",
      }),
      done("negative", 3),
    ]);
    app.intentsFinishedOpen = true;
    await settle();
    const ended = (id: string) =>
      text(row(id).querySelector("[data-ended]")).replace(/ \d\d:\d\d$/, "");
    expect(["rejected", "limited", "negative"].map(ended)).toEqual([
      "by you · today",
      "Rate-limited · today",
      "today",
    ]);
  });

  test("a link to an intent opens it on that intent's page", async () => {
    const { app } = await openIntents(many);
    app.showIntent("d-28");
    await settle();
    await settle();
    expect(app.intentsFinishedOpen).toBe(true);
    expect(app.intentListPage).toBe(1);
    expect(focusedRow()).toBe("d-28");
    // Folding it folds the row too, and it opens as a list again.
    click(finishedToggle());
    await settle();
    expect(lines()).toEqual(["[Finished 30]"]);
    expect(app.intentExpanded).toBe("");
  });

  test("an intent that ends while it is read stays in sight", async () => {
    const { app, reread } = await openIntents([
      intentView({ intentId: "o", status: "claimed" }),
    ]);
    app.intentExpanded = "o";
    await settle();
    row("o").querySelector<HTMLElement>("button.expand")?.focus();
    await reread([done("o", 0)]);
    expect(lines()).toEqual(["[Finished 1]", "o"]);
    expect(document.getElementById("intent-details-o")).not.toBeNull();
    expect(focusedRow()).toBe("o");
  });

  test("a row folded away while it has focus gives it to the heading", async () => {
    const { reread } = await openIntents([
      intentView({ intentId: "o", status: "claimed" }),
    ]);
    row("o").querySelector<HTMLElement>("button.expand")?.focus();
    await reread([done("o", 0)]);
    expect(lines()).toEqual(["[Finished 1]"]);
    expect(focusedRow()).toBe("intents-finished-toggle");
  });
});

describe("search and the status filter", () => {
  test("a match in Finished opens it, clearing folds it again; headings say 1 of 2", async () => {
    await openIntents([
      proposal("p", 5),
      done("invite", 1),
      done("print", 2, { status: "completed_positive" }),
    ]);
    await search("INVITE");
    expect(lines()).toEqual(["[Finished 1 of 2]", "invite"]);
    expect(text(document.querySelector(".matches"))).toBe("1 of 3 intents");
    expect(
      [...document.querySelectorAll("[data-result]")].map((each) => text(each)),
    ).toEqual(["− Negative 1"]);
    expect(text(row("invite").querySelector("mark"))).toBe("invite");
    await search("");
    expect(lines()).toEqual(["[Needs you 1]", "p", "[Finished 2]"]);
    expect(text(document.querySelector(".matches"))).toBe("");
  });

  test("Finished stays open after a search when the operator had opened it", async () => {
    await openIntents([done("invite", 1), done("print", 2)]);
    click(finishedToggle());
    await settle();
    await search("invite");
    expect(lines()).toEqual(["[Finished 1 of 2]", "invite"]);
    await search("");
    expect(lines()).toEqual(["[Finished 2]", "invite", "print"]);
  });

  test("a link followed during a search leaves Finished open after it", async () => {
    const { app } = await openIntents([done("invite", 1), done("print", 2)]);
    await search("invite");
    app.showIntent("invite");
    await settle();
    await settle();
    expect(focusedRow()).toBe("invite");
    await search("");
    expect(lines()).toEqual(["[Finished 2]", "invite", "print"]);
  });

  test("the status filter does the same, and nothing found says so", async () => {
    const { app } = await openIntents([proposal("p", 5), done("d", 1)]);
    app.intentStatusFilter = "completed_negative";
    await settle();
    expect(lines()).toEqual(["[Finished 1 of 1]", "d"]);
    app.intentStatusFilter = "claimed";
    await settle();
    expect(lines()).toEqual([]);
    expect(text()).toContain("No intent matches this filter.");
  });

  test("a row just decided stays under a filter it no longer matches", async () => {
    const { app, held } = await openIntents([
      proposal("p", 5),
      proposal("q", 4),
    ]);
    app.intentStatusFilter = "proposed";
    await settle();
    held.intents = [
      { ...proposal("p", 5), status: "open", needsYou: [] },
      proposal("q", 4),
    ];
    await press("p", "Approve");
    expect(lines()).toEqual(["[Needs you 1 of 1]", "p", "q"]);
  });
});

/**
 * As a browser has it, and happy-dom does not: an element put in another place of the page
 * loses the focus that was in it.
 */
const movesDropFocus = (): (() => void) => {
  const insertBefore = Node.prototype.insertBefore;
  Node.prototype.insertBefore = function <T extends Node>(
    this: Node,
    node: T,
    child: Node | null,
  ): T {
    const had = document.activeElement;
    if (node.isConnected && had instanceof HTMLElement && node.contains(had))
      had.blur();
    return insertBefore.call(this, node, child) as T;
  };
  return () => {
    Node.prototype.insertBefore = insertBefore;
  };
};

describe("a row that moves", () => {
  test("keeps the focus on the very control that had it", async () => {
    const restore = movesDropFocus();
    try {
      const { reread } = await openIntents([
        intentView({ intentId: "a", status: "open", runsNext: 1 }),
        intentView({ intentId: "b", status: "open", runsNext: 2 }),
        intentView({ intentId: "c", status: "open", runsNext: 3 }),
      ]);
      // Whichever of the rows is taken out of its place, the focus stays where it was.
      for (const [intentId, order] of [
        ["c", ["c", "a", "b"]],
        ["a", ["b", "c", "a"]],
      ] as const) {
        row(intentId).querySelector<HTMLElement>("button.expand")?.focus();
        await reread(
          order.map((each, at) =>
            intentView({ intentId: each, status: "open", runsNext: at + 1 }),
          ),
        );
        expect(lines()).toEqual(["[Up next 3]", ...order]);
        expect(focusedRow()).toBe(intentId);
        expect(document.activeElement?.className).toContain("expand");
      }
    } finally {
      restore();
    }
  });

  test("takes the text typed in its card along, and its focus", async () => {
    const other = intentView({ intentId: "o", status: "open" });
    const { app, reread } = await openIntents([other, triaging]);
    app.intentExpanded = "i-triage";
    await settle();
    click(
      [...document.querySelectorAll<HTMLElement>(".triage-card button")].find(
        (each) => text(each) === "Dismiss…",
      ) ?? document.body,
    );
    await settle();
    const reason = document.querySelector<HTMLTextAreaElement>(
      ".triage-card textarea",
    );
    if (reason === null) throw new Error("no reason field");
    reason.value = "It is Bob's own";
    reason.dispatchEvent(new Event("input", { bubbles: true }));
    reason.focus();
    // Asked again in another tab: the triager has it, and the row moves under Running.
    await reread([
      other,
      {
        ...triaging,
        needsYou: [],
        triagePending: [CHECKED_AGAIN],
      },
    ]);
    expect(lines()).toEqual(["[Running 1]", "i-triage", "[Up next 1]", "o"]);
    const now = document.querySelector<HTMLTextAreaElement>(
      ".triage-card textarea",
    );
    expect(now?.value).toBe("It is Bob's own");
    expect(document.activeElement === now).toBe(true);
  });
});

describe("the goal's tabs", () => {
  test("Intents shows its total, then how many of its intents need you; Chat's dot is for what the chat asks", async () => {
    await openIntents([triaging], {
      counts: { intents: 18, attempts: 0, observations: 0 },
      attention: goalNeeds({ triage_pending: 3 }, 2),
    });
    const tab = document.getElementById("goal-tab-intents");
    expect(text(tab)).toBe("Intents 18 2");
    expect(tab?.querySelector(".waiting")?.getAttribute("aria-label")).toBe(
      "2 need you",
    );
    expect(document.querySelector("#goal-tab-chat .dot")).toBeNull();
  });

  test("a critical action is the chat's, and no intent's", async () => {
    await openIntents([triaging], {
      counts: { intents: 18, attempts: 0, observations: 0 },
      attention: goalNeeds({ critical_action: 1 }),
    });
    expect(text(document.getElementById("goal-tab-intents"))).toBe(
      "Intents 18",
    );
    expect(
      document.querySelector("#goal-tab-chat .dot")?.getAttribute("title"),
    ).toBe("Needs you: 1 critical action");
  });
});
