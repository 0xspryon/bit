/**
 * Run this intent's dialog (bug-forge C2), which replaced the run strip under the goal page:
 * the question, the composer's pill for harness › model › thinking, and Run.
 *
 * What it pins: the pill opens on what would run anyway (the chain's worker 1) and a run
 * with it unchanged picks nothing, so the chain decides as before; a changed pill is the
 * run's pick, sent with the request; an intent that cannot run says why and offers no Run;
 * a refusal stays in the dialog; Cancel and an accepted run close it; no strip is drawn.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  RunRefused,
  type HarnessInstanceView,
  type IntentView,
  type ModelOptionDescriptor,
} from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalView,
  intentView,
  ok,
  refused,
  runStarted,
} from "../fakeServer";
import { click, mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const text = (root: ParentNode | null | undefined = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();

const INSTANCES: readonly HarnessInstanceView[] = [
  {
    instanceId: "cc-zai",
    driver: "claude-code",
    displayName: "Claude Code · z.ai",
    version: "1.0.0",
    ready: true,
    auth: "authenticated",
    isDefault: true,
    defaultModel: "glm-5.3",
    models: [
      { id: "glm-5.3", label: "GLM-5.3" },
      { id: "glm-5.3-flash", label: "GLM-5.3 Flash" },
    ],
  },
  {
    instanceId: "pi-main",
    driver: "pi",
    displayName: "Pi",
    version: "1.0.0",
    ready: true,
    auth: "authenticated",
    isDefault: false,
    defaultModel: "openai/gpt-5.6-luna",
    models: [{ id: "openai/gpt-5.6-luna", label: "GPT-5.6 Luna" }],
  },
];

const CHAIN: IntentView["chain"] = [
  {
    definitionId: "worker",
    pill: { harness: "cc-zai", model: "glm-5.3", thinking: null },
    from: "default",
    stage: null,
  },
  {
    definitionId: "worker",
    pill: { harness: "pi-main", model: "openai/gpt-5.6-luna", thinking: null },
    from: "operator",
    stage: null,
  },
];

const open = async (
  intent: IntentView | readonly IntentView[],
  instances: readonly HarnessInstanceView[] = INSTANCES,
): Promise<{ app: App; fake: FakeServer }> => {
  const fake = new FakeServer();
  fake.onHarnesses = () => ok([...instances]);
  const goal = goalView({ goalId: "goal_1", status: "running" });
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onIntents = () =>
    ok({
      intents: Array.isArray(intent) ? [...intent] : [intent as IntentView],
    });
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

const dialog = (): Element | null =>
  document.querySelector('[role="dialog"][aria-label="Run this intent"]');
const submit = async (): Promise<void> => {
  document.querySelector<HTMLFormElement>("#run-dialog-form")?.requestSubmit();
  for (let index = 0; index < 4; index += 1) await settle();
};
const runArgs = (fake: FakeServer): unknown =>
  fake.calls.find((call) => call.method === "startRun")?.args[3];

describe("Run this intent opens a dialog (bug-forge C2)", () => {
  test("it names the question and opens on the chain's first worker; unchanged, the run picks nothing", async () => {
    const { app, fake } = await open(
      intentView({ intentId: "i-1", status: "open", chain: CHAIN }),
    );
    fake.onStartRun = (_baseUrl, targetId, intentId) =>
      ok(runStarted({ targetId, intentId, attemptId: "att-1" }));
    // The strip is gone: nothing until the operator asks.
    expect(dialog()).toBeNull();
    expect(document.querySelector('[aria-label="Run an intent"]')).toBeNull();
    app.chooseRun("i-1");
    await settle();
    expect(text(dialog())).toContain("Run this intent");
    expect(text(dialog()?.querySelector(".question"))).toBe(
      text(document.querySelector('tr[data-intent="i-1"] .question')),
    );
    // Worker 1's pill, by its names, and that worker 2 follows.
    expect(text(dialog())).toContain("Claude Code · z.ai");
    expect(text(dialog())).toContain("GLM-5.3");
    expect(text(dialog())).toContain("Then 1 more of its workers");
    await submit();
    expect(runArgs(fake)).toEqual({});
    // Accepted: the dialog closes; the attempt card is where the run goes on.
    expect(dialog()).toBeNull();
    expect(app.runIntentId).toBe("");
  });

  test("a pill changed in the picker is the run's pick, sent with it", async () => {
    const { app, fake } = await open(
      intentView({ intentId: "i-1", status: "open", chain: CHAIN }),
    );
    fake.onStartRun = (_baseUrl, targetId, intentId) =>
      ok(runStarted({ targetId, intentId, attemptId: "att-1" }));
    app.chooseRun("i-1");
    await settle();
    const pill = dialog()?.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="dialog"]',
    );
    expect(pill).not.toBeNull();
    click(pill as HTMLButtonElement);
    await settle();
    const picker = [...document.querySelectorAll('[role="dialog"]')].at(-1);
    const flash = [
      ...(picker?.querySelectorAll<HTMLButtonElement>(".model-row") ?? []),
    ].find((row) => text(row).includes("GLM-5.3 Flash"));
    expect(flash).not.toBeUndefined();
    click(flash as HTMLButtonElement);
    await settle();
    expect(text(dialog())).toContain("Instead of worker 1's");
    await submit();
    expect(runArgs(fake)).toEqual({
      instanceId: "cc-zai",
      model: "glm-5.3-flash",
    });
  });

  test("an intent that cannot run says why and offers no Run; Cancel closes it", async () => {
    const { app, fake } = await open(
      intentView({
        intentId: "i-1",
        status: "claimed",
        claimedByAttemptId: "att-0",
        chain: CHAIN,
      }),
    );
    app.chooseRun("i-1");
    await settle();
    const run = [
      ...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? []),
    ].find((each) => text(each) === "Run");
    expect(run?.disabled).toBe(true);
    expect(text(dialog())).toContain("Its workers are running it");
    await submit();
    expect(fake.calls.some((call) => call.method === "startRun")).toBe(false);
    const cancel = [
      ...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? []),
    ].find((each) => text(each) === "Cancel");
    click(cancel as HTMLButtonElement);
    await settle();
    expect(dialog()).toBeNull();
    expect(app.runIntentId).toBe("");
  });

  test("a suggestion that could not be used is said on the Intents tab once the run is going", async () => {
    const { app, fake } = await open(
      intentView({ intentId: "i-1", status: "open", chain: CHAIN }),
    );
    fake.onStartRun = (_baseUrl, targetId, intentId) =>
      ok(
        runStarted({
          targetId,
          intentId,
          attemptId: "att-1",
          instanceId: "cc-zai",
          instanceFallback: { requested: "pi-main", reason: "not ready" },
        }),
      );
    app.chooseRun("i-1");
    await settle();
    await submit();
    expect(dialog()).toBeNull();
    expect(text(document.querySelector(".fallback"))).toBe(
      "The intent suggested pi-main, which could not be used (not ready). The run is on cc-zai instead.",
    );
  });

  test("a refusal stays in the dialog in the server's words", async () => {
    const { app, fake } = await open(
      intentView({ intentId: "i-1", status: "open", chain: CHAIN }),
    );
    fake.onStartRun = () =>
      refused(
        new RunRefused({
          reason: "harness_not_ready",
          detail: "Pi is configured but its binary would not start.",
        }),
      );
    app.chooseRun("i-1");
    await settle();
    await submit();
    expect(text(dialog()?.querySelector('[role="alert"]'))).toBe(
      "Pi is configured but its binary would not start.",
    );
    expect(app.runIntentId).toBe("i-1");
    // Beside the buttons, not in what scrolls: a long question pushed it under the fold and
    // Run looked like it did nothing (round runlimit).
    expect(dialog()?.querySelector('.body [role="alert"]')).toBeNull();
    // Nothing in Target settings lifts this one.
    expect(dialog()?.querySelector('[role="alert"] a')).toBeNull();
  });

  test("refused at the target's limit, it leads to that setting, closing the dialog; the next intent's dialog starts clean", async () => {
    const { app, fake } = await open([
      intentView({ intentId: "i-1", status: "open", chain: CHAIN }),
      intentView({ intentId: "i-2", status: "open", chain: CHAIN }),
    ]);
    fake.onStartRun = () =>
      refused(
        new RunRefused({
          reason: "target_at_capacity",
          detail: "Nothing was started: this target runs at most 1.",
        }),
      );
    const link = (): HTMLAnchorElement | null | undefined =>
      dialog()?.querySelector<HTMLAnchorElement>('[role="alert"] a');
    app.chooseRun("i-1");
    await settle();
    await submit();
    expect(text(link())).toBe("Raise it in Target settings › Goal defaults");
    expect(link()?.getAttribute("href")).toBe(
      "/t/acme-corp/settings/goal-defaults",
    );
    // Another refusal of the same dialog takes the link away again.
    fake.onStartRun = () =>
      refused(
        new RunRefused({ reason: "harness_not_ready", detail: "Pi is down." }),
      );
    await submit();
    expect(text(dialog()?.querySelector('[role="alert"]'))).toBe("Pi is down.");
    app.clearRunChoice();
    app.chooseRun("i-2");
    await settle();
    expect(dialog()?.querySelector('[role="alert"]')).toBeNull();
    fake.onStartRun = () =>
      refused(
        new RunRefused({ reason: "target_at_capacity", detail: "Full." }),
      );
    await submit();
    const follow = link();
    if (follow === null || follow === undefined) throw new Error("no link");
    click(follow);
    await settle();
    expect(dialog()).toBeNull();
    expect(app.runIntentId).toBe("");
    expect(app.navItem).toBe("settings");
    expect(document.getElementById("target-max-concurrent")).not.toBeNull();
  });

  test("its picker says the pick is the run's, not saved with any settings (fix 1, N1)", async () => {
    const { app } = await open(
      intentView({ intentId: "i-1", status: "open", chain: CHAIN }),
    );
    app.chooseRun("i-1");
    await settle();
    click(
      dialog()?.querySelector<HTMLButtonElement>(
        'button[aria-haspopup="dialog"]',
      ) as HTMLButtonElement,
    );
    await settle();
    const all = text();
    expect(all).toContain("This run uses it; nothing is saved.");
    expect(all).not.toContain("Saved with these settings");
  });

  test("while a start is in flight, × is disabled like Cancel, Esc does not close, and the dialog says why (fix 1, N2)", async () => {
    const { app, fake } = await open(
      intentView({ intentId: "i-1", status: "open", chain: CHAIN }),
    );
    fake.onStartRun = (_baseUrl, targetId, intentId) =>
      ok(runStarted({ targetId, intentId, attemptId: "att-1" }));
    const release = fake.hold("startRun");
    app.chooseRun("i-1");
    await settle();
    document
      .querySelector<HTMLFormElement>("#run-dialog-form")
      ?.requestSubmit();
    await settle();
    expect(app.starting).toBe(true);
    const close = dialog()?.querySelector<HTMLButtonElement>(
      'button[aria-label="Close"]',
    );
    expect(close?.disabled).toBe(true);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await settle();
    expect(dialog()).not.toBeNull();
    expect(text(dialog()?.querySelector('[role="status"]'))).toContain(
      "Starting the run.",
    );
    release();
    for (let index = 0; index < 4; index += 1) await settle();
    expect(dialog()).toBeNull();
  });

  test("Esc closes it when nothing is in flight", async () => {
    const { app } = await open(
      intentView({ intentId: "i-1", status: "open", chain: CHAIN }),
    );
    app.chooseRun("i-1");
    await settle();
    expect(
      dialog()?.querySelector<HTMLButtonElement>('button[aria-label="Close"]')
        ?.disabled,
    ).toBe(false);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await settle();
    expect(dialog()).toBeNull();
  });
});

/**
 * The cases a review found the dialog getting wrong (bug-forge C2 fix 1): a level left over
 * from an earlier changed run riding along on an unchanged one (M2), re-picking worker 1's
 * own values counting as a change (N3, mutant R4), and a pick carried to another intent
 * (mutant R5).
 */
describe("what the Run dialog sends (bug-forge C2 fix 1)", () => {
  const EFFORT: ModelOptionDescriptor = {
    id: "effort",
    label: "Thinking",
    type: "select",
    options: [
      { id: "default", label: "Default", isDefault: true },
      { id: "low", label: "Low" },
      { id: "high", label: "High" },
    ],
  };
  /** Claude Code's default model offers thinking: the case the review's live run lacked. */
  const THINKING: readonly HarnessInstanceView[] = [
    {
      instanceId: "claude-code",
      driver: "claude-code",
      displayName: "Claude Code",
      version: "1",
      ready: true,
      auth: "authenticated",
      isDefault: true,
      defaultModel: "claude-sonnet-5",
      models: [
        {
          id: "claude-sonnet-5",
          label: "Sonnet 5",
          optionDescriptors: [EFFORT],
        },
        { id: "claude-haiku-4-5", label: "Haiku 4.5" },
      ],
    },
    {
      instanceId: "pi-main",
      driver: "pi",
      displayName: "Pi",
      version: "1",
      ready: true,
      auth: "authenticated",
      isDefault: false,
      defaultModel: "openai/gpt-5.6-luna",
      models: [{ id: "openai/gpt-5.6-luna", optionDescriptors: [EFFORT] }],
    },
  ];
  /** Worker 1 on the server's defaults: no harness, no model, no level named. */
  const DEFAULTS: IntentView["chain"] = [
    {
      definitionId: "worker",
      pill: { harness: null, model: null, thinking: null },
      from: "default",
      stage: null,
    },
  ];
  const allStarts = (fake: FakeServer): string[] =>
    fake.calls
      .filter((call) => call.method === "startRun")
      .map((call) => JSON.stringify(call.args[3]));
  const openPicker = async (): Promise<Element | undefined> => {
    click(
      dialog()?.querySelector<HTMLButtonElement>(
        'button[aria-haspopup="dialog"]',
      ) as HTMLButtonElement,
    );
    await settle();
    return [...document.querySelectorAll('[role="dialog"]')].at(-1);
  };
  const pickRow = async (
    picker: Element | undefined,
    selector: string,
    words: string,
  ): Promise<void> => {
    const row = [
      ...(picker?.querySelectorAll<HTMLButtonElement>(selector) ?? []),
    ].find((each) => text(each).startsWith(words));
    expect(row).not.toBeUndefined();
    click(row as HTMLButtonElement);
    await settle();
  };
  const closePicker = async (): Promise<void> => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await settle();
  };

  test("an unchanged pill after a changed run with a thinking level sends nothing (M2)", async () => {
    const { app, fake } = await open(
      [
        intentView({ intentId: "i-1", status: "open", chain: DEFAULTS }),
        intentView({ intentId: "i-2", status: "open", chain: DEFAULTS }),
      ],
      THINKING,
    );
    fake.onStartRun = (_baseUrl, targetId, intentId) =>
      ok(runStarted({ targetId, intentId, attemptId: `att-${intentId}` }));

    // Run 1: the default instance's default model, changed to High.
    app.chooseRun("i-1");
    await settle();
    await pickRow(await openPicker(), ".option-row", "High");
    await closePicker();
    expect(text(dialog())).toContain("Instead of worker 1's");
    await submit();

    // Run 2: the pill left as it opens.
    app.chooseRun("i-2");
    await settle();
    expect(text(dialog())).not.toContain("Instead of worker 1's");
    await submit();

    expect(allStarts(fake)).toEqual([
      JSON.stringify({
        instanceId: "claude-code",
        model: "claude-sonnet-5",
        modelOptions: [{ id: "effort", value: "high" }],
      }),
      "{}",
    ]);
  });

  test("picking worker 1's own defaults again is no change, and sends nothing (N3)", async () => {
    const { app, fake } = await open(
      intentView({ intentId: "i-1", status: "open", chain: DEFAULTS }),
      THINKING,
    );
    fake.onStartRun = (_baseUrl, targetId, intentId) =>
      ok(runStarted({ targetId, intentId, attemptId: "att-1" }));
    app.chooseRun("i-1");
    await settle();
    // The model the default resolves to, named: the pill now carries the harness and model
    // worker 1 leaves unset.
    await pickRow(await openPicker(), ".model-row", "Sonnet 5");
    await closePicker();
    expect(text(dialog())).not.toContain("Instead of worker 1's");
    await submit();
    expect(allStarts(fake)).toEqual(["{}"]);
  });

  test("a pick is not carried to another intent aimed at (R5)", async () => {
    const { app, fake } = await open(
      [
        intentView({ intentId: "i-1", status: "open", chain: DEFAULTS }),
        intentView({ intentId: "i-2", status: "open", chain: DEFAULTS }),
      ],
      THINKING,
    );
    fake.onStartRun = (_baseUrl, targetId, intentId) =>
      ok(runStarted({ targetId, intentId, attemptId: "att-1" }));
    app.chooseRun("i-1");
    await settle();
    await pickRow(await openPicker(), ".option-row", "High");
    await closePicker();
    expect(text(dialog())).toContain("Instead of worker 1's");
    // Aimed elsewhere without running: the dialog starts from that intent's chain.
    app.chooseRun("i-2");
    await settle();
    expect(text(dialog())).not.toContain("Instead of worker 1's");
    await submit();
    expect(allStarts(fake)).toEqual(["{}"]);
  });
});
