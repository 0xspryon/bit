/**
 * The Intents tab (goal-loop slice 5a, A9 H4–H4g), drawn: the table, the row actions menu
 * built from each intent's status, the details with its chain, attempts, handoff summary,
 * steers and history, and the dialogs the menu and the attempts open.
 */
import { dayText, fullDateText } from "../../src/lib/dates";
import { afterEach, describe, expect, test } from "bun:test";

import {
  RunRefused,
  type HarnessInstanceView,
  type IntentView,
} from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  attemptNarration,
  FakeServer,
  goalSettingsView,
  goalView,
  intentView,
  ok,
  replayItem,
  refused,
  runStarted,
} from "../fakeServer";
import { click, mountInto, press, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const AT = 1_790_000_000_000;

const text = (root: ParentNode | null = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();

/**
 * The instances this server configures in these tests: pills read through them (goal port
 * P5), so a worker on `cc-zai` reads "Claude Code · z.ai › …" and one on an instance missing from
 * here reads "… (not configured)" (D3).
 */
const instance = (
  instanceId: string,
  displayName: string,
  models: readonly { readonly id: string; readonly label?: string }[],
): HarnessInstanceView => ({
  instanceId,
  driver: instanceId,
  displayName,
  version: "1.0.0",
  ready: true,
  auth: "authenticated",
  isDefault: false,
  defaultModel: models[0]?.id ?? "",
  models,
});
const INSTANCES: readonly HarnessInstanceView[] = [
  instance("cc-zai", "Claude Code · z.ai", [
    { id: "gpt-5.6-sol" },
    { id: "claude-opus-5", label: "Claude Opus 5" },
    { id: "glm-5.3-flash-free" },
  ]),
  {
    ...instance("pi-main", "Pi", [
      { id: "openai/gpt-5.6-luna", label: "GPT-5.6 Luna" },
    ]),
    driver: "pi",
  },
];

const openIntents = async (
  intents: readonly IntentView[],
): Promise<{ app: App; fake: FakeServer }> => {
  const fake = new FakeServer();
  fake.onHarnesses = () => ok([...INSTANCES]);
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
  // These tests are about rows; Finished, folded, is `intentGroups.test.ts`'s.
  app.intentsFinishedOpen = true;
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

/**
 * An attempt's ⋯ menu (H4g, bug-forge C1): the entries it offers, and a pick by label. Its
 * Stop worker… and Resume with Worker N… live here, where the card's buttons were.
 */
const attemptMenu = async (attemptId: string): Promise<string[]> => {
  const trigger = document.querySelector<HTMLElement>(
    `li.attempt[data-attempt="${attemptId}"] .attempt-menu`,
  );
  if (trigger === null) return [];
  click(trigger);
  await settle();
  const entries = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"] .label'),
  ].map((each) => (each.textContent ?? "").trim());
  press("Escape");
  await settle();
  return entries;
};
const pickAttemptAction = async (
  attemptId: string,
  label: string,
): Promise<void> => {
  const trigger = document.querySelector<HTMLElement>(
    `li.attempt[data-attempt="${attemptId}"] .attempt-menu`,
  );
  if (trigger === null) throw new Error(`no menu on ${attemptId}`);
  click(trigger);
  await settle();
  const item = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((each) =>
    (each.querySelector(".label")?.textContent ?? "").trim().startsWith(label),
  );
  if (item === undefined) throw new Error(`no ${label} on ${attemptId}`);
  click(item);
  await settle();
};

const worker = (
  from: "default" | "operator",
  model: string,
): IntentView["chain"][number] => ({
  definitionId: "worker",
  pill: { harness: "cc-zai", model, thinking: null },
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
  pill: { harness: "cc-zai", model: "gpt-5.6-sol", thinking: null },
  definitionId: "worker",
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
  startRefusal: null,
  steers: [],
  goalMessages: [],
  criticalRequests: [],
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
    // A proposal is declined, not rejected (findings loop F8b): one closing word.
    expect(await menuEntries("i-prop")).toEqual([
      "Approve",
      "Decline…",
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
              harness: "cc-zai",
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
      "2 Claude Code · z.ai Claude Opus 5 full access suggested by you · running now",
    );
    expect(words).toContain("Attempt 2 Running");
    expect(words).toContain("Attempt 1 ? Inconclusive");
    // The worker as every pill names it, on the attempt's row (bug-forge C1).
    expect(words).toContain(
      "Worker 2 · Claude Code · z.ai › Claude Opus 5 (full access)",
    );
    expect(words).toContain(
      "Handoff summary · written by Worker 1 for the next worker",
    );
    expect(words).toContain("Checked 14 routes; two answered 200.");
    expect(words).toContain("1 steer from the planner");
    expect(words).toContain("Stay on /api/v2.");
    expect(words).toContain(
      "Agent loop Worker 1 ended without a positive result",
    );
    // The running attempt's ⋯ menu offers Stop worker…, which opens its dialog (H4g).
    expect(await attemptMenu("att-2")).toEqual([
      "View transcript",
      "Stop worker…",
    ]);
    await pickAttemptAction("att-2", "Stop worker…");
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

  test("a link to one attempt opens its intent and brings the attempt into view, focused (bug-forge 7)", async () => {
    const { app } = await openIntents([
      intentView({
        intentId: "i-1",
        status: "open",
        attemptList: [
          attempt({}),
          attempt({
            attemptId: "att-2",
            number: 2,
            status: "running",
            endedAt: null,
            result: null,
          }),
        ],
      }),
    ]);
    app.showIntent("i-1", undefined, "att-1");
    await settle();
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.intentExpanded).toBe("i-1");
    const focused = document.activeElement;
    expect(focused?.getAttribute("data-attempt") ?? "").toBe("att-1");
    expect(focused?.getAttribute("aria-label") ?? "").toBe("Attempt 1");
    expect(app.intentShown).toBeNull();
  });

  test("its observations are listed with the assets each tested and used, read from the goal's observations (goal port G1)", async () => {
    const fake = new FakeServer();
    fake.onHarnesses = () => ok([...INSTANCES]);
    const goal = goalView({ goalId: "goal_1", status: "running" });
    fake.onGoals = () => ok({ goals: [goal] });
    fake.onGoal = () => ok(goal);
    fake.onIntents = () =>
      ok({
        intents: [
          intentView({
            intentId: "i-1",
            status: "completed_negative",
            attemptList: [attempt({ result: "negative", observationCount: 2 })],
          }),
        ],
      });
    fake.onGoalObservations = () =>
      ok({
        observations: [
          {
            observationId: "obs_000001_att-1",
            intentId: "i-1",
            testedClaim: "A used coupon is refused at checkout.",
            resultLine: "Checkout answered 409 for the already-used coupon.",
            outcome: "negative",
            untestedDimensions: [],
            attemptId: "att-1",
            assets: [
              {
                assetId: "asset_coupon",
                kind: "endpoint",
                identity: "POST http://shop.test:8080/cart/coupon",
                relation: "tested",
              },
              {
                assetId: "asset_login",
                kind: "endpoint",
                identity: "POST http://shop.test:8080/login",
                relation: "used",
              },
            ],
          },
          {
            observationId: "obs_000002_att-1",
            intentId: "i-1",
            testedClaim: "Recorded without links.",
            resultLine: null,
            outcome: "inconclusive",
            untestedDimensions: [],
            attemptId: "att-1",
            assets: [],
          },
          {
            observationId: "obs_000003_att-9",
            intentId: "i-other",
            testedClaim: "Another intent's.",
            resultLine: null,
            outcome: "positive",
            untestedDimensions: [],
            attemptId: "att-9",
            assets: [],
          },
        ],
      });
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1", "intents");
    app.intentsFinishedOpen = true;
    await settle();
    mounted.push(mountInto(Target, { app }));
    await settle();
    click(row("i-1").querySelector("button.expand") ?? document.body);
    await settle();
    await settle();
    const section = document.getElementById("observation-obs_000001_att-1");
    expect(text(section)).toContain("A used coupon is refused at checkout.");
    expect(text(section)).toContain("attempt 1");
    expect(text(section)).toContain(
      "tested POST http://shop.test:8080/cart/coupon",
    );
    expect(text(section)).toContain("used POST http://shop.test:8080/login");
    // The worker's line under the claim (thin briefing fix 1, L3); none when it has none.
    expect(text(section)).toContain(
      "A used coupon is refused at checkout. Worker's result: Checkout answered 409 for the already-used coupon.",
    );
    expect(
      text(document.getElementById("observation-obs_000002_att-1")),
    ).toContain("No assets linked.");
    expect(
      text(document.getElementById("observation-obs_000002_att-1")),
    ).not.toContain("Worker's result");
    expect(document.getElementById("observation-obs_000003_att-9")).toBeNull();
    // An asset's link to one observation (goal port G2, G1 review N3): it takes focus.
    app.showIntent("i-1", "obs_000002_att-1");
    await settle();
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(document.activeElement?.id ?? "").toBe(
      "observation-obs_000002_att-1",
    );
    expect(app.intentShown).toBeNull();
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
    await pickAttemptAction("att-1", "Resume with Worker 2…");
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

describe("a planner's stop and the loop's own starts (slice 6c, goal port B1)", () => {
  test("Stopped by planner · its two words in the chip and the line, the stop message folded under the attempt; started automatically on the attempt", async () => {
    await openIntents([
      intentView({
        intentId: "i-s",
        status: "claimed",
        chain: [worker("default", "a"), worker("operator", "b")],
        attemptList: [
          attempt({
            status: "interrupted",
            result: null,
            startedAutomatically: true,
            stop: {
              reason: "Out of scope",
              at: AT + 30_000,
              by: "planner",
              message: "You are testing the admin API, which is out of scope.",
              roundId: "rnd_4",
              roundNumber: 4,
            },
          }),
          attempt({
            attemptId: "att-2",
            number: 2,
            status: "running",
            result: null,
            chainIndex: 1,
          }),
        ],
      }),
    ]);
    click(row("i-s").querySelector("button.expand") ?? document.body);
    await settle();
    const details = document.getElementById("intent-details-i-s");
    const words = text(details);
    // H4g: the two words in the chip, who stopped it at the head of the line.
    expect(words).toContain(
      "Attempt 1 Out of scope Stopped by planner · Worker 1",
    );
    expect(words).toContain("round 4");
    expect(words).not.toContain("Stopped by you");
    const fold = details?.querySelector(".stop-message");
    expect(text(fold?.querySelector("summary"))).toStartWith(
      "Stop message to the worker · from the planner · round 4",
    );
    expect(text(fold)).toContain("You are testing the admin API");
    expect(words).toContain("started automatically");
    // The chain's row keeps the reason's own case.
    expect(words).toContain("stopped by planner · Out of scope");
  });

  test("a wind-down on the attempt cards: Winding down while it runs, then the two-word reason or Force-stopped, the request folded in full and a call in flight said as unknown (slice 6d)", async () => {
    const request =
      '<bit_message kind="wind-down-request">\nThe operator paused this goal, so the work in this session is winding down now.\n</bit_message>';
    await openIntents([
      intentView({
        intentId: "i-w",
        status: "open",
        attemptList: [
          attempt({
            status: "interrupted",
            result: null,
            windDown: {
              why: "paused",
              at: AT + 10_000,
              message: request,
              forceStoppedAt: AT + 310_000,
              uncertainCall: "Bash: curl -s http://lab/slow",
            },
          }),
          attempt({
            attemptId: "att-2",
            number: 2,
            status: "interrupted",
            result: null,
            windDown: {
              why: "ended",
              at: AT + 20_000,
              message: request,
              forceStoppedAt: null,
              uncertainCall: null,
            },
          }),
        ],
      }),
      intentView({
        intentId: "i-r",
        status: "claimed",
        attemptList: [
          attempt({
            status: "running",
            result: null,
            endedAt: null,
            windDown: {
              why: "paused",
              at: AT + 10_000,
              message: request,
              forceStoppedAt: null,
              uncertainCall: null,
            },
          }),
        ],
      }),
    ]);
    click(row("i-w").querySelector("button.expand") ?? document.body);
    await settle();
    const details = document.getElementById("intent-details-i-w");
    const words = text(details);
    expect(words).toContain("Force-stopped");
    expect(words).toContain("Goal ended");
    expect(words).toContain("In flight when it was stopped, outcome unknown:");
    expect(text(details?.querySelector(".uncertain-calls li") ?? null)).toBe(
      "Bash: curl -s http://lab/slow",
    );
    // Said once: for the paused attempt, not for the one its goal's end stopped.
    expect(
      words.split("The intent keeps its place for the next attempt."),
    ).toHaveLength(2);
    const fold = details?.querySelector(".stop-message");
    expect(text(fold?.querySelector("summary"))).toStartWith(
      "Wind-down request to the worker · from bit",
    );
    // bit's words, without the tag round them.
    expect(text(fold)).toContain("The operator paused this goal");
    expect(text(fold)).not.toContain("bit_message");
    click(row("i-r").querySelector("button.expand") ?? document.body);
    await settle();
    const running = text(document.getElementById("intent-details-i-r"));
    expect(running).toContain("Winding down");
    expect(running).toContain("It is wrapping up.");
  });

  test("a wind-down cut off by the server's stop, a refused request and several calls in flight, each said as it was (bug-forge B fix 1, M1/L1/L2)", async () => {
    const request =
      '<bit_message kind="wind-down-request">\nThe operator paused this goal.\n</bit_message>';
    await openIntents([
      intentView({
        intentId: "i-cut",
        status: "open",
        attemptList: [
          attempt({
            status: "uncertain",
            result: null,
            windDown: {
              why: "paused",
              at: AT + 10_000,
              message: request,
              forceStoppedAt: null,
              uncertainCall: "Bash: curl /loop\nBash: curl /after",
              end: "server_stopped",
              refused: null,
            },
          }),
          attempt({
            attemptId: "att-2",
            number: 2,
            status: "interrupted",
            result: null,
            windDown: {
              why: "paused",
              at: AT + 20_000,
              message: request,
              forceStoppedAt: AT + 80_000,
              uncertainCall: null,
              end: "force_stopped",
              refused: "the harness would not take it",
            },
          }),
          attempt({
            attemptId: "att-3",
            number: 3,
            status: "interrupted",
            result: null,
            windDown: {
              why: "paused",
              at: AT + 30_000,
              message: request,
              forceStoppedAt: null,
              uncertainCall: null,
              end: "answered",
              refused: null,
            },
          }),
        ],
      }),
    ]);
    click(row("i-cut").querySelector("button.expand") ?? document.body);
    await settle();
    const details = document.getElementById("intent-details-i-cut");
    const words = text(details);
    expect(words).toContain("Outcome unknown");
    expect(words).toContain(
      "The server stopped while it wound down, before it answered.",
    );
    // Only the attempt that answered wrapped up in time.
    expect(words.split("It wrapped up in time.")).toHaveLength(2);
    const calls = [...(details?.querySelectorAll(".uncertain-calls li") ?? [])];
    expect(calls.map((call) => call.textContent?.trim())).toEqual([
      "Bash: curl /loop",
      "Bash: curl /after",
    ]);
    expect(words).toContain(
      "Its harness would not take the request: the harness would not take it",
    );
  });

  test("an intent the loop started says so on its row while it runs", async () => {
    await openIntents([
      intentView({
        intentId: "i-auto",
        status: "claimed",
        attemptList: [
          attempt({
            status: "running",
            result: null,
            startedAutomatically: true,
          }),
        ],
      }),
      intentView({
        intentId: "i-hand",
        status: "claimed",
        attemptList: [attempt({ status: "running", result: null })],
      }),
    ]);
    expect(text(row("i-auto"))).toContain("started automatically");
    expect(text(row("i-hand"))).not.toContain("started automatically");
  });

  test("an Open intent held only by a cap says which one on its row (goal port D1, W1 review N2)", async () => {
    await openIntents([
      intentView({
        intentId: "i-target",
        status: "open",
        waiting: "target_at_capacity",
      }),
      intentView({
        intentId: "i-goal",
        status: "open",
        waiting: "goal_at_capacity",
      }),
      intentView({ intentId: "i-plain", status: "open" }),
    ]);
    expect(text(row("i-target"))).toContain("waiting: target at capacity");
    expect(text(row("i-goal"))).toContain("waiting: goal at capacity");
    expect(text(row("i-plain"))).not.toContain("waiting:");
  });

  test("a waiting intent says its place in line, from the server; the order's round and reason stand once above the table (round intentorder)", async () => {
    const { app } = await openIntents([
      intentView({ intentId: "i-last", status: "open", runsNext: 3 }),
      intentView({ intentId: "i-next", status: "open", runsNext: 1 }),
      intentView({
        intentId: "i-second",
        status: "open",
        runsNext: 2,
        waiting: "target_at_capacity",
      }),
      intentView({ intentId: "i-plain", status: "open" }),
    ]);
    const place = (id: string) =>
      text(row(id)?.querySelector("[data-place]") ?? null);
    expect(["i-next", "i-second", "i-last", "i-plain"].map(place)).toEqual([
      "Next",
      "2nd in line",
      "3rd in line",
      "",
    ]);
    // Beside why it waits, not instead of it.
    expect(text(row("i-second"))).toContain("waiting: target at capacity");
    // No order set: they start oldest first, and nothing is said above.
    expect(document.querySelector("[data-run-order]")).toBeNull();

    app.intentRunOrder = {
      roundId: "rnd_4",
      roundNumber: 4,
      reason: "The export decides the other two.",
    };
    await settle();
    expect(
      [...document.querySelectorAll("[data-run-order]")].map((each) =>
        text(each),
      ),
    ).toEqual(["Order set in round 4 · The export decides the other two."]);
  });

  test("an Open intent Plan automatically leaves to the operator says it is paused and how to start it (goal port G1, D1 review L3)", async () => {
    await openIntents([
      intentView({
        intentId: "i-paused",
        status: "open",
        needsYou: [
          { kind: "paused_for_you", subjectId: "i-paused", since: AT },
        ],
      }),
      intentView({ intentId: "i-plain", status: "open" }),
    ]);
    expect(text(row("i-paused"))).toContain("paused for you · ");
    expect(
      [...(row("i-paused")?.querySelectorAll(".row-buttons button") ?? [])].map(
        (each) => text(each),
      ),
    ).toEqual(["Run this intent"]);
    expect(text(row("i-plain"))).not.toContain("paused");
  });
});

describe("each attempt's own folder (goal port W1)", () => {
  test("an attempt card names the folder its session ran in; one from before W1 names none", async () => {
    await openIntents([
      intentView({
        intentId: "i-f",
        status: "claimed",
        chain: [worker("default", "a"), worker("operator", "b")],
        attemptList: [
          attempt({
            status: "interrupted",
            result: null,
            folder: "/work/acme/attempts/att_1",
          }),
          attempt({
            attemptId: "att-2",
            number: 2,
            status: "running",
            result: null,
            chainIndex: 1,
            folder: null,
          }),
        ],
      }),
    ]);
    click(row("i-f").querySelector("button.expand") ?? document.body);
    await settle();
    const details = document.getElementById("intent-details-i-f");
    const lines = [...(details?.querySelectorAll(".folder-line") ?? [])].map(
      (line) => text(line),
    );
    expect(lines).toEqual(["Folder /work/acme/attempts/att_1"]);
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
    area.value = "Billing writes are out of scope.";
    area.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    (
      document.getElementById("intent-dialog-form") as HTMLFormElement | null
    )?.requestSubmit();
    await settle();
    await settle();
    expect(
      fake.calls.find((call) => call.method === "rejectIntent")?.args[3],
    ).toEqual({ reason: "Billing writes are out of scope." });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(text(row("i-open"))).toContain("Rejected");
  });
});

describe("Reject… asks for a specific reason (thin briefing 4)", () => {
  test("the dialog says what a good reason names; 'Not promising' is refused with the sentence and nothing is sent", async () => {
    const { fake } = await openIntents([
      intentView({ intentId: "i-open", status: "open" }),
    ]);
    click(
      row("i-open").querySelector<HTMLElement>(".row-menu") ?? document.body,
    );
    await settle();
    click(
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (each) => text(each) === "Reject…",
      ) ?? document.body,
    );
    await settle();
    const dialog = document.querySelector('[role="dialog"]');
    expect(text(dialog ?? undefined)).toContain(
      "It closes only this intent; to exclude a whole area, add a scope entry.",
    );
    const area = document.getElementById(
      "intent-dialog-text",
    ) as HTMLTextAreaElement | null;
    expect(area?.getAttribute("placeholder")).toBe(
      "What exactly must not be tested, and why",
    );
    if (area === null) return;
    area.value = "Not promising";
    area.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    (
      document.getElementById("intent-dialog-form") as HTMLFormElement | null
    )?.requestSubmit();
    await settle();
    await settle();
    expect(fake.countOf("rejectIntent")).toBe(0);
    expect(
      text(document.querySelector('[role="dialog"]') ?? undefined),
    ).toContain(
      "Say what exactly must not be tested and why, in at least four words. The planner reads this reason as closing this intent only, so a vague reason can shut off directions you still want.",
    );
  });
});

describe("fix round 1", () => {
  test("L5: after Resume in another worker… focus lands on the new attempt, never the page", async () => {
    const stopped = attempt({
      status: "interrupted",
      stop: { reason: "Strayed.", at: AT + 30_000 },
      result: null,
    });
    const { fake } = await openIntents([
      intentView({
        intentId: "i-1",
        status: "open",
        chain: [worker("default", "a"), worker("operator", "b")],
        attemptList: [stopped],
      }),
    ]);
    click(row("i-1").querySelector("button.expand") ?? document.body);
    await settle();
    await pickAttemptAction("att-1", "Resume with Worker 2…");
    fake.onIntents = () =>
      ok({
        intents: [
          intentView({
            intentId: "i-1",
            status: "claimed",
            claimedByAttemptId: "attempt-resumed",
            chain: [worker("default", "a"), worker("operator", "b")],
            attemptList: [
              stopped,
              attempt({
                attemptId: "attempt-resumed",
                number: 2,
                status: "running",
                chainIndex: 1,
                endedAt: null,
                result: null,
              }),
            ],
          }),
        ],
      });
    (
      document.getElementById("intent-dialog-form") as HTMLFormElement | null
    )?.requestSubmit();
    for (let index = 0; index < 4; index += 1) await settle();
    expect(document.activeElement?.tagName).toBe("LI");
    expect(document.activeElement?.getAttribute("data-attempt")).toBe(
      "attempt-resumed",
    );
  });

  test("L5: after Start run focus lands on the new attempt in its intent's details", async () => {
    const { app, fake } = await openIntents([
      intentView({ intentId: "i-run", status: "open" }),
    ]);
    fake.onStartRun = (_baseUrl, targetId, intentId) =>
      ok(runStarted({ targetId, intentId, attemptId: "att-new" }));
    fake.onIntents = () =>
      ok({
        intents: [
          intentView({
            intentId: "i-run",
            status: "claimed",
            claimedByAttemptId: "att-new",
            attemptList: [
              attempt({
                attemptId: "att-new",
                status: "running",
                endedAt: null,
                result: null,
              }),
            ],
          }),
        ],
      });
    app.chooseRun("i-run");
    await settle();
    // Run this intent is a dialog now (bug-forge C2); its Run sends the run.
    const form = document.querySelector<HTMLFormElement>("#run-dialog-form");
    expect(form).not.toBeNull();
    form?.requestSubmit();
    for (let index = 0; index < 4; index += 1) await settle();
    // Accepted: the dialog is gone and the new attempt has focus.
    expect(document.querySelector("#run-dialog-form")).toBeNull();
    expect(document.activeElement?.getAttribute("data-attempt")).toBe(
      "att-new",
    );
    expect(document.activeElement).not.toBe(document.body);
  });

  test("while another run of the target goes, an aimed intent still gets the run form; the server's cap answers by name (goal port W1)", async () => {
    const { app, fake } = await openIntents([
      intentView({ intentId: "i-run", status: "open" }),
    ]);
    // Another goal's attempt is running on this target: only the server knows, and its
    // cap says so by name.
    const detail =
      "target 'acme-corp' runs at most 1 attempt at once across its goals, and 1 is running: attempt att-other (intent i-other, goal goal_2). Wait for one to end or stop it, or raise \"Run at most (whole target)\" in Target settings; nothing was started.";
    fake.onStartRun = () =>
      refused(new RunRefused({ reason: "target_at_capacity", detail }));
    app.chooseRun("i-run");
    await settle();
    // The dialog, whatever else runs on the target.
    const dialog = (): Element | null =>
      document.querySelector('[role="dialog"][aria-label="Run this intent"]');
    expect(text(dialog() ?? undefined)).toContain("Run this intent");
    document
      .querySelector<HTMLFormElement>("#run-dialog-form")
      ?.requestSubmit();
    for (let index = 0; index < 3; index += 1) await settle();
    expect(fake.calls.some((call) => call.method === "startRun")).toBe(true);
    expect(app.runDetail).toBe(detail);
    // The refusal stays in the dialog, in the server's words.
    expect(text(dialog() ?? undefined)).toContain(
      "att-other (intent i-other, goal goal_2)",
    );
  });

  test("a refused Resume or Reject is said beside the buttons, not in what scrolls; only the target's limit leads to its setting (round runlimit)", async () => {
    const { app, fake } = await openIntents([
      intentView({
        intentId: "i-1",
        status: "open",
        chain: [worker("default", "a")],
        attemptList: [attempt({ chainIndex: 0 })],
      }),
    ]);
    fake.onResumeIntent = () =>
      refused(
        new RunRefused({ reason: "target_at_capacity", detail: "Full." }),
      );
    const alert = (): Element | null =>
      document.querySelector('[role="dialog"] [role="alert"]');
    const submit = async (): Promise<void> => {
      document
        .querySelector<HTMLFormElement>("#intent-dialog-form")
        ?.requestSubmit();
      for (let index = 0; index < 4; index += 1) await settle();
    };
    const from = app.intents[0]?.attemptList[0]?.attemptId ?? "";
    app.openIntentDialog({ kind: "resume", intentId: "i-1", attemptId: from });
    await settle();
    await submit();
    expect(text(alert() ?? undefined)).toBe(
      "Full. Raise it in Target settings › Goal defaults",
    );
    expect(alert()?.closest(".body") ?? null).toBeNull();
    app.closeIntentDialog();
    // The browser's own refusal, with nothing sent.
    app.openIntentDialog({ kind: "reject", intentId: "i-1" });
    await settle();
    app.intentDialogText = "no";
    await settle();
    await submit();
    expect(text(alert() ?? undefined)).toContain("Say what exactly");
    expect(alert()?.querySelector("a") ?? null).toBeNull();
    expect(alert()?.closest(".body") ?? null).toBeNull();
  });

  test("the Resume dialog marks the stopped worker 'again' when it was the last, and defaults to it", async () => {
    const { app } = await openIntents([
      intentView({
        intentId: "i-1",
        status: "open",
        chain: [worker("default", "a"), worker("operator", "b")],
        attemptList: [
          attempt({
            chainIndex: 1,
            pill: { harness: "cc-zai", model: "b", thinking: null },
            status: "interrupted",
            stop: { reason: null, at: AT + 30_000 },
            result: null,
          }),
        ],
      }),
    ]);
    click(row("i-1").querySelector("button.expand") ?? document.body);
    await settle();
    await pickAttemptAction("att-1", "Resume with Worker 2…");
    expect(app.intentDialogWorker).toBe(1);
    const choices = [
      ...document.querySelectorAll<HTMLElement>('[role="dialog"] .choice'),
    ].map((each) => text(each));
    expect(choices[0]).not.toContain("again");
    expect(choices[1]).toContain("again");
  });

  test("a chain row shows the pill that ran, with the planned one when the Run override changed it", async () => {
    await openIntents([
      intentView({
        intentId: "i-1",
        status: "completed_inconclusive",
        chain: [worker("default", "planned-model")],
        attemptList: [
          attempt({
            pill: { harness: "claude-code", model: "haiku", thinking: null },
            conditions: "notes.txt.",
          }),
        ],
      }),
    ]);
    click(row("i-1").querySelector("button.expand") ?? document.body);
    await settle();
    const words = text(document.getElementById("intent-details-i-1"));
    expect(words).toContain(
      "claude-code (not configured) haiku planned: Claude Code · z.ai › planned-model",
    );
    // The status box's sentence ends once: no "notes.txt..".
    expect(words).toContain("conditions tested: notes.txt.");
    expect(words).not.toContain("..");
  });

  test("Open worker on a claimed intent opens its running attempt's transcript page (bug-forge C1)", async () => {
    const { app, fake } = await openIntents([
      intentView({
        intentId: "i-run",
        status: "claimed",
        claimedByAttemptId: "att-1",
        attemptList: [attempt({ status: "running", endedAt: null })],
      }),
    ]);
    fake.onAttemptNarration = (_baseUrl, targetId, attemptId) =>
      ok(
        attemptNarration({
          targetId,
          attemptId,
          goalId: "goal_1",
          intentId: "i-run",
          source: "harness",
          ephemeral: true,
          note: "From Claude Code · z.ai.",
          items: [replayItem(0, "turn.reply", "On it.", { attemptId })],
        }),
      );
    const trigger = row("i-run").querySelector<HTMLElement>(".row-menu");
    click(trigger ?? document.body);
    await settle();
    click(
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (each) => text(each) === "Open worker",
      ) ?? document.body,
    );
    for (let index = 0; index < 3; index += 1) await settle();
    // The worker transcript under its goal (bug-forge C3, A12): on the Intents tab.
    expect(app.navItem).toBe("goals");
    expect(app.attemptPageOpen).toBe(true);
    expect(app.transcriptAttemptId).toBe("att-1");
    const page = document.querySelector(".attempt-page");
    expect(text(page?.querySelector("ol.groups") ?? null)).toContain("On it.");
    // Nothing of it is drawn inline on the Intents tab any more.
    expect(document.querySelector(".entry-type")).toBeNull();
  });

  test("the Run dialog's pill shows worker 1's pill while nothing is picked", async () => {
    const { app } = await openIntents([
      intentView({
        intentId: "i-run",
        status: "open",
        chain: [
          {
            definitionId: "worker",
            pill: {
              harness: "cc-zai",
              model: "glm-5.3-flash",
              thinking: "high",
            },
            from: "default",
            stage: null,
          },
        ],
      }),
    ]);
    app.chooseRun("i-run");
    await settle();
    // The Run dialog's pill (bug-forge C2), the run strip's picker gone with the strip.
    const trigger = document.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Run this intent"] button[aria-haspopup="dialog"]',
    );
    expect(text(trigger)).toContain("glm-5.3-flash");
    expect(text(trigger)).toContain("high");
  });
});

describe("fix round 2", () => {
  const stoppedList = (): IntentView[] => [
    intentView({
      intentId: "i-1",
      status: "open",
      chain: [worker("default", "a"), worker("operator", "b")],
      attemptList: [
        attempt({
          status: "interrupted",
          stop: { reason: null, at: AT + 30_000 },
          result: null,
        }),
      ],
    }),
  ];
  const claimed = (): IntentView =>
    intentView({
      intentId: "i-1",
      status: "claimed",
      claimedByAttemptId: "att-1",
      chain: [worker("default", "a"), worker("operator", "b")],
      attemptList: [
        attempt({ status: "running", endedAt: null, result: null }),
      ],
    });

  const stopFrom = async (open: () => Promise<void>) => {
    const { fake } = await openIntents([claimed()]);
    await open();
    fake.onIntents = () => ok({ intents: stoppedList() });
    const area = document.getElementById("intent-dialog-text");
    expect(area).not.toBeNull();
    (
      document.getElementById("intent-dialog-form") as HTMLFormElement | null
    )?.requestSubmit();
    for (let index = 0; index < 5; index += 1) await settle();
  };

  test("L-1: Stop worker… from the row menu leaves focus on the row's menu, never the page", async () => {
    await stopFrom(async () => {
      const trigger = row("i-1").querySelector<HTMLElement>(".row-menu");
      trigger?.focus();
      click(trigger ?? document.body);
      await settle();
      click(
        [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
          (each) => text(each) === "Stop worker…",
        ) ?? document.body,
      );
      await settle();
    });
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.classList.contains("row-menu")).toBe(true);
  });

  test("L-1: Stop worker… in the open details moves focus to the stopped attempt's menu, which offers Resume", async () => {
    await stopFrom(async () => {
      click(row("i-1").querySelector("button.expand") ?? document.body);
      await settle();
      await pickAttemptAction("att-1", "Stop worker…");
    });
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "More actions for attempt 1",
    );
    expect(await attemptMenu("att-1")).toEqual([
      "View transcript",
      "Resume with Worker 2…",
    ]);
  });

  test("a start that never ran reads 'Could not start', and Resume continues from the attempt before it", async () => {
    await openIntents([
      intentView({
        intentId: "i-1",
        status: "open",
        chain: [worker("default", "a"), worker("operator", "b")],
        attemptList: [
          attempt({
            handoff: { state: "stored", summary: "Tried /a.", reason: null },
          }),
          attempt({
            attemptId: "att-2",
            number: 2,
            status: "failed",
            chainIndex: 1,
            result: null,
            observationCount: 0,
            conditions: "",
            failure: "could not start: connection refused",
            startRefusal: "connection refused",
          }),
        ],
      }),
    ]);
    click(row("i-1").querySelector("button.expand") ?? document.body);
    await settle();
    const words = text(document.getElementById("intent-details-i-1"));
    expect(words).toContain("Attempt 2 Could not start");
    expect(words).toContain("Could not start: connection refused");
    expect(words).not.toContain("Failed: could not start");
    expect(await attemptMenu("att-1")).toContain("Resume with Worker 2…");
    // The start that never ran has no transcript and nothing to resume from.
    expect(await attemptMenu("att-2")).toEqual([]);
    expect(
      document.querySelector(
        'li.attempt[data-attempt="att-2"] .transcript-link',
      ),
    ).toBeNull();
  });

  test("'planned: …' is not shown for the same model with and without its provider prefix", async () => {
    await openIntents([
      intentView({
        intentId: "i-1",
        status: "completed_negative",
        chain: [
          {
            definitionId: "worker",
            pill: {
              harness: "cc-zai",
              model: "zai/glm-5.3-flash-free",
              thinking: null,
            },
            from: "operator",
            stage: null,
          },
        ],
        attemptList: [
          attempt({
            pill: {
              harness: "cc-zai",
              model: "glm-5.3-flash-free",
              thinking: null,
            },
            result: "negative",
          }),
        ],
      }),
    ]);
    click(row("i-1").querySelector("button.expand") ?? document.body);
    await settle();
    const words = text(document.getElementById("intent-details-i-1"));
    expect(words).toContain("Claude Code · z.ai › glm-5.3-flash-free");
    expect(words).not.toContain("planned:");
  });

  test("'again' marks the stopped worker only when the pill that ran is the chain's", async () => {
    await openIntents([
      intentView({
        intentId: "i-1",
        status: "open",
        chain: [worker("default", "a"), worker("operator", "b")],
        attemptList: [
          attempt({
            chainIndex: 1,
            pill: { harness: "claude-code", model: "haiku", thinking: null },
            status: "interrupted",
            stop: { reason: null, at: AT + 30_000 },
            result: null,
          }),
        ],
      }),
    ]);
    click(row("i-1").querySelector("button.expand") ?? document.body);
    await settle();
    click(
      document.querySelector<HTMLElement>(
        '[aria-label="Resume in another worker: attempt 1"]',
      ) ?? document.body,
    );
    await settle();
    const choices = [
      ...document.querySelectorAll<HTMLElement>('[role="dialog"] .choice'),
    ].map((each) => text(each));
    expect(choices.some((choice) => choice.includes("again"))).toBe(false);
  });
});

describe("fix round 3", () => {
  test("a reopened intent whose last attempt stored a summary offers Resume with the next worker, not Run", async () => {
    await openIntents([
      intentView({
        intentId: "i-1",
        status: "open",
        chain: [worker("default", "a"), worker("operator", "b")],
        attemptList: [
          attempt({
            handoff: { state: "stored", summary: "Tried /a.", reason: null },
          }),
        ],
      }),
    ]);
    const entries = await menuEntries("i-1");
    expect(entries).toContain("Resume with Worker 2…");
    expect(entries).not.toContain("Run this intent");
    click(row("i-1").querySelector("button.expand") ?? document.body);
    await settle();
    expect(await attemptMenu("att-1")).toContain("Resume with Worker 2…");
  });

  test("an open intent with nothing to resume still offers Run this intent", async () => {
    await openIntents([intentView({ intentId: "i-open", status: "open" })]);
    expect(await menuEntries("i-open")).toContain("Run this intent");
  });

  test("a start that never ran offers no Transcript", async () => {
    await openIntents([
      intentView({
        intentId: "i-1",
        status: "open",
        chain: [worker("default", "a"), worker("operator", "b")],
        attemptList: [
          attempt({}),
          attempt({
            attemptId: "att-2",
            number: 2,
            status: "interrupted",
            chainIndex: 1,
            result: null,
            observationCount: 0,
            conditions: "",
            startRefusal: "stopped by the operator while it started",
          }),
        ],
      }),
    ]);
    click(row("i-1").querySelector("button.expand") ?? document.body);
    await settle();
    /** Transcript ↗ on its row (H4b), or View transcript in its ⋯ menu (H4g). */
    const offersTranscript = async (attemptId: string) =>
      document.querySelector(
        `li.attempt[data-attempt="${attemptId}"] .transcript-link`,
      ) !== null || (await attemptMenu(attemptId)).includes("View transcript");
    expect(await offersTranscript("att-2")).toBe(false);
    expect(await offersTranscript("att-1")).toBe(true);
  });
});

describe("custom worker definitions in the dialogs (slice 5b)", () => {
  const definitions = [
    {
      id: "worker",
      role: "worker" as const,
      description: "Runs one intent.",
    },
    {
      id: "worker-race",
      role: "worker" as const,
      description: "Sends each request twice at once.",
    },
  ];
  const withDefinitions = (fake: FakeServer) => {
    fake.onGoalSettings = (_base, _target, goalId) =>
      ok(goalSettingsView({ goalId, definitions }));
  };
  const pickerEntries = async (dialog: Element | null): Promise<string[]> => {
    click(
      dialog?.querySelector<HTMLElement>("button.worker-definition") ??
        document.body,
    );
    await settle();
    return [
      ...document.querySelectorAll<HTMLElement>('[role^="menuitem"]'),
    ].map((each) => text(each));
  };

  test("Suggest a worker… lists the target's loaded workers with their descriptions, and sends the one picked", async () => {
    const { app, fake } = await openIntents([
      intentView({
        intentId: "i-1",
        status: "open",
        chain: [worker("default", "a")],
      }),
    ]);
    withDefinitions(fake);
    app.openIntentDialog({ kind: "suggest", intentId: "i-1" });
    await settle();
    await settle();
    const dialog = document.querySelector('[role="dialog"]');
    const entries = await pickerEntries(dialog);
    expect(entries.join(" | ")).toContain("worker-race");
    expect(entries.join(" | ")).toContain("Sends each request twice at once.");
    // The loaded workers, and the way to their folder (goal port slice F).
    expect(entries.join(" | ")).not.toContain("Edit definition");
    // Placed against the viewport, so a dialog's scrolling body never clips it.
    expect(
      document.querySelector('[role="menu"]')?.classList.contains("fixed"),
    ).toBe(true);
    // No header row (bug-forge C3, A9 H4): the menu opens on its Search agents field.
    const menu = document.querySelector('[role="menu"]');
    expect(menu?.querySelector(".heading")).toBeNull();
    const search = menu?.querySelector<HTMLInputElement>("input[type=search]");
    expect(search?.getAttribute("placeholder")).toBe("Search agents");
    expect(document.activeElement === search).toBe(true);
    click(
      [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find(
        (each) => text(each).startsWith("worker-race"),
      ) ?? document.body,
    );
    await settle();
    click(
      [...(dialog?.querySelectorAll<HTMLElement>("button") ?? [])].find(
        (each) => text(each) === "Suggest worker",
      ) ?? document.body,
    );
    await settle();
    const sent = fake.calls.find((call) => call.method === "suggestWorker")
      ?.args[3] as { definitionId: string } | undefined;
    expect(sent?.definitionId).toBe("worker-race");
  });

  test("Resume names a chain worker no longer loaded, lists only the loaded workers, and sends another one only when picked (goal port slice F)", async () => {
    const { app, fake } = await openIntents([
      intentView({
        intentId: "i-1",
        status: "open",
        chain: [{ ...worker("default", "a"), definitionId: "worker-old" }],
        attemptList: [
          attempt({
            status: "interrupted",
            stop: { reason: null, at: AT + 30_000 },
            result: null,
          }),
        ],
      }),
    ]);
    withDefinitions(fake);
    app.openIntentDialog({
      kind: "resume",
      intentId: "i-1",
      attemptId: "att-1",
    });
    await settle();
    await settle();
    const dialog = document.querySelector('[role="dialog"]');
    // The chain worker is named by its definition.
    expect(text(dialog)).toContain("worker-old");
    const entries = await pickerEntries(dialog);
    // Only the loaded workers are offered; the one no longer loaded is the trigger's,
    // flagged, never offered (goal port slice F).
    // …then Open Agents settings…, pinned under the list (bug-forge C3).
    expect(entries.map((entry) => entry.split(" ")[0])).toEqual([
      "worker",
      "worker-race",
      "Open",
    ]);
    click(
      [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find(
        (each) => text(each).startsWith("worker-race"),
      ) ?? document.body,
    );
    await settle();
    click(
      [...(dialog?.querySelectorAll<HTMLElement>("button") ?? [])].find(
        (each) => text(each) === "Resume",
      ) ?? document.body,
    );
    await settle();
    expect(
      fake.calls.find((call) => call.method === "resumeIntent")?.args[3],
    ).toEqual({
      fromAttemptId: "att-1",
      workerIndex: 0,
      definitionId: "worker-race",
    });
  });
});

describe("the definition an attempt ran as (slice 5b fix 1, M1)", () => {
  test("Resume's Runs as shows on the card, with the chain worker's own as planned", async () => {
    await openIntents([
      intentView({
        intentId: "i-1",
        status: "open",
        chain: [worker("default", "a")],
        attemptList: [
          attempt({
            status: "interrupted",
            stop: { reason: null, at: AT + 30_000 },
            result: null,
          }),
          attempt({
            attemptId: "att-2",
            number: 2,
            definitionId: "worker-idor",
            resumedFrom: "att-1",
          }),
        ],
      }),
    ]);
    click(row("i-1").querySelector("button.expand") ?? document.body);
    await settle();
    const cards = [
      ...document.querySelectorAll("#intent-details-i-1 .attempt"),
    ].map((card) => text(card.querySelector(".line")));
    // Newest first.
    expect(cards[0]).toContain("Worker 1 · worker-idor planned: worker ·");
    expect(cards[0]).toContain("resumed from attempt 1");
    // Ran as its own (bit's): no definition named, no planned.
    expect(cards[1]).not.toContain("planned");
    expect(cards[1]).not.toContain("worker-");
  });
});

describe("an attempt's pill on main's instances (goal port P5)", () => {
  test("a Pi attempt's recorded model is named by its catalogue label, with Pi's full-access mark", async () => {
    await openIntents([
      intentView({
        intentId: "i-1",
        status: "completed_negative",
        chain: [
          {
            definitionId: "worker",
            pill: { harness: null, model: null, thinking: null },
            from: "default",
            stage: null,
          },
        ],
        attemptList: [
          attempt({
            result: "negative",
            pill: { harness: "pi-main", model: "gpt-5.6-luna", thinking: null },
          }),
        ],
      }),
    ]);
    click(row("i-1").querySelector("button.expand") ?? document.body);
    await settle();
    const words = text(document.getElementById("intent-details-i-1"));
    expect(words).toContain("Pi › GPT-5.6 Luna (full access)");
    expect(words).not.toContain("gpt-5.6-luna");
  });
});

describe("an intent's own suggestion (goal port P6)", () => {
  test("is shown in the instance's and model's words, and its goal-default worker says it runs there", async () => {
    await openIntents([
      intentView({
        intentId: "i-1",
        status: "open",
        suggestion: {
          instanceId: "pi-main",
          model: "openai/gpt-5.6-luna",
          modelOptions: null,
        },
        // As the server derives it: the goal's default worker on the intent's suggestion.
        chain: [
          {
            definitionId: "worker",
            pill: {
              harness: "pi-main",
              model: "openai/gpt-5.6-luna",
              thinking: null,
            },
            from: "default",
            stage: null,
          },
        ],
      }),
    ]);
    click(row("i-1").querySelector("button.expand") ?? document.body);
    await settle();
    const details = document.getElementById("intent-details-i-1");
    expect(text(details?.querySelector(".suggested") ?? null)).toBe(
      "Suggested for this intent: Pi › GPT-5.6 Luna (full access) — the goal's default worker runs there.",
    );
    expect(text(details?.querySelector(".worker .from") ?? null)).toBe(
      "the goal's default worker, on this intent's suggestion",
    );
  });

  test("an intent with no suggestion says nothing of one", async () => {
    await openIntents([
      intentView({
        intentId: "i-1",
        status: "open",
        chain: [worker("default", "a")],
      }),
    ]);
    click(row("i-1").querySelector("button.expand") ?? document.body);
    await settle();
    const details = document.getElementById("intent-details-i-1");
    expect(details?.querySelector(".suggested")).toBeNull();
    expect(text(details?.querySelector(".worker .from") ?? null)).toBe(
      "the goal's default worker",
    );
  });
});

describe("the worker skills chosen for an intent (findings loop F3)", () => {
  test("are one plain line of names, in order, above its workers; an intent with none has no such line", async () => {
    await openIntents([
      intentView({
        intentId: "i-1",
        status: "open",
        workerSkills: ["race-window", "idor-two-accounts"],
        chain: [worker("default", "a")],
      }),
      intentView({
        intentId: "i-2",
        status: "open",
        chain: [worker("default", "a")],
      }),
    ]);
    click(row("i-1").querySelector("button.expand") ?? document.body);
    await settle();
    const details = document.getElementById("intent-details-i-1");
    const line = details?.querySelector("[data-worker-skills]") ?? null;
    expect(text(line)).toBe("Skills: race-window, idor-two-accounts");
    // In the Workers block, before the list of workers.
    expect(
      line?.nextElementSibling?.outerHTML.startsWith('<ol class="workers'),
    ).toBe(true);
    click(row("i-2").querySelector("button.expand") ?? document.body);
    await settle();
    expect(
      document
        .getElementById("intent-details-i-2")
        ?.querySelector("[data-worker-skills]") ?? null,
    ).toBeNull();
  });
});

describe("intent history in the pills' words (goal port P6, Q2)", () => {
  test("a suggested worker's line names its instance and model by their labels, never the raw ids", async () => {
    await openIntents([
      intentView({
        intentId: "i-1",
        status: "open",
        chain: [worker("default", "a")],
        history: [
          {
            at: AT,
            who: "you",
            text: "Suggested {pill} as a worker: A second model.",
            pill: {
              harness: "pi-main",
              model: "openai/gpt-5.6-luna",
              thinking: null,
            },
          },
          { at: AT + 1, who: "loop", text: "Worker 1 started attempt 1." },
        ],
      }),
    ]);
    click(row("i-1").querySelector("button.expand") ?? document.body);
    await settle();
    const lines = [
      ...(document
        .getElementById("intent-details-i-1")
        ?.querySelectorAll(".history li") ?? []),
    ].map((line) => text(line));
    expect(lines[0]).toContain(
      "Suggested Pi › GPT-5.6 Luna (full access) as a worker: A second model.",
    );
    expect(lines[0]).not.toContain("pi-main");
    expect(lines[0]).not.toContain("{pill}");
    expect(lines[1]).toContain("Worker 1 started attempt 1.");
    // Its date in the app's one form, the full date on hover (bug-forge C2 fix 1, build 3).
    const when = document
      .getElementById("intent-details-i-1")
      ?.querySelector(".history li time");
    expect(when?.textContent).toBe(dayText(AT));
    expect(when?.getAttribute("title")).toBe(fullDateText(AT));
  });
});

describe("a withdrawn critical action on the card (goal port P7, live)", () => {
  test('says "withdrawn" once', async () => {
    await openIntents([
      intentView({
        intentId: "i-w",
        status: "open",
        attemptList: [
          attempt({
            criticalRequests: [
              {
                actionId: "cra_w",
                kind: "message",
                goalSessionId: "gas_1",
                sessionTitle: null,
                message: "Change the memo.",
                why: "it writes to another account",
                state: "withdrawn",
                outcome:
                  "withdrawn: the operator ended this goal-agent session before answering; nothing was sent or stopped",
                requestedAt: AT + 10_000,
                settledAt: AT + 20_000,
              },
            ],
          }),
        ],
      }),
    ]);
    click(row("i-w").querySelector("button.expand") ?? document.body);
    await settle();
    const words = text(document.getElementById("intent-details-i-w"));
    expect(words).toContain(
      "withdrawn: the operator ended this goal-agent session before answering",
    );
    expect(words).not.toContain("withdrawn: withdrawn");
  });
});

describe("slice 6a fix 4", () => {
  test("F1 and L5: an uncertain approval on the card and in the history; an agent-requested stop with its reason on its own line", async () => {
    await openIntents([
      intentView({
        intentId: "i-u",
        status: "open",
        attemptList: [
          attempt({
            status: "interrupted",
            stop: {
              reason: null,
              at: AT + 30_000,
              atGoalAgentRequest: true,
              goalAgentReason: "it loops on the same request",
            },
            criticalRequests: [
              {
                actionId: "cra_u",
                kind: "message",
                goalSessionId: "gas_1",
                sessionTitle: null,
                message: "Change the memo on invoice B to paid.",
                why: "it writes to another account",
                state: "approved",
                outcome:
                  "uncertain: the operator approved it, but bit could not confirm delivery — the harness answered with an error; it may have reached the worker",
                requestedAt: AT + 10_000,
                settledAt: AT + 20_000,
              },
            ],
          }),
        ],
        history: [
          {
            at: AT + 20_000,
            who: "you",
            text: "Approved the goal agent's critical message to Worker 1, once — delivery uncertain: bit could not confirm the message reached the worker. It may have; check the worker before approving it again.",
          },
        ],
      }),
    ]);
    click(row("i-u").querySelector("button.expand") ?? document.body);
    await settle();
    const details = document.getElementById("intent-details-i-u");
    const words = text(details);
    // Said once on the request's line (slice 6b, 6a review 5): the heading names the
    // approval, and the outcome after it says the delivery is uncertain.
    const line =
      text(details?.querySelector(".critical-requests li .quiet")) ?? "";
    expect(line).toContain(
      "Critical message from the goal agent, approved by you",
    );
    expect(line).toContain(
      "delivery uncertain: bit could not confirm it reached the worker. It may have; check the worker before approving it again",
    );
    expect(line.split("delivery uncertain").length - 1).toBe(1);
    expect(words).toContain(
      "Approved the goal agent's critical message to Worker 1, once — delivery uncertain",
    );
    // L5: the stop line says whose request it was; the reason stands on its own line, and
    // no action id is shown.
    expect(
      text(details?.querySelector(".stop-line") ?? null).startsWith(
        "Stopped by you at the goal agent's request,",
      ),
    ).toBe(true);
    expect(text(details?.querySelector(".stop-reason") ?? null)).toBe(
      "Its reason: it loops on the same request",
    );
    expect(words).not.toContain("cra_u");
  });
});
