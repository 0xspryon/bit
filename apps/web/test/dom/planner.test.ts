/**
 * Goal-loop slice 4a in a DOM: the Planner tab's rounds, its row of agents and views (A9 H3,
 * H3b, A25), the overview's record of a goal the planner finished (H1c2), and Target settings ›
 * Agents' filter, New agent definition and Archive (A10 T2, T8, T9).
 *
 * Every assertion compares strings — text, attributes, call arguments — never a node.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  PlanRefused,
  STAGE_BUTLER_STOPPED,
  STAGE_NOT_NEEDED,
  type GoalView,
  type PlanRoundView,
  type RoundStageView,
} from "@bit/contracts";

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
  refused,
  replayItem,
  roundNarration,
  harnessInstance,
  runningRound,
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

/** An agent's details, as reaching its entry with the keyboard opens them. */
const details = async (stage: number): Promise<string> => {
  document.getElementById(`stage-step-${String(stage)}`)?.focus();
  await settle();
  return [
    ...document.querySelectorAll(
      "#agent-details p, #agent-details dt, #agent-details dd",
    ),
  ]
    .map((each) => text(each))
    .join(" ");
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
  safetyStops: [],
  check: null,
  recordedEnd: null,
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

/** Opens the round menu (A23): the cards are in it, not beside the round. */
const openMenu = async (): Promise<void> => {
  if (document.querySelector(".rounds") !== null) return;
  click(document.querySelector(".picker .trigger") as Element);
  await settle();
};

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
                  { id: "default", label: "Default", isDefault: true },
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

describe("a stage's transcript in the chat's look (bug-forge C2, A9 H3)", () => {
  test("its replay draws as the thread, and a tool the harness namespaced is said bare", async () => {
    const { fake, app } = await openPlanner();
    fake.onStageNarration = (_b, _t, _g, roundId) =>
      ok(
        roundNarration({
          roundId,
          items: [
            replayItem(0, "turn.reply", "Three drafts came in.", { roundId }),
            replayItem(1, "tool.call", "{}", {
              roundId,
              callId: "toolu_1",
              toolName: `mcp__bit-${roundId}-s1__read_drafts`,
              headline: "Called read_drafts",
            }),
          ],
        }),
      );
    // Another stage of the round is read with the new answer.
    void app;
    click(document.querySelector(".stepper .step") as Element);
    for (let index = 0; index < 4; index += 1) await settle();
    const thread = document.querySelector(".stage-chat") ?? undefined;
    expect(thread).toBeDefined();
    expect(text(thread)).toContain("Three drafts came in.");
    expect(text(thread?.querySelector(".run") ?? undefined)).toContain(
      "read_drafts",
    );
    expect(text(thread)).not.toContain("mcp__bit-");
  });
});

describe("under a stage's last message (A25)", () => {
  test("its words can be copied; the agent and its model are not said there again", async () => {
    const { fake } = await openPlanner();
    fake.onStageNarration = (_b, _t, _g, roundId) =>
      ok(
        roundNarration({
          roundId,
          items: [
            replayItem(0, "turn.reply", "Promoted one draft.", {
              roundId,
              model: "claude-opus-5-20260101",
            }),
          ],
        }),
      );
    click(button("Challenger 1"));
    for (let index = 0; index < 3; index += 1) await settle();
    click(button("Main agent"));
    for (let index = 0; index < 4; index += 1) await settle();
    const panel = document.querySelector("#stage-panel") ?? undefined;
    expect(text(panel)).toContain("Promoted one draft.");
    expect(text(panel)).not.toContain("Claude Opus 5");
    expect(text(panel)).not.toContain("20260101");
    expect(text(panel)).not.toContain("earlier in this session");
    expect(
      panel?.querySelector('[aria-label="Copy the stage\'s reply"]') === null,
    ).toBe(false);
  });
});

/**
 * A running stage with nothing replayed yet (bug-forge C2 fix 1, L3): one short line, never
 * the shell's empty heading or the harness's "From Pi, which may delete it…" note. Its brief
 * is in its details, in the row above (A25).
 */
describe("a running stage with nothing yet (bug-forge C2 fix 1, L3)", () => {
  const RUNNING: PlanRoundView = planRoundView({
    roundId: "rnd_3",
    number: 3,
    status: "running",
    endedAt: null,
    stages: [
      stage({ stage: 1 }),
      stage({
        stage: 2,
        definitionId: "challenger-boundary",
        brief: "Try the account boundary.",
        status: "running",
        endedAt: null,
        drafts: 0,
        given: { drafts: 1, suggestions: 0 },
      }),
      stage({
        stage: 3,
        kind: "main",
        definitionId: "main-agent",
        brief: "",
        status: "waiting",
        ran: null,
        startedAt: null,
        endedAt: null,
        harnessSessionId: null,
        drafts: 0,
      }),
    ],
  });
  const empty = (roundId: string) =>
    roundNarration({
      roundId,
      items: [],
      note: "From Pi, which may delete it. This round narrated nothing that can be shown: everything it holds is the prompt we sent and 0 empty messages.",
    });

  test("only that nothing has come yet; its brief is in its details", async () => {
    const { fake, app } = await openPlanner();
    fake.onGoalRounds = () => ok({ rounds: [RUNNING, CHAINED, QUIET] });
    fake.onStageNarration = (_b, _t, _g, roundId) => ok(empty(roundId));
    app.openGoal("goal_1", "planner");
    for (let index = 0; index < 4; index += 1) await settle();
    click(button("Challenger 2"));
    for (let index = 0; index < 4; index += 1) await settle();
    const panel = text(document.querySelector("#stage-panel") ?? undefined);
    expect(panel).toBe("Nothing yet.");
    expect(await details(2)).toContain("Try the account boundary.");
    expect(panel).not.toContain("which may delete it");
    expect(panel).not.toContain("The stage's transcript");
  });

  test("a running stage whose harness holds nothing yet says only that nothing has come yet (fix 2, N4)", async () => {
    const { fake, app } = await openPlanner();
    fake.onGoalRounds = () => ok({ rounds: [RUNNING, CHAINED, QUIET] });
    fake.onStageNarration = (_b, _t, _g, roundId) =>
      ok(
        roundNarration({
          roundId,
          source: "pending",
          items: [],
          note: "Pi holds nothing for this session yet.",
        }),
      );
    app.openGoal("goal_1", "planner");
    for (let index = 0; index < 4; index += 1) await settle();
    click(button("Challenger 2"));
    for (let index = 0; index < 4; index += 1) await settle();
    const panel = text(document.querySelector("#stage-panel") ?? undefined);
    expect(panel).toContain("Nothing yet.");
    expect(panel).not.toContain("holds nothing for this session yet");
  });

  test("a finished stage that narrated nothing says so in one line, without the harness's note", async () => {
    const { fake } = await openPlanner();
    fake.onStageNarration = (_b, _t, _g, roundId) => ok(empty(roundId));
    click(button("Challenger 1"));
    for (let index = 0; index < 4; index += 1) await settle();
    const panel = text(document.querySelector("#stage-panel") ?? undefined);
    expect(panel).toContain("This stage narrated nothing that can be shown.");
    expect(panel).not.toContain("which may delete it");
  });

  test("a running stage's words carry no harness note over them", async () => {
    const { fake, app } = await openPlanner();
    fake.onGoalRounds = () => ok({ rounds: [RUNNING, CHAINED, QUIET] });
    fake.onStageNarration = (_b, _t, _g, roundId) =>
      ok(
        roundNarration({
          roundId,
          source: "pending",
          note: "From Pi, which may delete it: this session is still being written.",
          items: [
            replayItem(0, "turn.reply", "Reading the account routes.", {
              roundId,
            }),
          ],
        }),
      );
    app.openGoal("goal_1", "planner");
    for (let index = 0; index < 4; index += 1) await settle();
    click(button("Challenger 2"));
    for (let index = 0; index < 4; index += 1) await settle();
    const panel = text(document.querySelector("#stage-panel") ?? undefined);
    expect(panel).toContain("Reading the account routes.");
    expect(panel).not.toContain("which may delete it");
  });
});

describe("the round list says what started each round (slice 6c, goal port B1)", () => {
  test("Heartbeat, Intent completed with its intents, Plan next; a nothing-new round with work in flight says so; a round the loop could not start is named", async () => {
    const { app, fake } = await openPlanner();
    fake.onGoalRounds = () =>
      ok({
        rounds: [
          planRoundView({
            roundId: "rnd_3",
            number: 3,
            startedBy: "intent_completed",
            startedFor: ["int_8", "int_9"],
          }),
          planRoundView({
            roundId: "rnd_2",
            number: 2,
            startedBy: "heartbeat",
            intentsAdded: 0,
            nothingNew: true,
            nothingNewInFlight: true,
            nothingNewStreak: 1,
            notMetAfter: 2,
          }),
          planRoundView({ roundId: "rnd_1", number: 1, startedBy: null }),
        ],
        loopRefusal: {
          at: AT,
          detail:
            "the main agent's harness 'cc-work' is not ready: its config folder is missing",
        },
      });
    await app.loadPlanRounds("goal_1");
    await openMenu();
    // What started each round is the row's title (bug-forge C2: A9 H3 draws no line for it).
    const rounds = [...document.querySelectorAll(".rounds .round")].map(
      (each) => `${each.getAttribute("title") ?? ""} ${text(each)}`,
    );
    expect(rounds[0]).toContain("Intent completed · int_8, int_9");
    expect(rounds[1]).toContain("Heartbeat");
    expect(rounds[1]).toContain(
      "Nothing new work still in flight · 1 of 2 toward Not met",
    );
    // A round from before rounds recorded it says nothing about it.
    expect(
      document.querySelectorAll(".rounds .round")[2]?.getAttribute("title"),
    ).toBeNull();
    const refusal = text(document.querySelector(".loop-refusal") ?? undefined);
    expect(refusal).toContain("Plan automatically could not start a round");
    expect(refusal).toContain("'cc-work' is not ready");
    expect(refusal).toContain("tries again on its next check");
  });
});

describe("the round list reads a page at a time (goal port G2, G1 review L4)", () => {
  test("a goal with more rounds than the page says how many it shows, and Show older rounds reads one more page", async () => {
    const { app, fake } = await openPlanner();
    const limits: (number | undefined)[] = [];
    fake.onGoalRounds = (_b, _t, _g, limit) => {
      limits.push(limit);
      return ok({
        rounds: [planRoundView({ roundId: "rnd_60", number: 60 })],
        total: 60,
      });
    };
    await app.loadPlanRounds("goal_1");
    await settle();
    expect(limits.at(-1)).toBe(50);
    await openMenu();
    expect(text(document.querySelector(".older") ?? undefined)).toContain(
      "The newest 1 of 60 rounds.",
    );
    click(button("Show older rounds"));
    await settle();
    expect(limits.at(-1)).toBe(100);
  });
});

describe("the Planner tab (A9 H3, H3b)", () => {
  test("the menu's rounds have a strip per stage and where each stands; Plan next names the chain", async () => {
    await openPlanner();
    await openMenu();
    const rounds = [...document.querySelectorAll(".rounds .round")].map(
      (each) => text(each),
    );
    expect(rounds[0]).toContain("Round 2");
    expect(rounds[0]).toContain("3 stages · 1 skipped");
    expect(rounds[0]).toContain("1 of 3 promoted · 1 closed");
    // A9 H3: the "Nothing new" chip, then the streak.
    expect(rounds[1]).toContain("Nothing new 1 of 2 toward Not met");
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
    expect(button("Plan next").getAttribute("title")).toBe(
      "Uses the planner chain in Settings",
    );
    // The bar at the bottom is gone (A25): the Chat tab says it by being there.
    expect(text()).not.toContain("can't be prompted");
  });

  test("the row has a mark and a name per agent, and a word for one that failed; the rest is in its details", async () => {
    await openPlanner();
    const steps = [...document.querySelectorAll(".stepper .step")];
    expect(steps.map((each) => text(each))).toEqual([
      "Challenger 1",
      "Challenger 2 failed",
      "Main agent",
    ]);
    expect(steps.map((each) => each.getAttribute("aria-label"))).toEqual([
      "Challenger 1, done",
      "Challenger 2, failed",
      "Main agent, done",
    ]);
    // The main agent is selected by default (the last stage, none running).
    expect(steps.at(-1)?.getAttribute("aria-selected")).toBe("true");
    // What each ran on, in the app's words (goal port P3): the instance, the model's label,
    // the level's label. A Pi challenger is confined as a Claude Code one is (Follow-ups H).
    expect(await details(1)).toBe(
      "Challenger 1 done Done in 0s · 1 draft Narrow each draft. Definition challenger Harness Pi Model GPT-5.6 Luna Thinking Default Access Confined",
    );
    expect(await details(2)).toBe(
      "Challenger 2 failed Skipped because it failed: its session would not open: the model refused. Narrow each draft. Definition challenger-boundary Harness Pi Model GPT-5.6 Luna Thinking Default Access Confined Also given 1 draft",
    );
    expect(await details(3)).toBe(
      "Main agent done Done in 0s Definition main-agent Harness Claude Code Model Claude Opus 5 Thinking High Access Full access Also given 1 draft",
    );
    // A peek: the selected agent is still the main agent.
    expect(steps.at(-1)?.getAttribute("aria-selected")).toBe("true");
    click(button("Challenger 2"));
    await settle();
    expect(document.getElementById("agent-details")).toBeNull();
    expect(text()).toContain(
      "Skipped: its session would not open: the model refused. The chain carried on.",
    );
    expect(text()).not.toContain("..");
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
    // Each draft names its author with the definition (A25 S8).
    expect(drafts).toContain("Challenger 1 · challenger · Promoted");
    expect(drafts).toContain("Promoted · needs your approval");
    expect(drafts).toContain("Closed by planner · cites attempts att_6, att_7");

    click(button("Main agent"));
    await settle();
    click(button("Promoted"));
    await settle();
    const promoted = text(document.querySelector("#stage-panel") ?? document);
    expect(promoted).toContain("Does a second cart reuse SAVE10?");
    expect(promoted).toContain("Promoted · needs your approval");
    expect(promoted).toContain(
      "Challenger 1 · challenger Drafted it: Two carts redeem SAVE10 twice.",
    );
    expect(promoted).toContain("Kept it, narrowed to checkout.");
    expect(promoted).toContain("Needs your approval: it changes an order.");
    expect(promoted).toContain(
      "Worker: Pi › GPT-5.6 Luna › Default (full access) (as stage 1 ran).",
    );
    expect(promoted).toContain(
      "Attempt att_6, Attempt att_7 · under: customer and partner accounts, lab, read-only",
    );
  });

  test("What it was given shows the stage's stored message read-only, with its size", async () => {
    const { fake } = await openPlanner();
    click(
      button(
        "What it was given",
        document.querySelector(".stage-tabs") ?? document,
      ),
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

/**
 * The butler in the stage list (surface tree ST3b-1): stage 0, before the chain. It is named
 * by itself, never counted as one of the chain's stages, and a butler with an empty inbox
 * reads "skipped", with nothing to do — not one of the round's skipped stages, since nothing
 * failed.
 */
describe("a round's butler in the Planner tab (surface tree ST3b-1)", () => {
  const butler = (over: Partial<RoundStageView> = {}): RoundStageView =>
    stage({
      stage: 0,
      kind: "butler",
      definitionId: "butler",
      brief: "",
      requested: { harness: null, model: "claude-opus-5", thinking: null },
      ran: {
        instanceId: "claude-code",
        providerId: "anthropic",
        modelId: "claude-opus-5",
        thinking: null,
      },
      harnessSessionId: "ses_butler",
      drafts: 0,
      messageChars: 400,
      safetyStops: [],
      check: null,
      recordedEnd: null,
      ...over,
    });
  const main = (over: Partial<RoundStageView> = {}): RoundStageView =>
    stage({
      stage: 2,
      kind: "main",
      definitionId: "main-agent",
      brief: "",
      given: { drafts: 1, suggestions: 0 },
      drafts: 0,
      ...over,
    });
  const notNeeded = butler({
    status: "skipped",
    failure: STAGE_NOT_NEEDED,
    ran: null,
    harnessSessionId: null,
    startedAt: null,
    messageChars: 0,
    safetyStops: [],
    check: null,
    recordedEnd: null,
  });
  const round = (
    roundId: string,
    number: number,
    first: RoundStageView,
    over: Partial<PlanRoundView> = {},
  ): PlanRoundView =>
    planRoundView({
      roundId,
      number,
      intentsAdded: 1,
      budget: 3,
      stages: [first, stage({ stage: 1 }), main()],
      ...over,
    });
  const RAN = round("rnd_ran", 4, butler());
  const QUIET_BUTLER = round("rnd_quiet", 3, notNeeded);
  const FAILED = round(
    "rnd_failed",
    2,
    butler({
      status: "skipped",
      failure: "its session on Claude Code failed: the process is gone.",
    }),
  );
  const openWith = async (rounds: PlanRoundView[]) => {
    const opened = await openPlanner();
    opened.fake.onGoalRounds = () => ok({ rounds });
    // These take the place of the rounds the tab opened on: the open one is held otherwise.
    opened.app.openRound(rounds[0]?.roundId ?? "");
    await opened.app.loadPlanRounds("goal_1");
    for (let index = 0; index < 3; index += 1) await settle();
    await openMenu();
    return opened;
  };
  const roundRows = () =>
    [...document.querySelectorAll(".rounds .round")].map((each) => text(each));
  const steps = () =>
    [...document.querySelectorAll(".stepper .step")].map((each) => text(each));
  const panelTabs = () =>
    [...document.querySelectorAll(".stage-tabs .tab")].map((each) =>
      text(each),
    );

  test("the round list names a butler that ran beside the chain's count, says nothing of one with an empty inbox, and counts only a failed one as skipped", async () => {
    await openWith([RAN, QUIET_BUTLER, FAILED]);
    const rows = roundRows();
    expect(rows[0]).toContain("butler + 2 stages");
    expect(rows[0]).not.toContain("skipped");
    // An empty inbox: the chain's two stages, and no "1 skipped".
    expect(rows[1]).toContain("2 stages");
    expect(rows[1]).not.toContain("butler +");
    expect(rows[1]).not.toContain("skipped");
    expect(rows[2]).toContain("butler + 2 stages · 1 skipped");
    // The strip still draws every stage, the butler's first.
    expect(
      [...document.querySelectorAll(".rounds .round")].map((each) =>
        [...each.querySelectorAll(".segment")].map((segment) =>
          segment.className.replace(/svelte-\S+/g, "").trim(),
        ),
      ),
    ).toEqual([
      ["segment done", "segment done", "segment done"],
      ["segment skipped", "segment done", "segment done"],
      ["segment skipped", "segment done", "segment done"],
    ]);
  });

  test("the row leads with the Butler; its views are Transcript and What it was given, and its details say it was given its inbox", async () => {
    await openWith([RAN]);
    expect(steps()).toEqual(["Butler", "Challenger 1", "Main agent"]);
    // On Claude Code the butler runs with its tools pre-approved, not with full access.
    expect(await details(0)).toBe(
      "Butler done Done in 0s Definition butler Harness Claude Code Model Claude Opus 5 Thinking Default Access Confined Also given its inbox: the workers running now and your unresolved notes",
    );
    // A Pi challenger is confined (Follow-ups H); a Pi main agent still has full access. The
    // first to plan has nobody's drafts, and the butler is not counted as one that has.
    expect(await details(1)).not.toContain("Also given");
    expect(await details(2)).toContain("Access Full access Also given 1 draft");
    expect(panelTabs()).toEqual([
      "Transcript",
      "Promoted · 2",
      "What it was given",
    ]);
    // On the main agent's Promoted panel, picking the butler falls back to its transcript.
    click(button("Promoted"));
    await settle();
    click(button("Butler"));
    for (let index = 0; index < 3; index += 1) await settle();
    expect(panelTabs()).toEqual(["Transcript", "What it was given"]);
    expect(
      document.querySelector(".stage-tabs .tab.selected")?.textContent?.trim(),
    ).toBe("Transcript");
    click(button("What it was given"));
    for (let index = 0; index < 3; index += 1) await settle();
    expect(text(document.querySelector("#stage-panel") ?? document)).toContain(
      "Exactly what this stage was sent, stored when it ran",
    );
  });

  test("a butler with an empty inbox reads skipped, and says why in plain words — no warning, no failure", async () => {
    const { fake } = await openWith([QUIET_BUTLER]);
    fake.onStageNarration = (_b, _t, _g, roundId) =>
      ok(
        roundNarration({
          roundId,
          source: "none",
          note: "The butler had nothing to do this round: no worker of this goal was running and no operator note was waiting. No session was opened, so there is no transcript.",
          items: [],
        }),
      );
    fake.onStageBriefing = (_b, _t, _g, roundId, number) =>
      ok({ roundId, stage: number, text: "", chars: 0 });
    expect(steps()[0]).toBe("Butler");
    expect(await details(0)).toStartWith("Butler skipped Nothing to do.");
    expect(await details(0)).not.toContain("Also given");
    click(button("Butler"));
    for (let index = 0; index < 4; index += 1) await settle();
    const panel = () =>
      text(document.querySelector("#stage-panel") ?? document);
    expect(panel()).toContain(
      "Not run this round: no worker of this goal was running and no note of yours was waiting. The round went straight to its chain.",
    );
    expect(document.querySelector("#stage-panel .skipped")).toBeNull();
    expect(panel()).not.toContain("Skipped:");
    // Said once: the server's own sentence for the missing transcript is not repeated.
    expect(panel()).not.toContain("had nothing to do this round");
    expect(document.querySelector("#stage-panel .hint")).toBeNull();
    click(button("What it was given"));
    for (let index = 0; index < 3; index += 1) await settle();
    expect(panel()).toContain(
      "Nothing was sent: the butler had nothing to do, so no session was started.",
    );
  });

  test("a butler that failed says why, and that the round carried on with what it left for the next one", async () => {
    await openWith([FAILED]);
    expect(steps()[0]).toBe("Butler failed");
    expect(
      text(document.querySelector("[data-part='round-standing']") ?? undefined),
    ).toContain("Butler failed.");
    click(button("Butler"));
    for (let index = 0; index < 3; index += 1) await settle();
    expect(
      text(document.querySelector("#stage-panel .skipped") ?? document),
    ).toBe(
      "Skipped: its session on Claude Code failed: the process is gone. The round carried on with its chain; what the butler did not finish waits for the next round.",
    );
  });

  test("a round whose chain is the main agent alone reads butler + main agent when its butler ran, and main agent only when it had nothing to do", async () => {
    const alone = (
      roundId: string,
      number: number,
      first: RoundStageView,
    ): PlanRoundView =>
      planRoundView({
        roundId,
        number,
        intentsAdded: 1,
        budget: 3,
        stages: [first, main({ stage: 1 })],
      });
    await openWith([
      alone("rnd_a", 3, butler()),
      alone("rnd_b", 2, notNeeded),
      alone(
        "rnd_c",
        1,
        butler({ status: "skipped", failure: "its session failed." }),
      ),
    ]);
    const shapes = [...document.querySelectorAll(".rounds .round-shape")].map(
      (each) => text(each),
    );
    expect(shapes).toEqual([
      "butler + main agent",
      "main agent only",
      "butler + main agent · 1 skipped",
    ]);
  });

  test("Stop butler sits beside Stop round while the butler runs, asks in one line, and stops the butler alone (ST3c, B)", async () => {
    const live = round(
      "rnd_live",
      5,
      butler({ status: "running", endedAt: null }),
      {
        status: "running",
        endedAt: null,
        intentsAdded: 0,
        stages: [
          butler({ status: "running", endedAt: null }),
          stage({ stage: 1, status: "waiting", startedAt: null, ran: null }),
          main({ status: "waiting", startedAt: null, ran: null }),
        ],
      },
    );
    const stopped: PlanRoundView = {
      ...live,
      stages: [
        butler({ status: "interrupted", failure: STAGE_BUTLER_STOPPED }),
        stage({ stage: 1, status: "running", endedAt: null }),
        main({ status: "waiting", startedAt: null, ran: null }),
      ],
    };
    let after = false;
    const { app, fake } = await openWith([live]);
    fake.onGoalRounds = () => ok({ rounds: [after ? stopped : live] });
    fake.onRounds = () => ok([runningRound({ roundId: "rnd_live", stage: 0 })]);
    fake.onStopButler = () => {
      after = true;
      return ok(stopped);
    };
    await app.loadRunningRounds();
    for (let index = 0; index < 3; index += 1) await settle();
    const control = () =>
      document.querySelector<HTMLElement>(
        '[aria-label="Stop the butler of round 5"]',
      );
    expect(control()).not.toBeNull();
    // In the round's row, left of Stop round (A23 R11).
    expect(
      [...document.querySelectorAll(".toolbar .stop-round button")].map(
        (each) => each.getAttribute("aria-label"),
      ),
    ).toEqual(["Stop the butler of round 5", "Stop round 5"]);
    expect(
      document.querySelector('[aria-label="Stop round 5"]'),
    ).not.toBeNull();
    click(control() as HTMLElement);
    await settle();
    const dialog = document.querySelector('[role="dialog"]');
    expect(text(dialog ?? document)).toContain("Stop the butler?");
    expect(text(dialog ?? document)).toContain(
      "The round goes on to its planners; your notes wait for the next round's butler.",
    );
    expect(fake.calls.some((each) => each.method === "stopButler")).toBe(false);
    click(button("Stop butler", dialog ?? document));
    for (let index = 0; index < 4; index += 1) await settle();
    expect(
      fake.calls
        .filter((each) => each.method === "stopButler")
        .map((each) => each.args.slice(1)),
    ).toEqual([["acme-corp", "goal_1", "rnd_live"]]);
    expect(fake.calls.some((each) => each.method === "stopRound")).toBe(false);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(control()).toBeNull();
    expect(
      document.getElementById("stage-step-0")?.getAttribute("aria-label"),
    ).toBe("Butler, stopped");
    expect(await details(0)).toContain("Stopped with Stop butler.");
    click(button("Butler"));
    for (let index = 0; index < 3; index += 1) await settle();
    expect(text(document.querySelector("#stage-panel") ?? document)).toContain(
      "Stopped with Stop butler. The round went on to its planners; the notes wait for the next round's butler.",
    );
  });

  test("Stop butler that lost the race to the butler's own end says so in one line (ST3c fix 1, RV-N2)", async () => {
    const live = round(
      "rnd_live",
      5,
      butler({ status: "running", endedAt: null }),
      {
        status: "running",
        endedAt: null,
        intentsAdded: 0,
        stages: [
          butler({ status: "running", endedAt: null }),
          main({ status: "waiting", startedAt: null, ran: null }),
        ],
      },
    );
    const { app, fake } = await openWith([live]);
    fake.onRounds = () => ok([runningRound({ roundId: "rnd_live", stage: 0 })]);
    fake.onStopButler = () =>
      refused(
        new PlanRefused({
          reason: "butler_already_ended",
          detail:
            "The butler had already ended on its own; nothing was stopped.",
        }),
      );
    await app.loadRunningRounds();
    for (let index = 0; index < 3; index += 1) await settle();
    click(
      document.querySelector<HTMLElement>(
        '[aria-label="Stop the butler of round 5"]',
      ) as HTMLElement,
    );
    await settle();
    const dialog = document.querySelector('[role="dialog"]');
    click(button("Stop butler", dialog ?? document));
    for (let index = 0; index < 4; index += 1) await settle();
    const said = [...document.querySelectorAll('[role="alert"]')].map((each) =>
      text(each),
    );
    expect(said).toContain(
      "The butler had already ended on its own; nothing was stopped.",
    );
  });

  test("while the butler runs the round list says Butler, not a place in the chain", async () => {
    await openWith([
      round("rnd_live", 5, butler({ status: "running", endedAt: null }), {
        status: "running",
        endedAt: null,
        intentsAdded: 0,
        stages: [
          butler({ status: "running", endedAt: null }),
          stage({ stage: 1, status: "waiting", startedAt: null, ran: null }),
          main({ status: "waiting", startedAt: null, ran: null }),
        ],
      }),
    ]);
    expect(roundRows()[0]).toContain("Butler · nothing promoted yet");
    expect(roundRows()[0]).toContain("butler + 2 stages");
  });
});
