/**
 * The Intents tab (goal-loop slice 5a, A9 H4–H4g), drawn: the table, the row actions menu
 * built from each intent's status, the details with its chain, attempts, handoff summary,
 * steers and history, and the dialogs the menu and the attempts open.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type { IntentView } from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import { FakeServer, goalView, intentView, ok } from "../fakeServer";
import { click, mountInto, press, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const AT = 1_790_000_000_000;

const text = (root: ParentNode | null = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();

const openIntents = async (
  intents: readonly IntentView[],
): Promise<{ app: App; fake: FakeServer }> => {
  const fake = new FakeServer();
  const goal = goalView({ goalId: "goal_1", status: "running" });
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onIntents = () => ok({ intents: [...intents] });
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
  return { app, fake };
};

const row = (intentId: string): HTMLElement => {
  const found = document.querySelector<HTMLElement>(
    `tr[data-intent="${intentId}"]`,
  );
  if (found === null) throw new Error(`no row ${intentId}`);
  return found;
};

const menuEntries = async (intentId: string): Promise<string[]> => {
  const trigger = row(intentId).querySelector<HTMLElement>(".row-menu");
  if (trigger === null) return [];
  click(trigger);
  await settle();
  const entries = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].map((each) => (each.textContent ?? "").trim());
  press("Escape");
  await settle();
  return entries;
};

const worker = (
  from: "default" | "operator",
  model: string,
): IntentView["chain"][number] => ({
  definitionId: "worker",
  pill: { harness: "opencode", model, thinking: null },
  from,
  stage: null,
});

const attempt = (
  over: Partial<IntentView["attemptList"][number]>,
): IntentView["attemptList"][number] => ({
  attemptId: "att-1",
  number: 1,
  status: "succeeded",
  chainIndex: 0,
  pill: { harness: "opencode", model: "gpt-5.6-sol", thinking: null },
  harnessSessionId: "ses_1",
  startedAt: AT,
  endedAt: AT + 60_000,
  result: "inconclusive",
  observationCount: 1,
  conditions: "customer account · lab",
  handoff: null,
  stop: null,
  failure: null,
  resumedFrom: null,
  steers: [],
  ...over,
});

describe("the row actions menu lists only what the status allows (H4e)", () => {
  test("proposed, open, claimed, completed, rejected and planner-closed", async () => {
    await openIntents([
      intentView({ intentId: "i-prop", status: "proposed" }),
      intentView({ intentId: "i-open", status: "open" }),
      intentView({
        intentId: "i-run",
        status: "claimed",
        claimedByAttemptId: "att-9",
      }),
      intentView({ intentId: "i-neg", status: "completed_negative" }),
      intentView({
        intentId: "i-rej",
        status: "rejected",
        rejection: { reason: "Out of scope.", at: AT },
      }),
    ]);
    expect(await menuEntries("i-prop")).toEqual([
      "Approve",
      "Reject…",
      "Suggest a worker…",
    ]);
    expect(await menuEntries("i-open")).toEqual([
      "Run this intent",
      "Suggest a worker…",
      "Reject…",
    ]);
    expect(await menuEntries("i-run")).toEqual(["Open worker", "Stop worker…"]);
    expect(await menuEntries("i-neg")).toEqual(["Reopen"]);
    expect(await menuEntries("i-rej")).toEqual(["Reopen"]);
    // The table shows the outcome with its glyph, and the menu's accessible name.
    expect(text(row("i-neg"))).toContain("− Completed · Negative");
    expect(
      row("i-open").querySelector(".row-menu")?.getAttribute("aria-label"),
    ).toBe("Intent actions");
  });

  test("Esc closes the menu and gives focus back to its button", async () => {
    await openIntents([intentView({ intentId: "i-open", status: "open" })]);
    const trigger = row("i-open").querySelector<HTMLElement>(".row-menu");
    trigger?.focus();
    click(trigger ?? document.body);
    await settle();
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    press("Escape");
    await settle();
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Intent actions",
    );
  });
});

describe("an intent's details (H4b, H4d, H4g)", () => {
  test("the chain, the attempts with their handoff summary and steers, and the history", async () => {
    await openIntents([
      intentView({
        intentId: "i-1",
        status: "claimed",
        claimedByAttemptId: "att-2",
        attempts: 2,
        chainNext: 2,
        chain: [
          worker("default", "gpt-5.6-sol"),
          worker("operator", "claude-opus-5"),
        ],
        attemptList: [
          attempt({
            handoff: {
              state: "stored",
              summary: "Checked 14 routes; two answered 200.",
              reason: null,
            },
          }),
          attempt({
            attemptId: "att-2",
            number: 2,
            status: "running",
            chainIndex: 1,
            endedAt: null,
            result: null,
            observationCount: 0,
            conditions: "",
            pill: {
              harness: "opencode",
              model: "claude-opus-5",
              thinking: null,
            },
            steers: [
              {
                messageId: "m-1",
                roundId: "rnd-1",
                roundNumber: 3,
                message: "Stay on /api/v2.",
                deliveredAt: AT + 120_000,
              },
            ],
          }),
        ],
        history: [
          { at: AT - 1000, who: "you", text: "Added it." },
          {
            at: AT + 61_000,
            who: "loop",
            text: "Worker 1 ended without a positive result and wrote a handoff summary; the next worker continues from it.",
          },
        ],
      }),
    ]);
    click(row("i-1").querySelector("button.expand") ?? document.body);
    await settle();
    const details = document.getElementById("intent-details-i-1");
    const words = text(details);
    expect(words).toContain("Workers · they run one after another");
    expect(words).toContain(
      "opencode › claude-opus-5 suggested by you running now",
    );
    expect(words).toContain("Attempt 2 Running");
    expect(words).toContain("Attempt 1 Inconclusive");
    expect(words).toContain(
      "Handoff summary · written by Worker 1 for the next worker",
    );
    expect(words).toContain("Checked 14 routes; two answered 200.");
    expect(words).toContain("1 steer from the planner");
    expect(words).toContain("Stay on /api/v2.");
    expect(words).toContain(
      "Agent loop Worker 1 ended without a positive result",
    );
    // The running attempt offers Stop worker…, which opens its dialog.
    click(
      details?.querySelector<HTMLElement>(
        '[aria-label="Stop worker: attempt 2"]',
      ) ?? document.body,
    );
    await settle();
    expect(text(document.querySelector('[role="dialog"]'))).toContain(
      "Stop Worker 2?",
    );
  });

  test("a completed intent's status box names the conditions tested, and never 'not vulnerable'", async () => {
    await openIntents([
      intentView({
        intentId: "i-neg",
        status: "completed_negative",
        attemptList: [attempt({ result: "negative" })],
      }),
    ]);
    click(row("i-neg").querySelector("button.expand") ?? document.body);
    await settle();
    const words = text(document.getElementById("intent-details-i-neg"));
    expect(words).toContain(
      "Completed · Negative — the thesis was not supported under the conditions tested: customer account · lab.",
    );
    expect(words.toLowerCase()).not.toContain("not vulnerable");
  });

  test("a stopped attempt of an open intent offers Resume in another worker…, defaulting to the next worker", async () => {
    const { app, fake } = await openIntents([
      intentView({
        intentId: "i-1",
        status: "open",
        chain: [worker("default", "a"), worker("operator", "b")],
        attemptList: [
          attempt({
            status: "interrupted",
            stop: { reason: "Strayed.", at: AT + 30_000 },
            result: null,
          }),
        ],
      }),
    ]);
    click(row("i-1").querySelector("button.expand") ?? document.body);
    await settle();
    const details = document.getElementById("intent-details-i-1");
    expect(text(details)).toContain("Stopped by you — “Strayed.”");
    click(
      details?.querySelector<HTMLElement>(
        '[aria-label="Resume in another worker: attempt 1"]',
      ) ?? document.body,
    );
    await settle();
    expect(app.intentDialogWorker).toBe(1);
    const dialog = document.querySelector('[role="dialog"]');
    expect(text(dialog)).toContain("Resume in another worker");
    click(
      [...(dialog?.querySelectorAll<HTMLElement>("button") ?? [])].find(
        (each) => text(each) === "Resume",
      ) ?? document.body,
    );
    await settle();
    expect(
      fake.calls.find((call) => call.method === "resumeIntent")?.args[3],
    ).toEqual({ fromAttemptId: "att-1", workerIndex: 1 });
  });
});

describe("Reject… from the menu (H4c)", () => {
  test("by keyboard: the menu, the reason, the button", async () => {
    const { fake } = await openIntents([
      intentView({ intentId: "i-open", status: "open" }),
    ]);
    const trigger = row("i-open").querySelector<HTMLElement>(".row-menu");
    trigger?.focus();
    click(trigger ?? document.body);
    await settle();
    const reject = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((each) => text(each) === "Reject…");
    click(reject ?? document.body);
    await settle();
    const area = document.getElementById(
      "intent-dialog-text",
    ) as HTMLTextAreaElement | null;
    expect(area).not.toBeNull();
    if (area === null) return;
    area.value = "Out of scope.";
    area.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    (
      document.getElementById("intent-dialog-form") as HTMLFormElement | null
    )?.requestSubmit();
    await settle();
    await settle();
    expect(
      fake.calls.find((call) => call.method === "rejectIntent")?.args[3],
    ).toEqual({ reason: "Out of scope." });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(text(row("i-open"))).toContain("Rejected");
  });
});
