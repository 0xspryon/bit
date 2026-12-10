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
import { attentionLine } from "../../src/lib/goalFormat";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import { FakeServer, goalView, intentView, ok, refused } from "../fakeServer";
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
  failedRuns: [],
  failedAt: AT + 90_000,
  submittedAt: AT + 30_000,
};

const WAITING: IntentView = intentView({
  intentId: "int_1",
  question: "Can one tenant read another's invoice?",
  status: "claimed",
  attempts: 1,
  reportsWaiting: [REPORT],
});

const openGoal = async (
  setup: (fake: FakeServer) => void = () => undefined,
): Promise<{ app: App; fake: FakeServer }> => {
  const fake = new FakeServer();
  const goal = goalView({
    goalId: "goal_1",
    status: "running",
    attention: { needed: true, reasons: ["reports_waiting"] },
    reportsWaiting: 1,
    counts: { ...goalView().counts, intents: 1 },
  });
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onHarnesses = () => ok([]);
  fake.onIntents = () => ok({ intents: [WAITING] });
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
  test("is a card on its intent: the stage that failed, the claim, the failure and three ways forward", async () => {
    await openGoal();
    expect(text(card()?.querySelector(".head") ?? null)).toBe(
      "Report review failed · rpt_7 · its review gave no verdict",
    );
    expect(text(card()?.querySelector(".claim") ?? null)).toBe(
      "Alice reads Bob's invoice by its id.",
    );
    expect(text(card()?.querySelector(".detail") ?? null)).toBe(
      "The reviewer's session ended without a verdict.",
    );
    const buttons = [...(card()?.querySelectorAll(".actions button") ?? [])]
      .map((each) => text(each))
      .join(" | ");
    expect(buttons).toBe("Re-run | Accept | Return…");
  });

  test("its row and the goal's Intents tab say it waits for you; the attention line counts it as a report", async () => {
    await openGoal();
    expect(text(document.querySelector("[data-report-waiting]") ?? null)).toBe(
      "report review failed · waiting for you",
    );
    const tab = document.querySelector(".count.waiting");
    expect(text(tab)).toBe("1");
    expect(tab?.getAttribute("title")).toBe(
      "1 report waiting for you: nothing else moves it",
    );
    expect(
      attentionLine({
        openPlannerQuestions: 0,
        triagePending: 1,
        reportsWaiting: 2,
      }),
    ).toBe(
      "Needs your attention · 1 positive waiting for triage · 2 reports whose review failed",
    );
  });

  test("Re-run sends the decision at once and the intents are read again", async () => {
    const { fake } = await openGoal();
    const before = calls(fake, "intents").length;
    click(cardButton("Re-run"));
    await settle();
    await settle();
    const sent = calls(fake, "decideReport");
    expect(sent.length).toBe(1);
    expect(JSON.stringify(sent[0]?.args.slice(1))).toBe(
      JSON.stringify(["acme-corp", "rpt_7", { action: "rerun" }]),
    );
    expect(calls(fake, "intents").length).toBeGreaterThan(before);
  });

  test("Accept asks once, saying the finding is stored without the reviewer; Cancel sends nothing", async () => {
    const { fake } = await openGoal();
    click(cardButton("Accept"));
    await settle();
    expect(text(card()?.querySelector(".follows") ?? null)).toBe(
      "You are accepting this report without the reviewer: its finding is stored.",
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
    click(cardButton("Re-run"));
    await settle();
    await settle();
    expect(text(card()?.querySelector(".refusal") ?? null)).toBe(
      "Report rpt_7 is no longer waiting for you: it is reviewing.",
    );
  });
});
