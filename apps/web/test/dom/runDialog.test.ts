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
  intent: IntentView,
): Promise<{ app: App; fake: FakeServer }> => {
  const fake = new FakeServer();
  fake.onHarnesses = () => ok([...INSTANCES]);
  const goal = goalView({ goalId: "goal_1", status: "running" });
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onIntents = () => ok({ intents: [intent] });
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
  });
});
