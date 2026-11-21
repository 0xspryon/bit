/**
 * Goal-loop slice 4a in a DOM: the Planner tab's rounds, stage stepper and panels (A9 H3,
 * H3b), the overview's record of a goal the planner finished (H1c2), and Target settings ›
 * Agents' filter, New agent definition and Archive (A10 T2, T8, T9).
 *
 * Every assertion compares strings — text, attributes, call arguments — never a node.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type { GoalView, PlanRoundView, RoundStageView } from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalView,
  intentView,
  ok,
  planRoundView,
  promptsIndexView,
  roundNarration,
  harnessInstance,
} from "../fakeServer";
import { click, mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const text = (root: ParentNode = document.body): string =>
  (root.textContent ?? "").replace(/\s+/g, " ").trim();

const button = (label: string, root: ParentNode = document): HTMLElement => {
  const found = [
    ...root.querySelectorAll<HTMLElement>("button, a, [role='tab']"),
  ].find((each) => text(each).startsWith(label));
  if (found === undefined) throw new Error(`no button "${label}"`);
  return found;
};

const AT = 1_700_000_000_000;
const GOAL = goalView({ goalId: "goal_1", title: "Coupons apply once." });

const stage = (over: Partial<RoundStageView>): RoundStageView => ({
  stage: 1,
  kind: "challenger",
  definitionId: "challenger",
  brief: "Narrow each draft.",
  requested: { harness: "pi", model: "openai/gpt-5.6-luna", thinking: null },
  // Pi records its provenance as provider + model; its catalogue spells `provider/model`.
  ran: {
    instanceId: "pi",
    providerId: "openai",
    modelId: "gpt-5.6-luna",
    thinking: null,
  },
  status: "done",
  failure: null,
  harnessSessionId: "ses_1",
  startedAt: AT,
  endedAt: AT + 1,
  drafts: 1,
  suggestions: 0,
  given: { drafts: 0, suggestions: 0 },
  messageChars: 1_000,
  ...over,
});

const CHAINED: PlanRoundView = planRoundView({
  roundId: "rnd_2",
  number: 2,
  intentsAdded: 1,
  budget: 3,
  closed: 1,
  stages: [
    stage({ stage: 1 }),
    stage({
      stage: 2,
      definitionId: "challenger-boundary",
      status: "skipped",
      failure: "its session would not open: the model refused.",
      ran: null,
      drafts: 0,
      given: { drafts: 1, suggestions: 0 },
    }),
    stage({
      stage: 3,
      kind: "main",
      definitionId: "main-agent",
      brief: "",
      requested: { harness: null, model: "claude-opus-5", thinking: "high" },
      ran: {
        instanceId: "claude-code",
        providerId: "anthropic",
        modelId: "claude-opus-5",
        thinking: "high",
      },
      given: { drafts: 1, suggestions: 0 },
      drafts: 0,
    }),
  ],
});

const QUIET: PlanRoundView = planRoundView({
  roundId: "rnd_1",
  number: 1,
  intentsAdded: 0,
  disposition: "no_useful_next_action",
  nothingNew: true,
  nothingNewStreak: 1,
  notMetAfter: 2,
  stages: [stage({ stage: 1, kind: "main", definitionId: "main-agent" })],
});

const openPlanner = async (
  goals: GoalView[] = [GOAL],
): Promise<{ app: App; fake: FakeServer }> => {
  const fake = new FakeServer();
  // A Claude Code instance (the first configured) and Pi, in their own words (goal port P3).
  fake.onHarnesses = () =>
    ok([
      harnessInstance({
        models: [
          { id: "claude-sonnet-5" },
          {
            id: "claude-opus-5",
            label: "Claude Opus 5",
            optionDescriptors: [
              {
                id: "effort",
                label: "Thinking",
                type: "select" as const,
                options: [
                  { id: "default", label: "Default", isDefault: true },
                  { id: "high", label: "High" },
                ],
              },
            ],
          },
        ],
      }),
      harnessInstance({
        instanceId: "pi",
        driver: "pi",
        displayName: "Pi",
        isDefault: false,
        defaultModel: "openai/gpt-5.6-luna",
        models: [
          {
            id: "openai/gpt-5.6-luna",
            label: "GPT-5.6 Luna",
            optionDescriptors: [
              {
                id: "thinkingLevel",
                label: "Thinking",
                type: "select" as const,
                options: [
                  { id: "default", label: "Pi's default", isDefault: true },
                  { id: "high", label: "High" },
                ],
              },
            ],
          },
        ],
      }),
    ]);
  fake.onGoals = () => ok({ goals });
  fake.onGoal = (_b, _t, goalId) =>
    ok(goals.find((each) => each.goalId === goalId) ?? goalView({ goalId }));
  fake.onGoalRounds = () => ok({ rounds: [CHAINED, QUIET] });
  fake.onRoundDrafts = (_b, _t, _g, roundId) =>
    ok({
      roundId,
      drafts: [
        {
          draftId: "drf_1",
          stage: 1,
          thesis: "Two carts redeem SAVE10 twice.",
          conditions: "buyer-a, lab",
          requests: "POST /redeem in parallel",
          whyNew: "nobody tried two carts",
          createdAt: AT,
          suggestions: [],
          intentId: "int_1",
        },
        {
          draftId: "drf_2",
          stage: 1,
          thesis: "The billing page reads the account from the path.",
          conditions: "lab",
          requests: "GET /billing/acct_2",
          whyNew: "untested",
          createdAt: AT,
          suggestions: [],
          intentId: "int_2",
        },
      ],
      promoted: [
        intentView({
          intentId: "int_1",
          question: "Does a second cart reuse SAVE10?",
          status: "proposed",
          promotion: {
            roundId,
            draftId: "drf_1",
            note: "Kept it, narrowed to checkout.",
            approvalReason: "it changes an order",
            approvalBy: "main_agent",
          },
          workers: [
            {
              definitionId: "worker",
              pill: {
                harness: "pi",
                model: "openai/gpt-5.6-luna",
                thinking: null,
              },
              from: "stage",
              stage: 1,
            },
          ],
        }),
        intentView({
          intentId: "int_2",
          question: "The billing page reads the account from the path.",
          status: "closed_by_planner",
          promotion: {
            roundId,
            draftId: "drf_2",
            note: "attempts 6 and 7 test exactly this",
            approvalReason: null,
            approvalBy: null,
          },
          closure: {
            roundId,
            attemptIds: ["att_6", "att_7"],
            conditions: "customer and partner accounts, lab, read-only",
            reason: "attempts 6 and 7 test exactly this",
            closedAt: AT,
          },
        }),
      ],
    });
  fake.onStageNarration = (_b, _t, _g, roundId) =>
    ok(roundNarration({ roundId }));
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  app.openGoal("goal_1", "planner");
  await settle();
  mounted.push(mountInto(TitleBar, { app }));
  mounted.push(mountInto(Target, { app }));
  await settle();
  await settle();
  return { app, fake };
};

describe("the Planner tab (A9 H3, H3b)", () => {
  test("rounds on the left with a strip per stage and where each stands; Plan next names the chain", async () => {
    await openPlanner();
    const rounds = [...document.querySelectorAll(".rounds .round")].map(
      (each) => text(each),
    );
    expect(rounds[0]).toContain("Round 2");
    expect(rounds[0]).toContain("3 stages · 1 skipped");
    expect(rounds[0]).toContain("1 of 3 promoted · 1 closed");
    expect(rounds[1]).toContain("Nothing new · 1 of 2 toward Not met");
    expect(
      [...document.querySelectorAll(".rounds .round")][0]?.querySelectorAll(
        ".segment",
      ).length,
    ).toBe(3);
    expect(
      [...document.querySelectorAll(".rounds .round .segment")]
        .map((each) => each.className.replace(/svelte-\S+/g, "").trim())
        .slice(0, 3),
    ).toEqual(["segment done", "segment skipped", "segment done"]);
    expect(text()).toContain("Plan next");
    expect(text()).toContain("uses the planner chain in Settings");
    expect(text()).toContain("The planner can't be prompted.");
  });

  test("the stepper shows each stage; a skipped stage says why; a stage's marker says what it was given", async () => {
    await openPlanner();
    const steps = [...document.querySelectorAll(".stepper .step")].map((each) =>
      text(each),
    );
    expect(steps).toEqual([
      // What each ran on (else asked for), in the app's words: instance, model label,
      // level label (goal port P3).
      "Challenger 1 challenger Pi › GPT-5.6 Luna › Pi's default (full access) · done",
      "Challenger 2 challenger-boundary Pi › GPT-5.6 Luna › Pi's default (full access) · skipped after a failure",
      "Main agent main-agent Claude Code › Claude Opus 5 › High (full access) · done",
    ]);
    // The main agent is selected by default (the last stage, none running).
    expect(text(document.querySelector(".marker") ?? document)).toBe(
      "Main agent · fresh session · input: the briefing + Challengers 1–2's drafts (1)",
    );
    click(button("Challenger 2"));
    await settle();
    expect(text()).toContain(
      "Skipped: its session would not open: the model refused. The chain carried on.",
    );
    expect(text()).not.toContain("..");
    expect(text()).toContain("Its brief: “Narrow each draft.”");
  });

  test("a challenger's Drafts, and the main agent's Promoted view with approval, workers and a closed draft", async () => {
    await openPlanner();
    click(button("Challenger 1"));
    await settle();
    click(button("Drafts"));
    await settle();
    await settle();
    const drafts = text(document.querySelector("#stage-panel") ?? document);
    expect(drafts).toContain("Two carts redeem SAVE10 twice.");
    expect(drafts).toContain("Promoted · needs your approval");
    expect(drafts).toContain("Closed by planner · cites attempts att_6, att_7");

    click(button("Main agent"));
    await settle();
    click(button("Promoted"));
    await settle();
    const promoted = text(document.querySelector("#stage-panel") ?? document);
    expect(promoted).toContain("Does a second cart reuse SAVE10?");
    expect(promoted).toContain("Promoted · needs your approval");
    expect(promoted).toContain("Kept it, narrowed to checkout.");
    expect(promoted).toContain("Needs your approval: it changes an order.");
    expect(promoted).toContain(
      "Worker: Pi › GPT-5.6 Luna › Pi's default (full access) (as stage 1 ran).",
    );
    expect(promoted).toContain(
      "Attempt att_6, Attempt att_7 · under: customer and partner accounts, lab, read-only",
    );
  });

  test("Briefing shows the stage's stored message read-only, with its size", async () => {
    const { fake } = await openPlanner();
    click(
      button("Briefing", document.querySelector(".stage-tabs") ?? document),
    );
    await settle();
    await settle();
    expect(text(document.querySelector("#stage-panel") ?? document)).toContain(
      "Exactly what this stage was sent, stored when it ran · 19 characters",
    );
    expect(text(document.querySelector("pre.briefing") ?? document)).toBe(
      "the stage's message",
    );
    expect(fake.calls.some((each) => each.method === "stageBriefing")).toBe(
      true,
    );
  });
});

describe("a goal the planner finished (A9 H1c2)", () => {
  test("Not met by the planner: who, why, the round and the main agent's reason", async () => {
    const finished = goalView({
      goalId: "goal_1",
      status: "completed_not_met",
      endedAt: AT,
      endedBy: "planner",
      endReason: "Rounds 7 and 8 drafted nothing new.",
      endedInRound: { roundId: "rnd_8", number: 8, nothingNewRounds: 2 },
    });
    const fake = new FakeServer();
    fake.onGoals = () => ok({ goals: [finished] });
    fake.onGoal = () => ok(finished);
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1");
    await settle();
    mounted.push(mountInto(Target, { app }));
    await settle();
    const record = text(document.querySelector(".record") ?? document);
    expect(record).toContain(
      "Not met · by the planner after 2 rounds in a row with nothing new · round 8",
    );
    expect(record).toContain("“Rounds 7 and 8 drafted nothing new.”");
    expect(record).toContain("Main agent, round 8");
  });
});

describe("custom challengers on Target settings › Agents (A10 T8, T9)", () => {
  const openAgents = async (): Promise<{ app: App; fake: FakeServer }> => {
    const fake = new FakeServer();
    fake.onGoals = () => ok({ goals: [] });
    fake.onBriefingCeiling = () => ok({ maxChars: 320_000 });
    const base = promptsIndexView();
    fake.onPrompts = (_b, targetId) =>
      ok(
        promptsIndexView({
          targetId,
          definitions: [
            ...base.definitions,
            {
              id: "challenger-boundary",
              role: "challenger",
              description: "Tests each draft at its limits.",
              state: "edited",
              usedBy: "Goal defaults",
              editedAt: AT,
              editedBy: "operator",
              version: 2,
              parts: [],
              custom: true,
              archived: false,
            },
            {
              id: "challenger-race-v1",
              role: "challenger",
              description: "Replaced by challenger-timing.",
              state: "edited",
              usedBy: "2 goals",
              editedAt: AT,
              editedBy: "operator",
              version: 3,
              parts: [],
              custom: true,
              archived: true,
            },
          ],
        }),
      );
    fake.onAgentDefinitionUsage = (_b, targetId, definitionId) =>
      ok({
        targetId,
        definitionId,
        uses: [
          {
            kind: "defaults",
            goalId: null,
            goalTitle: null,
            position: "Planner chain · Challenger 1",
            running: false,
          },
        ],
      });
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget("acme-corp");
    await settle();
    app.openTargetSettings("agents");
    await settle();
    mounted.push(mountInto(TitleBar, { app }));
    mounted.push(mountInto(Target, { app }));
    await settle();
    return { app, fake };
  };
  const rows = () =>
    [...document.querySelectorAll("li[data-definition]")]
      .map((row) => row.getAttribute("data-definition"))
      .join(",");

  test("Active hides an archived custom; Archived and All show it with Restore", async () => {
    await openAgents();
    expect(rows()).toBe(
      "importer,goal-agent,main-agent,challenger,worker,challenger-boundary",
    );
    expect(text(button("Archived"))).toBe("Archived 1");
    click(button("Archived"));
    await settle();
    expect(rows()).toBe("challenger-race-v1");
    expect(text()).toContain("Restore");
    click(button("All"));
    await settle();
    expect(rows().split(",").length).toBe(7);
  });

  test("New agent definition checks the slug as it is typed, then creates and opens the editor", async () => {
    const { app, fake } = await openAgents();
    click(button("New agent definition"));
    await settle();
    expect(text()).toContain(
      "Every new definition starts as a copy of a challenger or worker",
    );
    const slug = document.querySelector<HTMLInputElement>(
      'input[aria-describedby="slug-hint"]',
    );
    if (slug === null) throw new Error("no slug field");
    slug.value = "Logic_Bugs";
    slug.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(text(document.getElementById("slug-hint") ?? document)).toBe(
      "Only lowercase letters, numbers and hyphens.",
    );
    slug.value = "boundary";
    slug.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(text(document.getElementById("slug-hint") ?? document)).toBe(
      "challenger-boundary already exists. Choose another name.",
    );
    slug.value = "timing";
    slug.dispatchEvent(new Event("input", { bubbles: true }));
    const description = document.querySelector<HTMLInputElement>(
      "#new-definition-description",
    );
    if (description === null) throw new Error("no description field");
    description.value = "Look for steps that can be raced.";
    description.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    click(button("Create"));
    await settle();
    await settle();
    const created = fake.calls.find(
      (each) => each.method === "createAgentDefinition",
    );
    expect(JSON.stringify(created?.args[2])).toBe(
      JSON.stringify({
        role: "challenger",
        slug: "timing",
        description: "Look for steps that can be raced.",
        copyFrom: "challenger",
      }),
    );
    expect(app.targetSettingsItem).toBe("challenger-timing");
  });

  test("the worker card makes a worker-<slug>, copied from a worker (slice 5b)", async () => {
    const { app, fake } = await openAgents();
    click(button("New agent definition"));
    await settle();
    const worker = document.querySelector<HTMLInputElement>(
      'input[name="new-definition-role"][value="worker"]',
    );
    if (worker === null) throw new Error("no worker card");
    worker.checked = true;
    worker.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(text(document.querySelector(".prefix") ?? document)).toBe("worker-");
    // The opening the copy starts from, and its size (A10 T9, fix 1 L9).
    await settle();
    expect(text(document.querySelector(".opening-text") ?? document)).toContain(
      "You are a worker of bit",
    );
    expect(
      text(document.querySelector(".opening-preview") ?? document),
    ).toContain("0 locked blocks · copied, then yours to edit");
    expect(text(document.querySelector(".tools-line") ?? document)).toContain(
      "record_observation",
    );
    // The copy sources are workers only.
    expect(
      [
        ...document.querySelectorAll<HTMLOptionElement>(
          "#new-definition option",
        ),
      ]
        .map((option) => option.value)
        .join(","),
    ).toBe("worker");
    const slug = document.querySelector<HTMLInputElement>(
      "#new-definition-slug",
    );
    const description = document.querySelector<HTMLInputElement>(
      "#new-definition-description",
    );
    if (slug === null || description === null) throw new Error("no fields");
    slug.value = "race";
    slug.dispatchEvent(new Event("input", { bubbles: true }));
    description.value = "Sends each request twice at once.";
    description.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(text(document.getElementById("slug-hint") ?? document)).toBe(
      "Lowercase letters, numbers and hyphens. Saved as worker-race.",
    );
    click(button("Create"));
    await settle();
    await settle();
    const created = fake.calls.find(
      (each) => each.method === "createAgentDefinition",
    );
    expect(JSON.stringify(created?.args[2])).toBe(
      JSON.stringify({
        role: "worker",
        slug: "race",
        description: "Sends each request twice at once.",
        copyFrom: "worker",
      }),
    );
    expect(app.targetSettingsItem).toBe("worker-race");
  });

  test("Archive lists where it is used, then archives with the row's version", async () => {
    const { fake } = await openAgents();
    const row = document.querySelector(
      'li[data-definition="challenger-boundary"]',
    );
    if (row === null) throw new Error("no row");
    click(button("Archive", row));
    await settle();
    await settle();
    expect(text()).toContain("Goal defaults — Planner chain · Challenger 1");
    const dialog = document.querySelector('[role="dialog"]') ?? document;
    click(
      [...dialog.querySelectorAll<HTMLElement>("button")].find(
        (each) => text(each) === "Archive",
      ) ?? button("Archive"),
    );
    await settle();
    const archived = fake.calls.find(
      (each) => each.method === "archiveAgentDefinition",
    );
    expect(JSON.stringify(archived?.args.slice(2))).toBe(
      JSON.stringify(["challenger-boundary", { version: 2, archived: true }]),
    );
  });
});
