/**
 * The preview's mock data (A10 T5): sample scenarios that fill every variable and block.
 *
 * **They never read real goals.** A preview works before any goal or round exists, and it
 * renders what bit would send from built-in samples alone — a sample goal ("a single-use
 * coupon can be redeemed only once"), a sample round, a sample attempt. Each scenario is
 * built with the **same** value builders the server sends with, from mock inputs, so the
 * preview cannot drift from what is sent: only the inputs are invented.
 */
import type { GivenFact, PromptBriefId, PromptMoment } from "@bit/contracts";

import {
  BUTLER_DEFINITION_ID,
  CHALLENGER_DEFINITION_ID,
  GOAL_AGENT_DEFINITION_ID,
  MAIN_AGENT_DEFINITION_ID,
  WORKER_DEFINITION_ID,
} from "@bit/contracts";

import { IMPORTER_DEFINITION_ID } from "./catalogue";
import { answerQuestionValues, plannerNotesValues } from "./channels";
import { goalOpeningValues } from "./goalAgent";
import { importerOpeningValues } from "./importer";
import {
  butlerOpeningValues,
  challengerOpeningValues,
  challengerStageBriefValues,
  mainOpeningValues,
  renderDrafts,
  roundBriefValues,
} from "./round";
import { renderScopeBlock, type ScopeAudience } from "./scope";
import { sessionStateText } from "./sessionState";
import type { RenderValues } from "./template";
import {
  handoffBriefValues,
  resumeAfterPauseValues,
  resumedSessionValues,
  summaryRequestValues,
  windDownRequestValues,
  workerBriefValues,
} from "./worker";

/** One sample a preview renders against. */
export interface PreviewScenario {
  readonly id: string;
  /** The picker's label. */
  readonly label: string;
  /** One line under the picker: what the sample is. */
  readonly detail: string;
  readonly values: RenderValues;
  /** The operator's words after the tag, for a moment that carries them. */
  readonly operatorMessage?: string | undefined;
}

export const SAMPLE_TARGET = "bit_demo";
export const SAMPLE_GOAL_ID = "goal-01hzx3";
export const SAMPLE_GOAL =
  "A single-use coupon can be redeemed only once. Find out whether SAVE10 can be applied twice to one order or to two orders by the same buyer.";

/**
 * Two approved facts, for the preview's facts block (findings loop F2): one on the whole
 * target, one on a host (surface tree ST4).
 */
export const SAMPLE_FACTS: readonly GivenFact[] = [
  {
    id: "fact_sample_accounts",
    body: "There are two test accounts: alice@bit-demo.test and bob@bit-demo.test, both with the password Correct-Horse-42.",
    nodePath: null,
    contradicted: null,
  },
  {
    id: "fact_sample_rate",
    body: "The app allows about 20 requests a second. A 429 means wait 10 seconds and retry; it is never evidence that a hypothesis is wrong.",
    nodePath: "shop.bit-demo.test:443",
    contradicted: null,
  },
];

const sampleScopeBlock = (audience: ScopeAudience): string =>
  renderScopeBlock({
    audience,
    scope: {
      entries: (
        [
          ["in", "subtree", "shop.bit-demo.test"],
          ["in", "host", "api.bit-demo.test"],
          ["out", "host", "payments.bit-demo.test"],
        ] as const
      ).map(([effect, kind, value], index) => ({
        entryId: `ent_sample_${String(index)}`,
        targetId: SAMPLE_TARGET,
        effect,
        kind,
        value,
        source: "operator",
        note: null,
        createdAt: 0,
      })),
      hostLabels: [],
      assetLabels: [],
    },
  }) ?? "";

/** The scope block for a sample target, as the planner's agents get it. */
export const SAMPLE_SCOPE_BLOCK = sampleScopeBlock("planner");
/** The same scope, as a worker gets it. */
export const SAMPLE_WORKER_SCOPE_BLOCK = sampleScopeBlock("worker");

/** A briefing in the shape `renderGoalBriefing` writes, short enough to read in a preview. */
export const SAMPLE_BRIEFING = [
  "# Planner briefing",
  "",
  "Goal: goal-01hzx3",
  "Objective (the broad aim, NOT settled by any single observation below):",
  `  ${SAMPLE_GOAL}`,
  "",
  "## Why this round started and what changed",
  "",
  "WHY THIS ROUND STARTED: an intent of this goal reached an outcome.",
  "",
  "## Open questions carried forward (1)",
  "",
  "- [obs_000012_att-3#u0] Two concurrent redeem requests were never sent.",
  "  raised by obs_000012_att-3 (sequence 12, outcome negative)",
  "",
  "## Intents already under this goal (2)",
  "",
  "- [completed_negative] int-7 — Is SAVE10 accepted on a second order by the same buyer?",
  "- [open] int-8 — Do two concurrent redeem requests both succeed?",
  "",
  "## Observations (2)",
  "",
  "- obs_000009_att-2 · negative · as buyer-a · result: The second SAVE10 on order 41 was refused. · [flow: POST /login → POST /cart/{id}/coupon] · superseded by obs_000012_att-3",
  "- obs_000012_att-3 · negative · as buyer-a · result: A second order was refused SAVE10 at checkout. · [flow: POST /login → POST /cart/{id}/coupon → POST /checkout] · new",
  "",
  "## API structure",
  "",
  "- shop.bit-demo.test:443 · no observations here, 2 below",
  "- POST shop.bit-demo.test:443/cart/{id}/coupon · 2 observations · 1 intent",
  "- POST shop.bit-demo.test:443/checkout · no observations",
].join("\n");

/** A butler's inbox in the shape `renderButlerInbox` writes (surface tree ST3b-1). */
export const SAMPLE_BUTLER_INBOX = [
  "# Butler inbox",
  "",
  "Goal: goal-01hzx3",
  "Objective (the broad aim):",
  `  ${SAMPLE_GOAL}`,
  "",
  "## Running now (1)",
  "",
  "read_attempt(attempt_id) reads one; steer_attempt(attempt_id, message) and stop_attempt(attempt_id, reason, message) at most once per attempt per round.",
  "",
  "1. attempt_id: att-4 · intent int-8",
  "   Do two concurrent redeem requests both succeed?",
  "   Worker: Claude Code · Sonnet · running 14 min · 31 tool call(s)",
  "   Recorded so far: nothing",
  "   Last actions: ",
  "     - Bash: curl -s -X POST https://payments.bit-demo.test/refunds …",
  "     - Bash: curl -s https://payments.bit-demo.test/refunds/41",
  "   Steers it already got: none",
  "",
  "## Notes from the operator (2)",
  "",
  "1. Note #3 (note_id: pn_01hzx7) · waiting",
  "   Stop testing payments.bit-demo.test: it is out of scope.",
  "   Sent 2026-11-30 09:12 UTC from the goal chat.",
  "",
  "2. Note #4 (note_id: pn_01hzx8) · waiting",
  "   Look at whether a refund restores a redeemed coupon.",
  "   Sent 2026-11-30 09:14 UTC from the goal chat.",
].join("\n");

/** Two earlier stages' drafts, in `renderDrafts`' own shape. */
export const SAMPLE_DRAFTS = renderDrafts([
  {
    stage: 1,
    definitionId: "challenger-boundary",
    drafts: [
      {
        draftId: "drf_01",
        thesis: "Redeeming SAVE10 in two carts at once applies it twice.",
        conditions: "buyer-a, two carts, both redeem requests within 50 ms",
        requests: "POST /cart/{id}/coupon twice in parallel, then GET /orders",
        whyNew:
          "int-8 sends both requests to one cart; nobody tried two carts.",
        suggestions: [
          {
            stage: 2,
            text: "Narrow it to the second cart's checkout: that is where the total is computed.",
          },
        ],
      },
    ],
  },
  { stage: 2, definitionId: "challenger", drafts: [] },
]);

const IMPORTER_MESSAGE =
  "The policy page lists a few extra hosts at the bottom, please check those too.";

/** The scenarios for one definition moment. Empty for one no preview has samples for. */
export const definitionScenarios = (
  definitionId: string,
  moment: PromptMoment,
): readonly PreviewScenario[] => {
  if (definitionId === IMPORTER_DEFINITION_ID && moment === "opening") {
    const two = [
      "https://bounty.bit-demo.test/scope",
      "https://bounty.bit-demo.test/policy",
    ];
    return [
      {
        id: "two-pages",
        label: "Two pages",
        detail: "Two program pages pasted into the form, no message.",
        values: importerOpeningValues({
          targetName: SAMPLE_TARGET,
          links: two,
        }),
      },
      {
        id: "one-page",
        label: "One page",
        detail: "One program page and the operator's first message.",
        values: importerOpeningValues({
          targetName: SAMPLE_TARGET,
          links: two.slice(0, 1),
          message: IMPORTER_MESSAGE,
        }),
        operatorMessage: IMPORTER_MESSAGE,
      },
      {
        id: "no-pages",
        label: "No pages yet",
        detail: "Opened from the composer with a message and no pages.",
        values: importerOpeningValues({
          targetName: SAMPLE_TARGET,
          links: [],
          message: "Start with\nhttps://bounty.bit-demo.test/scope",
        }),
        operatorMessage: "Start with\nhttps://bounty.bit-demo.test/scope",
      },
      {
        id: "earlier-session",
        label: "Continuing an earlier session",
        detail:
          "A fresh session for a conversation whose earlier session was given pages.",
        values: importerOpeningValues({
          targetName: SAMPLE_TARGET,
          links: [],
          earlierPages: two,
          message: IMPORTER_MESSAGE,
        }),
        operatorMessage: IMPORTER_MESSAGE,
      },
    ];
  }
  if (definitionId === IMPORTER_DEFINITION_ID) {
    return [
      {
        id: "message",
        label: "A later message",
        detail: "The operator's message, after bit's framing if there is any.",
        values: { variables: {}, blocks: {} },
        operatorMessage: IMPORTER_MESSAGE,
      },
    ];
  }
  if (definitionId === GOAL_AGENT_DEFINITION_ID && moment === "opening") {
    const message = "Where do we stand on the coupon?";
    return [
      {
        id: "sample-goal",
        label: "Sample goal",
        detail: "Sample goal · a single-use coupon can be redeemed only once.",
        values: goalOpeningValues({
          goalId: SAMPLE_GOAL_ID,
          targetName: SAMPLE_TARGET,
          objective: SAMPLE_GOAL,
        }),
        operatorMessage: message,
      },
    ];
  }
  if (definitionId === GOAL_AGENT_DEFINITION_ID) {
    return [
      {
        id: "message",
        label: "After a restart",
        detail: "The operator's first message after this server restarted.",
        values: { variables: {}, blocks: {} },
        operatorMessage: "Are you still there?",
      },
    ];
  }
  if (definitionId === MAIN_AGENT_DEFINITION_ID && moment === "opening") {
    const round = {
      goalId: SAMPLE_GOAL_ID,
      budget: 5,
      briefing: SAMPLE_BRIEFING,
    };
    return [
      {
        id: "sample-round",
        label: "Sample round",
        detail: "Sample goal · round 4, with the target's scope.",
        values: mainOpeningValues({ ...round, scopeBlock: SAMPLE_SCOPE_BLOCK }),
      },
      {
        id: "steered-round",
        label: "Opened by a steer",
        detail: "A round the goal agent opened to carry out an instruction.",
        values: mainOpeningValues({
          ...round,
          scopeBlock: SAMPLE_SCOPE_BLOCK,
          directive:
            "Look at whether two concurrent redeem requests both succeed before anything else.",
        }),
      },
      {
        id: "no-scope",
        label: "Nothing in scope",
        detail: "A target with nothing in scope yet: no scope block.",
        values: mainOpeningValues(round),
      },
    ];
  }
  if (definitionId === BUTLER_DEFINITION_ID) {
    return [
      {
        id: "sample-round",
        label: "Sample round",
        detail:
          "Sample goal · round 4, one worker running and two notes waiting.",
        values: butlerOpeningValues({
          goalId: SAMPLE_GOAL_ID,
          scopeBlock: SAMPLE_SCOPE_BLOCK,
          facts: SAMPLE_FACTS,
        }),
      },
      {
        id: "no-scope",
        label: "Nothing in scope",
        detail: "A target with nothing in scope yet: no scope block.",
        values: butlerOpeningValues({ goalId: SAMPLE_GOAL_ID }),
      },
    ];
  }
  if (definitionId.startsWith(CHALLENGER_DEFINITION_ID)) {
    return [
      {
        id: "sample-stage",
        label: "Sample stage",
        detail: "Sample goal · round 4, stage 2, with the target's scope.",
        values: challengerOpeningValues({
          goalId: SAMPLE_GOAL_ID,
          budget: 5,
          stage: 2,
          challengerBrief: "Narrow each draft to one claim and one condition.",
          scopeBlock: SAMPLE_SCOPE_BLOCK,
        }),
      },
      {
        id: "no-scope",
        label: "Nothing in scope",
        detail: "A target with nothing in scope yet: no scope block.",
        values: challengerOpeningValues({
          goalId: SAMPLE_GOAL_ID,
          budget: 5,
          stage: 1,
          challengerBrief: "Look for angles the last round did not cover.",
        }),
      },
    ];
  }
  // The worker's opening, built-in or custom (goal-loop slice 5b): it names no variable and
  // carries no block, so one sample shows it — the brief that follows it is previewed in
  // Briefs.
  if (definitionId.startsWith(WORKER_DEFINITION_ID) && moment === "opening") {
    return [
      {
        id: "sample-attempt",
        label: "Sample attempt",
        detail:
          "Sample goal · a worker claims int-8; the Worker attempt brief follows the opening.",
        values: { variables: {}, blocks: {} },
      },
    ];
  }
  return [];
};

/** The scenarios for one brief. */
export const briefScenarios = (
  id: PromptBriefId,
): readonly PreviewScenario[] => {
  if (id === "planner-round") {
    return [
      {
        id: "sample-round",
        label: "Sample round",
        detail: "Sample goal · round 4: three intents, one observation.",
        values: roundBriefValues({ briefing: SAMPLE_BRIEFING }),
      },
    ];
  }
  if (id === "challenger-stage") {
    return [
      {
        id: "sample-stage",
        label: "Sample stage",
        detail:
          "Sample goal · round 4, stage 3: two earlier stages, one draft.",
        values: challengerStageBriefValues({
          briefing: SAMPLE_BRIEFING,
          drafts: SAMPLE_DRAFTS,
        }),
      },
    ];
  }
  if (id === "planner-notes") {
    return [
      {
        id: "two-notes",
        label: "Two notes waiting",
        detail: "Sample goal · notes #2 and #3, sent from the goal chat.",
        values: plannerNotesValues([
          {
            noteId: "pn_01hzx2",
            number: 2,
            text: "Try redeeming SAVE10 on two orders placed from two sessions of the same buyer.",
            harnessSessionId: "ses_sample_goal",
            sentAt: Date.UTC(2026, 10, 7, 18, 40),
          },
          {
            noteId: "pn_01hzx3",
            number: 3,
            text: "Check whether a cancelled order gives the coupon back for a second use.",
            harnessSessionId: "ses_sample_goal",
            sentAt: Date.UTC(2026, 10, 8, 10, 12),
          },
        ]),
      },
    ];
  }
  if (id === "answer-question") {
    return [
      {
        id: "sample-question",
        label: "Sample question",
        detail: "Sample goal · asked by the main agent of round 4.",
        values: answerQuestionValues({
          questionId: "pq_01hzx9",
          question:
            "Is the buyer account shop-b a test account that workers may place orders with, or a real customer?",
          suggestedAnswers: [
            "Test account · orders allowed",
            "Real customer · read only",
          ],
          why: "Two drafts need a second order placed as the same buyer.",
        }),
      },
    ];
  }
  const question =
    "Can SAVE10 be redeemed twice by sending both redeem requests at once?";
  if (id === "next-worker-handoff") {
    const base = {
      thesis: question,
      conditions: "one buyer account · lab · SAVE10 unused",
      attemptNumber: 1,
      attemptId: "att-31",
      lastRequests:
        "- http_request: POST /coupons/SAVE10/redeem\n- http_request: POST /coupons/SAVE10/redeem\n- http_request: GET /orders/8812",
      scopeBlock: SAMPLE_WORKER_SCOPE_BLOCK,
    };
    return [
      {
        id: "with-summary",
        label: "With a summary",
        detail: "Worker 1 ended inconclusive and wrote a handoff summary.",
        values: handoffBriefValues({
          ...base,
          outcome: "inconclusive",
          summary:
            "Sent two concurrent POST /coupons/SAVE10/redeem requests from one session; both answered 200 but the order total showed the discount once (observation obs-12). I could not tell whether the second redeem was rolled back. Next: repeat with two sessions of the same buyer and read the order history after each.",
        }),
      },
      {
        id: "stopped",
        label: "Resumed after a stop",
        detail: "You stopped worker 1; no summary was asked of it.",
        values: handoffBriefValues({
          ...base,
          outcome: "when the operator stopped it",
          summaryMissing: "the attempt was stopped by the operator",
        }),
      },
    ];
  }
  if (id === "pause-wind-down-request") {
    return [
      {
        id: "worker",
        label: "A running worker",
        detail: "You paused the goal while worker 1 ran att-31.",
        values: windDownRequestValues({
          why: "paused",
          minutes: 5,
          role: "worker",
        }),
      },
      {
        id: "planner",
        label: "A planner stage",
        detail: "You ended the goal while round 4's main agent ran.",
        values: windDownRequestValues({
          why: "ended",
          minutes: 5,
          role: "planner",
        }),
      },
    ];
  }
  if (id === "resume-after-pause") {
    return [
      {
        id: "wound-down",
        label: "Resumed after a wind-down",
        detail:
          "Attempt 1 was asked to wind down at the pause and wrote its summary.",
        values: resumeAfterPauseValues({
          thesis: question,
          conditions: "one buyer account · lab · SAVE10 unused",
          attemptNumber: 1,
          attemptId: "att-31",
          outcome: "with its outcome uncertain",
          woundDown: true,
          summary:
            "Sent two concurrent POST /coupons/SAVE10/redeem requests from one session; both answered 200 (observation obs-12). I was about to repeat it with two sessions when the goal was paused. Next: two sessions of the same buyer, then read the order history.",
          lastRequests:
            "- http_request: POST /coupons/SAVE10/redeem\n- http_request: GET /orders/8812",
          scopeBlock: SAMPLE_WORKER_SCOPE_BLOCK,
        }),
      },
    ];
  }
  if (id === "resumed-session") {
    return [
      {
        id: "wound-down",
        label: "Reopened after a wind-down",
        detail:
          "Attempt 2 (att-31) wound down at the pause; Resume reopens its session as att-32.",
        values: resumedSessionValues({
          attemptId: "att-32",
          previousAttemptId: "att-31",
          previousNumber: 2,
          story: "paused",
          uncertainCalls: [],
        }),
      },
      {
        id: "cut-off",
        label: "Reopened after a server stop",
        detail:
          "bit's server stopped while att-31 ran a request; its session is reopened as att-32.",
        values: resumedSessionValues({
          attemptId: "att-32",
          previousAttemptId: "att-31",
          previousNumber: 2,
          story: "server_stopped",
          uncertainCalls: [
            "Bash: curl -X POST http://lab/coupons/SAVE10/redeem",
          ],
        }),
      },
    ];
  }
  if (id === "after-compaction") {
    return [
      {
        id: "finding",
        label: "A worker on a finding intent",
        detail:
          "Sample goal · attempt att-31's session was compacted while it checked int-8's markers.",
        values: {
          variables: {
            session_state: sessionStateText(
              {
                role: "worker",
                attemptId: "att-31",
                question,
                kind: {
                  intentId: "int-8",
                  kind: "finding",
                  markers: [
                    {
                      id: "P1",
                      kind: "present",
                      text: "both redeem requests answer 200 and the order shows the discount twice",
                    },
                    {
                      id: "A1",
                      kind: "absent",
                      text: "the second redeem answers 409",
                    },
                    {
                      id: "N1",
                      kind: "negative_control",
                      text: "one redeem request answers 200 once",
                    },
                  ],
                },
              },
              "after-compaction",
            ),
          },
          blocks: {},
        },
      },
      {
        id: "winding-down",
        label: "A worker asked to wind down",
        detail:
          "You paused the goal; attempt att-31's session was compacted while it wound down.",
        values: {
          variables: {
            session_state: sessionStateText(
              {
                role: "worker",
                attemptId: "att-31",
                question,
                kind: { intentId: "int-8", kind: "exploration" },
                windDown: { why: "paused" },
              },
              "after-compaction",
            ),
          },
          blocks: {},
        },
      },
    ];
  }
  if (id === "end-attempt-reminder") {
    return [
      {
        id: "sample",
        label: "A turn without end_attempt",
        detail:
          "Sample goal · worker 1's turn ended and it had not called end_attempt.",
        values: { variables: {}, blocks: {} },
      },
    ];
  }
  if (id === "handoff-summary-request") {
    return [
      {
        id: "sample",
        label: "Attempt 1 ended",
        detail: "Sample goal · worker 1 ended without a positive result.",
        values: summaryRequestValues({ attemptNumber: 1 }),
      },
    ];
  }
  return [
    {
      id: "fresh-attempt",
      label: "Fresh attempt",
      detail: "Sample goal · a worker claims int-8.",
      values: workerBriefValues({
        question,
        scopeBlock: SAMPLE_WORKER_SCOPE_BLOCK,
      }),
    },
    {
      id: "continued-attempt",
      label: "Continuing an interrupted attempt",
      detail: "The attempt before this one was cut off by a restart.",
      values: workerBriefValues({
        question,
        scopeBlock: SAMPLE_WORKER_SCOPE_BLOCK,
        continuationNote:
          "You are continuing attempt att-31 on this intent, which this server's restart interrupted.\n\nWhat it did, from the harness's own transcript:\n\nSent two concurrent POST /coupons/SAVE10/redeem requests; both answered 200.",
      }),
    },
  ];
};
