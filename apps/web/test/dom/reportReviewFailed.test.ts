/**
 * A report whose review failed, on the goal's page (findings loop F6b-1, A9b).
 *
 * What only a rendered page can show: that the report is a card on its intent with the
 * three ways forward — Re-run, Accept, Return… — that Accept asks once and Return waits for
 * notes; that its row and the goal's Intents tab say it waits for you; that the goal's
 * attention line counts it apart from positives waiting for triage; and that a refusal is
 * the server's own sentence on the card.
 *
 * Every assertion is on strings (`textContent`, an attribute): never on nodes.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type { IntentView, ReportReviewFailedView } from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import { clockLabel } from "../../src/lib/chatShell";
import { needsYouParts } from "../../src/lib/goalFormat";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalNeeds,
  goalView,
  intentView,
  ok,
  refused,
} from "../fakeServer";
import { click, mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const AT = 1_790_000_000_000;

const text = (root: ParentNode | null = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();

const REPORT: ReportReviewFailedView = {
  reportId: "rpt_7",
  goalId: "goal_1",
  intentId: "int_1",
  attemptId: "att_1",
  claim: "Alice reads Bob's invoice by its id.",
  stage: "review",
  failure: "The reviewer's session ended without a verdict.",
  failureKind: "no_verdict",
  failedRuns: [
    { endedAt: AT + 50_000, reason: "no verdict" },
    { endedAt: AT + 70_000, reason: "no verdict" },
    { endedAt: AT + 90_000, reason: "no verdict" },
  ],
  failedAt: AT + 90_000,
  submittedAt: AT + 30_000,
};

type Attempt = IntentView["attemptList"][number];

/** Worker 1's attempt, ended: the report it submitted is the one waiting. */
const ATTEMPT: Attempt = {
  attemptId: "att_1",
  number: 1,
  status: "succeeded",
  chainIndex: 0,
  pill: { harness: null, model: "claude-haiku-4-5", thinking: null },
  definitionId: "worker",
  harnessSessionId: "ses_1",
  startedAt: AT,
  endedAt: AT + 120_000,
  result: "inconclusive",
  observationCount: 1,
  conditions: "",
  handoff: null,
  stop: null,
  failure: null,
  resumedFrom: null,
  startRefusal: null,
  steers: [],
  goalMessages: [],
  criticalRequests: [],
};

const waitingWith = (report: ReportReviewFailedView): IntentView =>
  intentView({
    attemptList: [ATTEMPT],
    intentId: "int_1",
    question: "Can one tenant read another's invoice?",
    status: "claimed",
    attempts: 1,
    reportsWaiting: [report],
    needsYou: [
      { kind: "report_waiting", subjectId: report.reportId, since: AT },
    ],
    reports: [
      {
        reportId: report.reportId,
        attemptId: "att_1",
        state: "review_failed",
        stage: report.stage,
        count: null,
        notes: null,
        decidedBy: null,
        needsOperator: false,
        findingId: null,
        submittedAt: report.submittedAt,
        updatedAt: report.failedAt,
      },
    ],
  });

const WAITING: IntentView = waitingWith(REPORT);
/** The status cell of its row: what failed, how, and since when. */
const waits = (): string =>
  text(document.querySelector("tr[data-intent] .status-part"));

const openGoal = async (
  setup: (fake: FakeServer) => void = () => undefined,
  intent: IntentView = WAITING,
): Promise<{ app: App; fake: FakeServer }> => {
  const fake = new FakeServer();
  const goal = goalView({
    goalId: "goal_1",
    status: "running",
    attention: goalNeeds({ report_waiting: 1 }, 1),
    counts: { ...goalView().counts, intents: 1 },
  });
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onHarnesses = () => ok([]);
  fake.onIntents = () => ok({ intents: [intent] });
  setup(fake);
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
  app.intentExpanded = "int_1";
  await settle();
  await settle();
  return { app, fake };
};

const card = (): Element | null =>
  document.querySelector('[data-report="rpt_7"].report-card');

const cardButton = (name: string): HTMLButtonElement => {
  const found = [...(card()?.querySelectorAll("button") ?? [])].find(
    (each) => text(each) === name,
  );
  if (found === undefined) throw new Error(`no '${name}' on the card`);
  return found;
};

const calls = (fake: FakeServer, method: string) =>
  fake.calls.filter((call) => call.method === method);

describe("a report whose review failed (findings loop F6b-1)", () => {
  test("is a card on its intent (A9b K3c): the stage that failed and how, the claim, its triage, the failure and three ways forward", async () => {
    await openGoal();
    expect(text(card()?.querySelector(".head") ?? null)).toBe(
      "Review failed · the report could not be reviewed · rpt_7 · holds this intent open",
    );
    expect(card()?.getAttribute("data-failure")).toBe("no_verdict");
    expect(text(card()?.querySelector('[data-part="cause"]') ?? null)).toBe(
      "Could not be reviewed: the report reviewer ended without a verdict 3 times. Re-run the review, or decide yourself.",
    );
    expect(text(card()?.querySelector(".claim") ?? null)).toBe(
      "Alice reads Bob's invoice by its id.",
    );
    expect(text(card()?.querySelector('[data-part="triage"]') ?? null)).toBe(
      "Triage was valid: the cited requests show the marker results.",
    );
    expect(text(card()?.querySelector('[data-part="failure"]') ?? null)).toBe(
      "The reviewer's session ended without a verdict.",
    );
    const buttons = [...(card()?.querySelectorAll(".actions button") ?? [])]
      .map((each) => text(each))
      .join(" | ");
    expect(buttons).toBe("Re-run review | Accept | Return…");
    expect(text(card()?.querySelector(".quiet") ?? null)).toBe(
      "bit does not retry on its own.",
    );
    // Its record under the attempt gives the three runs' times in one line.
    expect(
      text(
        document.querySelector(
          '[data-report-records] [data-part="failed-runs"]',
        ) ?? null,
      ),
    ).toBe(
      `The reviewer's session ended without a verdict at ${clockLabel(AT + 50_000)}, ${clockLabel(AT + 70_000)} and ${clockLabel(AT + 90_000)}. The report is as Worker 1 submitted it at ${clockLabel(AT + 30_000)}; no claim was checked.`,
    );
    expect(
      text(document.querySelector("[data-report-records] .verdict") ?? null),
    ).toBe("Review failed");
  });

  test("after a Re-run that failed again the card counts every run that failed, not three (F6b-2 review 1, n11)", async () => {
    const run = (at: number) => ({ endedAt: AT + at, reason: "no verdict" });
    await openGoal(
      undefined,
      waitingWith({
        ...REPORT,
        failedRuns: [
          run(50_000),
          run(70_000),
          run(90_000),
          run(200_000),
          run(220_000),
          run(240_000),
        ],
        failedAt: AT + 240_000,
      }),
    );
    expect(text(card()?.querySelector('[data-part="cause"]') ?? null)).toBe(
      "Could not be reviewed: the report reviewer ended without a verdict 6 times in all, 3 of them since your last Re-run. Re-run the review, or decide yourself.",
    );
    expect(
      text(
        document.querySelector(
          '[data-report-records] [data-part="failed-runs"]',
        ) ?? null,
      ),
    ).toBe(
      `The reviewer's session ended without a verdict 6 times, the last 3 at ${clockLabel(AT + 200_000)}, ${clockLabel(AT + 220_000)} and ${clockLabel(AT + 240_000)}. The report is as Worker 1 submitted it at ${clockLabel(AT + 30_000)}; no claim was checked.`,
    );
    expect(waits()).toStartWith(
      "Review failed reviewer gave no verdict 6 times · ",
    );
  });

  test("says which failure happened (F6b-1 review 1, n2): a reviewer that could not be started, a triager that could not check", async () => {
    await openGoal(
      undefined,
      waitingWith({
        ...REPORT,
        failureKind: "could_not_run",
        failedRuns: [],
        failure:
          "The report reviewer could not be started: its harness instance has no proxy MCP.",
      }),
    );
    expect(card()?.getAttribute("data-failure")).toBe("could_not_run");
    expect(text(card()?.querySelector('[data-part="cause"]') ?? null)).toBe(
      "Could not be reviewed: the reviewer could not be started, so nothing checked it. Fix what the line below names and Re-run the review, or decide yourself.",
    );
    expect(waits()).toStartWith(
      "Review failed reviewer could not be started · ",
    );
    // Its record under the attempt says no run of it ever started.
    expect(
      text(
        document.querySelector(
          '[data-report-records] [data-part="failed-runs"]',
        ) ?? null,
      ),
    ).toContain("The reviewer was never started.");
    for (const each of mounted) each.destroy();
    mounted = [];

    await openGoal(
      undefined,
      waitingWith({
        ...REPORT,
        stage: "triage",
        failureKind: "couldnt_check",
        failedRuns: [],
        failure: "The triager could not reach the proxy.",
      }),
    );
    expect(text(card()?.querySelector(".head strong") ?? null)).toBe(
      "Triage failed",
    );
    expect(text(card()?.querySelector('[data-part="cause"]') ?? null)).toBe(
      "Could not be triaged: the triager could not check the requests the report cites. Re-run the triage, or decide yourself.",
    );
    // A triage that failed has no valid triage to tell of.
    expect(card()?.querySelector('[data-part="triage"]')).toBeNull();
    expect(
      [...(card()?.querySelectorAll(".actions button") ?? [])]
        .map((each) => text(each))
        .join(" | "),
    ).toBe("Re-run triage | Accept | Return…");
    expect(waits()).toStartWith("Triage failed triager could not check · ");
  });

  test("its row and the goal's Intents tab say it waits for you; the attention line counts it as a report", async () => {
    await openGoal();
    expect(waits()).toStartWith(
      "Review failed reviewer gave no verdict 3 times · ",
    );
    const tab = document.querySelector(".count.waiting");
    expect(text(tab)).toBe("1");
    expect(tab?.getAttribute("title")).toBe("1 needs you");
    expect(
      needsYouParts(
        goalView({
          attention: goalNeeds({ triage_pending: 1, report_waiting: 2 }, 2),
        }),
      ),
    ).toBe(
      "1 positive the triager could not check · 2 reports whose review failed",
    );
  });

  test("Re-run sends the decision at once and the intents are read again", async () => {
    const { fake } = await openGoal();
    const before = calls(fake, "intents").length;
    click(cardButton("Re-run review"));
    await settle();
    await settle();
    const sent = calls(fake, "decideReport");
    expect(sent.length).toBe(1);
    expect(JSON.stringify(sent[0]?.args.slice(1))).toBe(
      JSON.stringify(["acme-corp", "rpt_7", { action: "rerun" }]),
    );
    expect(calls(fake, "intents").length).toBeGreaterThan(before);
  });

  test("Accept asks once, saying the finding will say it was accepted by you without review; Cancel sends nothing", async () => {
    const { fake } = await openGoal();
    click(cardButton("Accept"));
    await settle();
    expect(text(card()?.querySelector(".follows") ?? null)).toBe(
      "You are accepting this without the reviewer. The finding is created from the report as Worker 1 wrote it, and says it was accepted by you without review.",
    );
    click(cardButton("Cancel"));
    await settle();
    expect(calls(fake, "decideReport").length).toBe(0);
    click(cardButton("Accept"));
    await settle();
    click(cardButton("Accept"));
    await settle();
    expect(JSON.stringify(calls(fake, "decideReport")[0]?.args.slice(1))).toBe(
      JSON.stringify(["acme-corp", "rpt_7", { action: "accept" }]),
    );
  });

  test("left unchecked on an intent that has ended: Return says to reopen it, Accept that it stays as it ended", async () => {
    await openGoal(undefined, {
      ...waitingWith({ ...REPORT, uncheckedAt: AT + 95_000 }),
      status: "completed_inconclusive",
      needsYou: [],
    });
    click(cardButton("Return…"));
    await settle();
    expect(text(card())).toContain(
      "the next worker is told. This intent has ended: reopen it to start that worker.",
    );
    click(cardButton("Cancel"));
    await settle();
    click(cardButton("Accept"));
    await settle();
    expect(text(card())).toContain(
      "accepted by you without review. The intent itself stays as it ended.",
    );
  });

  test("Return… waits for notes, and sends them trimmed", async () => {
    const { fake } = await openGoal();
    click(cardButton("Return…"));
    await settle();
    expect(cardButton("Return").disabled).toBe(true);
    const box = card()?.querySelector("textarea") as HTMLTextAreaElement;
    // Blank space is not a note.
    box.value = "   ";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(cardButton("Return").disabled).toBe(true);
    box.value = "  Cite the request that shows Bob's invoice.  ";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(cardButton("Return").disabled).toBe(false);
    click(cardButton("Return"));
    await settle();
    expect(JSON.stringify(calls(fake, "decideReport")[0]?.args.slice(1))).toBe(
      JSON.stringify([
        "acme-corp",
        "rpt_7",
        {
          action: "return",
          notes: "Cite the request that shows Bob's invoice.",
        },
      ]),
    );
  });

  test("a refusal is shown on the card in the server's sentence", async () => {
    await openGoal((server) => {
      server.onDecideReport = () =>
        refused({
          _tag: "ReportDecisionRefused",
          reason: "not_waiting",
          detail: "Report rpt_7 is no longer waiting for you: it is reviewing.",
        } as never);
    });
    click(cardButton("Re-run review"));
    await settle();
    await settle();
    expect(text(card()?.querySelector(".refusal") ?? null)).toBe(
      "Report rpt_7 is no longer waiting for you: it is reviewing.",
    );
  });
});
