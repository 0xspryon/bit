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
  replayItem,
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

describe("a stage's turn footer names its model by its label (bug-forge C2 fix 1, N4)", () => {
  test("the model the session reported, dated, reads as the catalogue's label", async () => {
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
    const foot = text(
      document.querySelector("#stage-panel .foot-text") ?? undefined,
    );
    expect(foot).toContain("Claude Opus 5");
    expect(foot).not.toContain("20260101");
  });
});

/**
 * A running stage with nothing replayed yet (bug-forge C2 fix 1, L3): H3's marker and the
 * challenger's brief over one short line, never the shell's empty heading or the harness's
 * "From Pi, which may delete it…" note.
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

  test("its lead and brief, then only that nothing has come yet", async () => {
    const { fake, app } = await openPlanner();
    fake.onGoalRounds = () => ok({ rounds: [RUNNING, CHAINED, QUIET] });
    fake.onStageNarration = (_b, _t, _g, roundId) => ok(empty(roundId));
    app.openGoal("goal_1", "planner");
    for (let index = 0; index < 4; index += 1) await settle();
    click(button("Challenger 2"));
    for (let index = 0; index < 4; index += 1) await settle();
    const panel = text(document.querySelector("#stage-panel") ?? undefined);
    expect(
      text(document.querySelector("#stage-panel .marker") ?? undefined),
    ).toContain("Challenger 2");
    expect(panel).toContain("Its brief: “Try the account boundary.”");
    expect(panel).toContain("Nothing yet.");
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
    expect(panel).toContain("Its brief: “Try the account boundary.”");
    expect(panel).toContain("Nothing yet.");
    expect(panel).not.toContain("holds nothing for this session yet");
  });

  test("a finished stage that narrated nothing says so in one line, without the harness's note", async () => {
    const { fake } = await openPlanner();
    fake.onStageNarration = (_b, _t, _g, roundId) => ok(empty(roundId));
    click(button("Challenger 1"));
    for (let index = 0; index < 4; index += 1) await settle();
    const panel = text(document.querySelector("#stage-panel") ?? undefined);
    expect(panel).toContain("Its brief: “Narrow each draft.”");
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
    await settle();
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
    expect(text(document.querySelector(".older") ?? undefined)).toContain(
      "The newest 1 of 60 rounds.",
    );
    click(button("Show older rounds"));
    await settle();
    expect(limits.at(-1)).toBe(100);
  });
});

describe("the Planner tab (A9 H3, H3b)", () => {
  test("rounds on the left with a strip per stage and where each stands; Plan next names the chain", async () => {
    await openPlanner();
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
      "Challenger 1 challenger Pi › GPT-5.6 Luna › Default (full access) · done",
      "Challenger 2 challenger-boundary Pi › GPT-5.6 Luna › Default (full access) · skipped after a failure",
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
      "Worker: Pi › GPT-5.6 Luna › Default (full access) (as stage 1 ran).",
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
