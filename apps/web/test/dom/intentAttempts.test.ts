/**
 * An intent's Attempts block (A9 H4b/H4g), pinned where review 1 of bug-forge C1 found
 * mutants surviving (fix 1, L4): Resume is offered only while the goal runs, the next worker
 * still to come is drawn as "Next · Queued", and the newest handoff summary is open.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type { GoalStatus, IntentView } from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import { FakeServer, goalView, intentView, ok } from "../fakeServer";
import { mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const AT = 1_790_000_000_000;

const text = (root: ParentNode | null = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();

type Attempt = IntentView["attemptList"][number];

const attempt = (over: Partial<Attempt>): Attempt => ({
  attemptId: "att_1",
  number: 1,
  status: "interrupted",
  chainIndex: 0,
  pill: { harness: null, model: "claude-haiku-4-5", thinking: null },
  definitionId: "worker",
  harnessSessionId: "ses_1",
  startedAt: AT,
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

const worker = (model: string): IntentView["chain"][number] => ({
  definitionId: "worker",
  pill: { harness: null, model, thinking: null },
  from: "stage",
  stage: 1,
});

/** Worker 1 stopped by the operator; Worker 2 still to come. */
const STOPPED = intentView({
  intentId: "int_1",
  question: "Does the cart trust the price field?",
  status: "open",
  attempts: 1,
  chain: [worker("claude-haiku-4-5"), worker("gpt-5.6-luna")],
  attemptList: [
    attempt({
      attemptId: "att_1",
      stop: { reason: "looping", at: AT + 60_000, by: "operator" },
    }),
  ],
});

/** Two workers, each of whom left a handoff summary. */
const HANDED = intentView({
  intentId: "int_2",
  question: "Does the coupon endpoint replay a used code?",
  status: "completed_inconclusive",
  attempts: 2,
  chain: [worker("claude-haiku-4-5"), worker("gpt-5.6-luna")],
  attemptList: [
    attempt({
      attemptId: "att_a",
      number: 1,
      status: "succeeded",
      result: "inconclusive",
      handoff: {
        state: "stored",
        summary: "First worker's notes.",
        reason: null,
      },
    }),
    attempt({
      attemptId: "att_b",
      number: 2,
      chainIndex: 1,
      status: "succeeded",
      result: "inconclusive",
      handoff: {
        state: "stored",
        summary: "Second worker's notes.",
        reason: null,
      },
    }),
  ],
});

const open = async (status: GoalStatus, intentId: string): Promise<App> => {
  const fake = new FakeServer();
  const goal = goalView({ goalId: "goal_1", status });
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onIntents = () => ok({ intents: [STOPPED, HANDED] });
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
  app.intentExpanded = intentId;
  await settle();
  return app;
};

const attemptRow = (attemptId: string): Element | null =>
  document.querySelector(`li[data-attempt="${attemptId}"]`);

describe("an intent's attempts (A9 H4b/H4g)", () => {
  test("a stopped attempt offers Resume while the goal runs", async () => {
    await open("running", "int_1");
    const row = attemptRow("att_1");
    // Its own menu: View transcript and Resume with the next worker.
    expect(row?.querySelector(".attempt-menu")).not.toBeNull();
    expect(row?.querySelector("a.transcript-link")).toBeNull();
  });

  test("a paused goal's stopped attempt offers its transcript only, no Resume", async () => {
    await open("paused", "int_1");
    const row = attemptRow("att_1");
    expect(row?.querySelector(".attempt-menu")).toBeNull();
    expect(text(row?.querySelector("a.transcript-link") ?? null)).toBe(
      "Transcript",
    );
  });

  test("the worker still to come is drawn first, as Next · Queued", async () => {
    await open("running", "int_1");
    const next = document.querySelector(".attempts .next-row");
    expect(text(next)).toBe(
      "Next Queued Worker 2 · Server default › gpt-5.6-luna",
    );
  });

  test("the newest handoff summary is open, older ones folded", async () => {
    await open("running", "int_2");
    const folds = [
      ...document.querySelectorAll<HTMLDetailsElement>("details.handoff"),
    ].map(
      (each) => `${text(each.querySelector(".body"))}:${String(each.open)}`,
    );
    expect(folds).toEqual([
      "Second worker's notes.:true",
      "First worker's notes.:false",
    ]);
  });
});

describe("cut cells are whole on hover (bug-forge C1 fix 1, L6)", () => {
  test("a worker's thinking and an attempt's worker pill carry their full text as a title", async () => {
    await open("running", "int_1");
    const worker = document.querySelector(".workers .worker");
    expect(worker?.querySelector(".thinking")?.getAttribute("title")).toBe(
      text(worker?.querySelector(".thinking") ?? null),
    );
    expect(
      attemptRow("att_1")?.querySelector(".who")?.getAttribute("title"),
    ).toBe("Stopped by you · Worker 1 · Server default › claude-haiku-4-5");
  });
});
